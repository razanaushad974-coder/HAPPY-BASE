-- HAPPY atomic mission-graph persistence RPC candidate.
-- STATUS: DESIGN ONLY. NOT AN ORDERED MIGRATION. DO NOT APPLY TO HOSTED/SHARED/PRODUCTION.
--
-- Depends on the separately reviewed canonical tenant identity baseline and
-- happy_tenant_records schema/RPC candidate. The identity baseline is not yet
-- an approved standalone migration; this file must remain a draft.
--
-- These functions solve the PostgREST transaction-boundary problem for the
-- mission graph specifically. A single RPC call is one PostgreSQL transaction;
-- a sequence of independent PostgREST calls is NOT treated as atomic.
--
-- Security/deployment gates before promotion:
--   * establish a dedicated NOLOGIN, NOINHERIT, NOSUPERUSER, NOBYPASSRLS owner;
--   * grant only the exact tenant-record SELECT/INSERT/UPDATE and tenant-lock
--     helper privileges needed by these functions;
--   * set function ownership to that role and verify its effective privileges;
--   * grant EXECUTE only to authenticated (never anon/service_role/public);
--   * replay the full migration chain and run real Supabase JWT + concurrency
--     tests in a disposable local PostgreSQL 17/Supabase stack.
--
-- No worker identity, service-role bypass, synthetic tenant, or direct client
-- table privilege is introduced by this candidate.

begin;

create or replace function public.happy_create_mission_graph(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_mission jsonb,
  p_tasks jsonb
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $create_mission_graph$
declare
  v_actor uuid;
  v_mission_id text;
  v_task_count integer;
  v_distinct_task_count integer;
  v_declared_count integer;
  v_declared_distinct_count integer;
  v_inserted integer;
  v_task jsonb;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_mission is null or jsonb_typeof(p_mission) <> 'object'
     or p_tasks is null or jsonb_typeof(p_tasks) <> 'array'
     or jsonb_array_length(p_tasks) < 1
     or jsonb_array_length(p_tasks) > 1000 then
    raise exception 'INVALID_MISSION_GRAPH' using errcode = '22023';
  end if;

  v_mission_id := nullif(btrim(p_mission->>'id'), '');
  if v_mission_id is null
     or jsonb_typeof(p_mission->'taskIds') is distinct from 'array'
     or jsonb_typeof(p_mission->'rootTaskIds') is distinct from 'array'
     or jsonb_typeof(p_mission->'completedTaskIds') is distinct from 'array'
     or jsonb_typeof(p_mission->'failedTaskIds') is distinct from 'array'
     or jsonb_typeof(p_mission->'blockedTaskIds') is distinct from 'array'
     or jsonb_array_length(p_mission->'rootTaskIds') < 1
     or jsonb_array_length(p_mission->'completedTaskIds') <> 0
     or jsonb_array_length(p_mission->'failedTaskIds') <> 0
     or jsonb_array_length(p_mission->'blockedTaskIds') <> 0
     or coalesce((p_mission->>'progressPercent')::numeric, -1) <> 0
     or coalesce(p_mission->>'status', '') not in ('WAITING_APPROVAL','READY') then
    raise exception 'INVALID_MISSION_GRAPH' using errcode = '22023';
  end if;

  select count(*), count(distinct value)
    into v_declared_count, v_declared_distinct_count
    from jsonb_array_elements_text(p_mission->'taskIds') as ids(value);

  select count(*), count(distinct task->>'id')
    into v_task_count, v_distinct_task_count
    from jsonb_array_elements(p_tasks) as tasks(task);

  if v_task_count < 1
     or v_task_count <> v_distinct_task_count
     or v_declared_count <> v_declared_distinct_count
     or v_declared_count <> v_task_count
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
        where jsonb_typeof(task) <> 'object'
           or nullif(btrim(task->>'id'), '') is null
           or task->>'missionId' is distinct from v_mission_id
           or task->>'status' is distinct from 'PENDING'
           or coalesce((task->>'retryCount')::integer, -1) <> 0
           or coalesce((task->>'maxRetries')::integer, -1) <> 3
           or jsonb_typeof(task->'requiresApproval') is distinct from 'boolean'
           or jsonb_typeof(task->'verificationRequired') is distinct from 'boolean'
           or jsonb_typeof(task->'dependencyIds') is distinct from 'array'
           or jsonb_array_length(task->'dependencyIds') <> (
             select count(distinct dependency.value)
               from jsonb_array_elements_text(task->'dependencyIds') as dependency(value)
           )
     )
     or exists (
       select 1
         from jsonb_array_elements_text(p_mission->'taskIds') as ids(value)
        where not exists (
          select 1 from jsonb_array_elements(p_tasks) as tasks(task)
           where task->>'id' = ids.value
        )
     )
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
        where not ((p_mission->'taskIds') ? (task->>'id'))
     )
     or (
       select count(*) from jsonb_array_elements_text(p_mission->'rootTaskIds')
     ) <> (
       select count(distinct value) from jsonb_array_elements_text(p_mission->'rootTaskIds') as roots(value)
     )
     or exists (
       select 1
         from jsonb_array_elements_text(p_mission->'rootTaskIds') as roots(value)
        where not exists (
          select 1 from jsonb_array_elements(p_tasks) as tasks(task)
           where task->>'id' = roots.value
        )
     )
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
        where (jsonb_array_length(task->'dependencyIds') = 0)
          is distinct from ((p_mission->'rootTaskIds') ? (task->>'id'))
     ) then
    raise exception 'MISSION_TASK_GRAPH_MISMATCH' using errcode = '22023';
  end if;

  -- Dependencies must point only to another task in this graph.
  if exists (
    select 1
      from jsonb_array_elements(p_tasks) as tasks(task)
      cross join lateral jsonb_array_elements_text(task->'dependencyIds') as deps(value)
     where not exists (
       select 1 from jsonb_array_elements(p_tasks) as candidate(task)
        where candidate.task->>'id' = deps.value
     )
  ) then
    raise exception 'MISSION_DEPENDENCY_OUTSIDE_GRAPH' using errcode = '22023';
  end if;

  -- A mission is a DAG. Reject self-edges and longer dependency cycles before
  -- any row is inserted; the recursive walk is bounded by the graph size.
  if exists (
    with recursive edges(task_id, dependency_id) as (
      select task->>'id', deps.value
        from jsonb_array_elements(p_tasks) as tasks(task)
        cross join lateral jsonb_array_elements_text(task->'dependencyIds') as deps(value)
    ),
    walk(start_id, node_id, path, is_cycle) as (
      select task_id, dependency_id,
             array[task_id, dependency_id],
             task_id = dependency_id
        from edges
      union all
      select walk.start_id, edges.dependency_id,
             walk.path || edges.dependency_id,
             edges.dependency_id = any(walk.path)
        from walk
        join edges on edges.task_id = walk.node_id
       where not walk.is_cycle
         and cardinality(walk.path) <= v_task_count
    )
    select 1 from walk where is_cycle
  ) then
    raise exception 'MISSION_DEPENDENCY_CYCLE' using errcode = '22023';
  end if;

  insert into public.happy_tenant_records (
    organization_id, workspace_id, user_id, entity_type, record_id, version, data
  ) values (
    p_organization_id, p_workspace_id, v_actor, 'MISSION', v_mission_id, 1, p_mission
  );

  insert into public.happy_tenant_records (
    organization_id, workspace_id, user_id, entity_type, record_id, version, data
  )
  select p_organization_id, p_workspace_id, v_actor, 'TASK',
         task->>'id', 1, task
    from jsonb_array_elements(p_tasks) as tasks(task);

  get diagnostics v_inserted = row_count;
  if v_inserted <> v_task_count then
    raise exception 'MISSION_TASK_GRAPH_INSERT_INCOMPLETE' using errcode = '40001';
  end if;

  return jsonb_build_object(
    'mission', jsonb_build_object(
      'organization_id', p_organization_id,
      'workspace_id', p_workspace_id,
      'user_id', v_actor,
      'entity_type', 'MISSION',
      'record_id', v_mission_id,
      'version', 1,
      'data', p_mission
    ),
    'task_count', v_inserted
  );
end;
$create_mission_graph$;


create or replace function public.happy_transition_mission_task_atomic(
  p_organization_id uuid,
  p_workspace_id uuid,
  p_mission_id text,
  p_task_id text,
  p_expected_mission_version bigint,
  p_expected_task_version bigint,
  p_next_mission jsonb,
  p_next_task jsonb,
  p_verification_request_id text default null
)
returns jsonb
language plpgsql
security definer
set search_path = pg_catalog
as $transition_mission_task$
declare
  v_actor uuid;
  v_mission public.happy_tenant_records%rowtype;
  v_task public.happy_tenant_records%rowtype;
  v_request public.happy_tenant_records%rowtype;
  v_verification public.happy_tenant_records%rowtype;
  v_evidence_id text;
  v_evidence public.happy_tenant_records%rowtype;
  v_next_task_status text;
  v_current_task_status text;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_mission_id is null or length(btrim(p_mission_id)) = 0
     or p_task_id is null or length(btrim(p_task_id)) = 0
     or p_expected_mission_version < 1 or p_expected_task_version < 1
     or p_next_mission is null or jsonb_typeof(p_next_mission) <> 'object'
     or p_next_task is null or jsonb_typeof(p_next_task) <> 'object'
     or p_next_mission->>'id' is distinct from p_mission_id
     or p_next_task->>'id' is distinct from p_task_id
     or p_next_task->>'missionId' is distinct from p_mission_id then
    raise exception 'INVALID_MISSION_TRANSITION' using errcode = '22023';
  end if;

  -- Stable lock order: mission first, then task. Both rows are in the same
  -- transaction and are updated only after all validation succeeds.
  select * into v_mission
    from public.happy_tenant_records
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'MISSION'
     and record_id = p_mission_id
   for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;

  select * into v_task
    from public.happy_tenant_records
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'TASK'
     and record_id = p_task_id
   for update;
  if not found then raise exception 'TASK_NOT_FOUND' using errcode = 'P0002'; end if;

  if v_mission.version <> p_expected_mission_version
     or v_task.version <> p_expected_task_version then
    raise exception 'VERSION_CONFLICT' using errcode = '40001';
  end if;

  if v_task.data->>'missionId' is distinct from p_mission_id
     or not ((v_mission.data->'taskIds') ? p_task_id) then
    raise exception 'MISSION_TASK_BINDING_MISMATCH' using errcode = '42501';
  end if;

  v_current_task_status := v_task.data->>'status';
  v_next_task_status := p_next_task->>'status';
  if not (
    (v_current_task_status in ('PENDING','READY') and v_next_task_status in ('RUNNING','CANCELLED','BLOCKED')) or
    (v_current_task_status = 'BLOCKED' and v_next_task_status in ('READY','CANCELLED')) or
    (v_current_task_status = 'RUNNING' and v_next_task_status in ('VERIFYING','FAILED','CANCELLED')) or
    (v_current_task_status = 'VERIFYING' and v_next_task_status in ('COMPLETED','FAILED','CANCELLED'))
  ) then
    raise exception 'ILLEGAL_TASK_STATUS_TRANSITION' using errcode = '55000';
  end if;

  if v_next_task_status = 'COMPLETED'
     and coalesce((v_task.data->>'verificationRequired')::boolean, false) then
    if p_verification_request_id is null
       or p_next_task->>'status' <> 'COMPLETED' then
      raise exception 'PASSED_VERIFICATION_REQUIRED' using errcode = '42501';
    end if;

    select * into v_request
      from public.happy_tenant_records
     where organization_id = p_organization_id
       and workspace_id = p_workspace_id
       and user_id = v_actor
       and entity_type = 'VERIFICATION_REQUEST'
       and record_id = p_verification_request_id
     for share;
    if not found
       or v_request.data->>'missionId' is distinct from p_mission_id
       or v_request.data->>'taskId' is distinct from p_task_id then
      raise exception 'VERIFICATION_REQUEST_BINDING_MISMATCH' using errcode = '42501';
    end if;

    select * into v_verification
      from public.happy_tenant_records
     where organization_id = p_organization_id
       and workspace_id = p_workspace_id
       and user_id = v_actor
       and entity_type = 'VERIFICATION'
       and record_id = p_verification_request_id
     for share;
    if not found
       or v_verification.data->>'requestId' is distinct from p_verification_request_id
       or v_verification.data->>'status' is distinct from 'PASSED'
       or jsonb_typeof(v_verification.data->'evidenceIds') is distinct from 'array'
       or jsonb_array_length(v_verification.data->'evidenceIds') < 1 then
      raise exception 'PASSED_VERIFICATION_REQUIRED' using errcode = '42501';
    end if;

    for v_evidence_id in
      select jsonb_array_elements_text(v_verification.data->'evidenceIds')
    loop
      select * into v_evidence
        from public.happy_tenant_records
       where organization_id = p_organization_id
         and workspace_id = p_workspace_id
         and user_id = v_actor
         and entity_type = 'EVIDENCE'
         and record_id = v_evidence_id
       for share;
      if not found
         or v_evidence.data->>'verificationRequestId' is distinct from p_verification_request_id
         or v_evidence.data->>'missionId' is distinct from p_mission_id
         or v_evidence.data->>'taskId' is distinct from p_task_id then
        raise exception 'VERIFICATION_EVIDENCE_BINDING_MISMATCH' using errcode = '42501';
      end if;
    end loop;
  end if;

  update public.happy_tenant_records
     set data = p_next_task,
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'TASK'
     and record_id = p_task_id
     and version = p_expected_task_version;

  if not found then raise exception 'VERSION_CONFLICT' using errcode = '40001'; end if;

  update public.happy_tenant_records
     set data = p_next_mission,
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'MISSION'
     and record_id = p_mission_id
     and version = p_expected_mission_version;

  if not found then raise exception 'VERSION_CONFLICT' using errcode = '40001'; end if;

  return jsonb_build_object(
    'mission', jsonb_build_object('version', p_expected_mission_version + 1, 'data', p_next_mission),
    'task', jsonb_build_object('version', p_expected_task_version + 1, 'data', p_next_task)
  );
end;
$transition_mission_task$;

-- No grants are issued here. A separate reviewed owner/ACL candidate must
-- establish exact function ownership and least-privilege EXECUTE grants.
revoke all on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.happy_transition_mission_task_atomic(uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text)
  from public, anon, authenticated, service_role;

commit;