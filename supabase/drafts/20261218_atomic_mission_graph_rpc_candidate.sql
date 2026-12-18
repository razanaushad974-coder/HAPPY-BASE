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
     or nullif(btrim(p_mission->>'goal'), '') is null
     or nullif(btrim(p_mission->>'planId'), '') is null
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
           or nullif(btrim(task->>'action'), '') is null
           or task->>'action' not in (
             'UNDERSTAND','RESEARCH','CREATE','MODIFY','BUILD','TEST','REQUEST',
             'CALL','GET','POST','PUT','PATCH','DELETE','VERIFY','DEPLOY',
             'PUBLISH','AUTOMATE','CONTROL','DB_SELECT','DB_QUERY','DB_INSERT',
             'DB_UPDATE','DB_DELETE','DB_TRANSACTION'
           )
           or coalesce((task->>'order')::integer, 0) < 1
           or coalesce((task->>'retryCount')::integer, -1) <> 0
           or coalesce((task->>'maxRetries')::integer, -1) <> 3
           or jsonb_typeof(task->'requiresApproval') is distinct from 'boolean'
           or jsonb_typeof(task->'verificationRequired') is distinct from 'boolean'
           or (
             task->>'action' in (
               'POST','PUT','PATCH','DELETE','DEPLOY','PUBLISH','CONTROL',
               'DB_INSERT','DB_UPDATE','DB_DELETE','DB_TRANSACTION'
             )
             and (task->>'requiresApproval')::boolean is not true
           )
           or jsonb_typeof(task->'dependencyIds') is distinct from 'array'
           or jsonb_typeof(task->'dependentTaskIds') is distinct from 'array'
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
       select count(distinct (task->>'order')::integer)
         from jsonb_array_elements(p_tasks) as tasks(task)
     ) <> v_task_count
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
         cross join lateral jsonb_array_elements_text(task->'dependencyIds') as deps(value)
        where not exists (
          select 1
            from jsonb_array_elements(p_tasks) as candidates(candidate)
           where candidate->>'id' = deps.value
             and (candidate->'dependentTaskIds') ? (task->>'id')
        )
     )
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
         cross join lateral jsonb_array_elements_text(task->'dependentTaskIds') as dependents(value)
        where not exists (
          select 1
            from jsonb_array_elements(p_tasks) as candidates(candidate)
           where candidate->>'id' = dependents.value
             and (candidate->'dependencyIds') ? (task->>'id')
        )
     )
     or exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
        where jsonb_array_length(task->'dependentTaskIds') <> (
          select count(distinct value)
            from jsonb_array_elements_text(task->'dependentTaskIds') as dependents(value)
        )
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
  if p_mission->>'status' <> 'WAITING_APPROVAL'
     and exists (
       select 1
         from jsonb_array_elements(p_tasks) as tasks(task)
        where (task->>'requiresApproval')::boolean is true
     ) then
    raise exception 'MISSION_APPROVAL_REQUIRED' using errcode = '42501';
  end if;

  if exists (
    with recursive edges(task_id, dependency_id) as (
      select task->>'id', deps.value
        from jsonb_array_elements(p_tasks) as tasks(task)
        cross join lateral jsonb_array_elements_text(task->'dependencyIds') as deps(value)
    ),
    reach(start_id, node_id) as (
      select task_id, dependency_id from edges
      union
      select reach.start_id, edges.dependency_id
        from reach
        join edges on edges.task_id = reach.node_id
    )
    select 1 from reach where start_id = node_id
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
  v_graph_task record;
  v_graph_task_count integer := 0;
  v_total integer := 0;
  v_completed_count integer := 0;
  v_failed_count integer := 0;
  v_blocked_count integer := 0;
  v_running_count integer := 0;
  v_verifying_count integer := 0;
  v_expected_completed jsonb := '[]'::jsonb;
  v_expected_failed jsonb := '[]'::jsonb;
  v_expected_blocked jsonb := '[]'::jsonb;
  v_expected_progress integer := 0;
  v_expected_mission_status text;
begin
  v_actor := private.happy_current_authenticated_user_id();
  if v_actor is null
     or not public.happy_lock_active_tenant_scope(p_organization_id, p_workspace_id) then
    raise exception 'TENANT_SCOPE_DENIED' using errcode = '42501';
  end if;

  if p_mission_id is null or length(btrim(p_mission_id)) = 0
     or p_task_id is null or length(btrim(p_task_id)) = 0
     or p_expected_mission_version is null or p_expected_task_version is null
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

  if jsonb_typeof(v_mission.data->'taskIds') is distinct from 'array'
     or jsonb_array_length(v_mission.data->'taskIds') < 1
     or (select count(*) from jsonb_array_elements_text(v_mission.data->'taskIds'))
        <> (select count(distinct value) from jsonb_array_elements_text(v_mission.data->'taskIds') as ids(value)) then
    raise exception 'MISSION_TASK_GRAPH_MISMATCH' using errcode = '22023';
  end if;

  -- Lock every task in deterministic order after the mission lock. This
  -- serializes aggregate derivation across concurrent task transitions.
  for v_graph_task in
    select record_id, data
      from public.happy_tenant_records
     where organization_id = p_organization_id
       and workspace_id = p_workspace_id
       and user_id = v_actor
       and entity_type = 'TASK'
       and record_id in (
         select jsonb_array_elements_text(v_mission.data->'taskIds')
       )
     order by record_id
     for update
  loop
    v_graph_task_count := v_graph_task_count + 1;
    if v_graph_task.data->>'missionId' is distinct from p_mission_id
       or not ((v_mission.data->'taskIds') ? v_graph_task.record_id) then
      raise exception 'MISSION_TASK_BINDING_MISMATCH' using errcode = '42501';
    end if;
  end loop;

  if v_graph_task_count <> jsonb_array_length(v_mission.data->'taskIds') then
    raise exception 'MISSION_TASK_GRAPH_INCOMPLETE' using errcode = 'P0002';
  end if;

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

  -- The client may request only a status transition. It cannot rewrite task
  -- action, dependencies, approval flags, retry policy, identity or metadata.
  if (p_next_task - 'status' - 'updatedAt')
       is distinct from (v_task.data - 'status' - 'updatedAt')
     or nullif(btrim(p_next_task->>'updatedAt'), '') is null then
    raise exception 'MISSION_TASK_IMMUTABLE_FIELDS_CHANGED' using errcode = '42501';
  end if;

  -- Mission task membership and plan/goal identity are immutable. Only the
  -- aggregate fields derived below may change with a task transition.
  if (p_next_mission - 'status' - 'completedTaskIds' - 'failedTaskIds'
        - 'blockedTaskIds' - 'progressPercent' - 'updatedAt')
       is distinct from (v_mission.data - 'status' - 'completedTaskIds'
        - 'failedTaskIds' - 'blockedTaskIds' - 'progressPercent' - 'updatedAt')
     or nullif(btrim(p_next_mission->>'updatedAt'), '') is null then
    raise exception 'MISSION_IMMUTABLE_FIELDS_CHANGED' using errcode = '42501';
  end if;

  v_current_task_status := v_task.data->>'status';
  v_next_task_status := p_next_task->>'status';
  if not (
    (v_current_task_status = 'PENDING' and v_next_task_status in ('READY','RUNNING','BLOCKED','CANCELLED')) or
    (v_current_task_status = 'READY' and v_next_task_status in ('RUNNING','BLOCKED','CANCELLED')) or
    (v_current_task_status = 'BLOCKED' and v_next_task_status in ('READY','CANCELLED')) or
    (v_current_task_status = 'RUNNING' and v_next_task_status in ('VERIFYING','FAILED','BLOCKED','CANCELLED')) or
    (v_current_task_status = 'VERIFYING' and v_next_task_status in ('COMPLETED','FAILED','BLOCKED','CANCELLED'))
  ) then
    raise exception 'ILLEGAL_TASK_STATUS_TRANSITION' using errcode = '55000';
  end if;

  if v_next_task_status = 'RUNNING'
     and v_current_task_status <> 'RUNNING' then
    if v_mission.data->>'status' not in ('READY','RUNNING','VERIFYING') then
      raise exception 'MISSION_NOT_EXECUTABLE' using errcode = '55000';
    end if;
    if exists (
      select 1
        from jsonb_array_elements_text(v_task.data->'dependencyIds') as deps(value)
       where not exists (
         select 1
           from public.happy_tenant_records dependency
          where dependency.organization_id = p_organization_id
            and dependency.workspace_id = p_workspace_id
            and dependency.user_id = v_actor
            and dependency.entity_type = 'TASK'
            and dependency.record_id = deps.value
            and dependency.data->>'missionId' = p_mission_id
            and dependency.data->>'status' = 'COMPLETED'
            and (v_mission.data->'taskIds') ? dependency.record_id
       )
    ) then
      raise exception 'MISSION_DEPENDENCIES_NOT_COMPLETED' using errcode = '55000';
    end if;
  end if;

  if p_verification_request_id is not null
     and not (
       v_next_task_status = 'COMPLETED'
       and coalesce((v_task.data->>'verificationRequired')::boolean, false)
     ) then
    raise exception 'UNEXPECTED_VERIFICATION_REQUEST_BINDING' using errcode = '42501';
  end if;

  if v_next_task_status = 'COMPLETED'
     and coalesce((v_task.data->>'verificationRequired')::boolean, false) then
    if p_verification_request_id is null
       or p_next_task->>'status' <> 'COMPLETED' then
      raise exception 'PASSED_VERIFICATION_REQUIRED' using errcode = '42501';
    end if;

    -- Verification request/result/evidence records are immutable through the
    -- generic tenant RPCs. Read them without row locks: the mission RPC owner
    -- intentionally has UPDATE RLS only for MISSION/TASK rows.
    select * into v_request
      from public.happy_tenant_records
     where organization_id = p_organization_id
       and workspace_id = p_workspace_id
       and user_id = v_actor
       and entity_type = 'VERIFICATION_REQUEST'
       and record_id = p_verification_request_id
     ;
    if not found
       or v_request.data->>'id' is distinct from p_verification_request_id
       or v_request.data->>'missionId' is distinct from p_mission_id
       or v_request.data->>'taskId' is distinct from p_task_id
       or jsonb_typeof(v_request.data->'criteria') is distinct from 'array'
       or jsonb_array_length(v_request.data->'criteria') < 1
       or exists (
         select 1
           from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
          where jsonb_typeof(criteria.value) is distinct from 'object'
             or nullif(btrim(criteria.value->>'id'), '') is null
             or nullif(btrim(criteria.value->>'description'), '') is null
             or nullif(btrim(criteria.value->>'expected'), '') is null
             or jsonb_typeof(criteria.value->'required') is distinct from 'boolean'
       )
       or (
         select count(*) from jsonb_array_elements(v_request.data->'criteria')
       ) <> (
         select count(distinct value->>'id')
           from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
       )
       or not exists (
         select 1 from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
          where criteria.value->'required' = 'true'::jsonb
       ) then
      raise exception 'VERIFICATION_REQUEST_BINDING_MISMATCH' using errcode = '42501';
    end if;

    -- Verification results are persisted under their generated result ID.
    -- Resolve by the immutable requestId payload binding, not by assuming the
    -- result row's record_id equals the request ID. Prefer a direct-ID result
    -- when present, matching the application resolver, then newest verifiedAt.
    select * into v_verification
      from public.happy_tenant_records
     where organization_id = p_organization_id
       and workspace_id = p_workspace_id
       and user_id = v_actor
       and entity_type = 'VERIFICATION'
       and data->>'requestId' = p_verification_request_id
       and record_id = data->>'id'
       and pg_input_is_valid(data->>'verifiedAt', 'timestamptz')
     order by (record_id = p_verification_request_id) desc,
              (data->>'verifiedAt')::timestamptz desc,
              record_id desc
     limit 1;
    if not found
       or v_verification.data->>'requestId' is distinct from p_verification_request_id
       or v_verification.data->>'id' is distinct from v_verification.record_id
       or not pg_input_is_valid(v_verification.data->>'verifiedAt', 'timestamptz')
       or v_verification.data->>'status' is distinct from 'PASSED'
       or v_verification.data->>'confidence' is distinct from 'HIGH'
       or jsonb_typeof(v_verification.data->'passedCriteria') is distinct from 'array'
       or jsonb_typeof(v_verification.data->'failedCriteria') is distinct from 'array'
       or jsonb_typeof(v_verification.data->'partialCriteria') is distinct from 'array'
       or (
         jsonb_array_length(v_verification.data->'passedCriteria')
         + jsonb_array_length(v_verification.data->'failedCriteria')
         + jsonb_array_length(v_verification.data->'partialCriteria')
       ) <> jsonb_array_length(v_request.data->'criteria')
       or exists (
         select 1
           from (
             select value from jsonb_array_elements(v_verification.data->'passedCriteria')
             union all
             select value from jsonb_array_elements(v_verification.data->'failedCriteria')
             union all
             select value from jsonb_array_elements(v_verification.data->'partialCriteria')
           ) as outcomes(value)
          where jsonb_typeof(outcomes.value) is distinct from 'string'
             or nullif(btrim(outcomes.value #>> '{}'), '') is null
       )
       or exists (
         select 1
           from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
          where
            (select count(*) from jsonb_array_elements_text(v_verification.data->'passedCriteria') ids(value)
              where ids.value = criteria.value->>'id')
            + (select count(*) from jsonb_array_elements_text(v_verification.data->'failedCriteria') ids(value)
              where ids.value = criteria.value->>'id')
            + (select count(*) from jsonb_array_elements_text(v_verification.data->'partialCriteria') ids(value)
              where ids.value = criteria.value->>'id') <> 1
       )
       or exists (
         select 1
           from jsonb_array_elements(v_verification.data->'passedCriteria') as ids(value)
          where jsonb_typeof(ids.value) is distinct from 'string'
       )
       or exists (
         select 1
           from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
          where criteria.value->'required' = 'true'::jsonb
            and not ((v_verification.data->'passedCriteria') ? (criteria.value->>'id'))
       )
       or exists (
         select 1
           from jsonb_array_elements(v_request.data->'criteria') as criteria(value)
          where criteria.value->'required' = 'true'::jsonb
            and (
              (v_verification.data->'failedCriteria') ? (criteria.value->>'id')
              or (v_verification.data->'partialCriteria') ? (criteria.value->>'id')
            )
       )
       or jsonb_typeof(v_verification.data->'evidenceIds') is distinct from 'array'
       or jsonb_array_length(v_verification.data->'evidenceIds') < 1
       or exists (
         select 1
           from jsonb_array_elements(v_verification.data->'evidenceIds') as evidence(value)
          where jsonb_typeof(evidence.value) is distinct from 'string'
             or nullif(btrim(evidence.value #>> '{}'), '') is null
       )
       or (
         select count(*) from jsonb_array_elements_text(v_verification.data->'evidenceIds')
       ) <> (
         select count(distinct value)
           from jsonb_array_elements_text(v_verification.data->'evidenceIds') as ids(value)
       ) then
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
       ;
      if not found
         or v_evidence.data->>'id' is distinct from v_evidence_id
         or v_evidence.data->>'verificationRequestId' is distinct from p_verification_request_id
         or v_evidence.data->>'missionId' is distinct from p_mission_id
         or v_evidence.data->>'taskId' is distinct from p_task_id
         or coalesce(nullif(btrim(v_evidence.data->>'executionRequestId'), ''), '')
            is distinct from coalesce(nullif(btrim(v_request.data->>'executionRequestId'), ''), '') then
        raise exception 'VERIFICATION_EVIDENCE_BINDING_MISMATCH' using errcode = '42501';
      end if;
    end loop;
  end if;

  -- Derive mission aggregates from the locked durable task graph plus
  -- the requested target status. Never trust caller-supplied aggregate JSON.
  select count(*),
         count(*) filter (where effective_status = 'COMPLETED'),
         count(*) filter (where effective_status = 'FAILED'),
         count(*) filter (where effective_status = 'BLOCKED'),
         count(*) filter (where effective_status = 'RUNNING'),
         count(*) filter (where effective_status = 'VERIFYING'),
         coalesce(jsonb_agg(record_id order by task_ordinal) filter (where effective_status = 'COMPLETED'), '[]'::jsonb),
         coalesce(jsonb_agg(record_id order by task_ordinal) filter (where effective_status = 'FAILED'), '[]'::jsonb),
         coalesce(jsonb_agg(record_id order by task_ordinal) filter (where effective_status = 'BLOCKED'), '[]'::jsonb)
    into v_total, v_completed_count, v_failed_count, v_blocked_count,
         v_running_count, v_verifying_count,
         v_expected_completed, v_expected_failed, v_expected_blocked
    from (
      select tenant_task.record_id,
             case when tenant_task.record_id = p_task_id then v_next_task_status
                  else tenant_task.data->>'status' end as effective_status,
             declared.task_ordinal
        from public.happy_tenant_records tenant_task
        join jsonb_array_elements_text(v_mission.data->'taskIds')
          with ordinality as declared(task_id, task_ordinal)
          on declared.task_id = tenant_task.record_id
       where tenant_task.organization_id = p_organization_id
         and tenant_task.workspace_id = p_workspace_id
         and tenant_task.user_id = v_actor
         and tenant_task.entity_type = 'TASK'
    ) graph;

  if v_total <> jsonb_array_length(v_mission.data->'taskIds') or v_total < 1 then
    raise exception 'MISSION_TASK_GRAPH_INCOMPLETE' using errcode = 'P0002';
  end if;

  v_expected_progress := round((v_completed_count::numeric / v_total) * 100)::integer;
  v_expected_mission_status := v_mission.data->>'status';
  if v_failed_count > 0 then
    v_expected_mission_status := 'FAILED';
  elsif v_blocked_count > 0 then
    v_expected_mission_status := 'BLOCKED';
  elsif v_completed_count = v_total then
    v_expected_mission_status := 'COMPLETED';
  elsif v_running_count > 0 then
    v_expected_mission_status := 'RUNNING';
  elsif v_verifying_count > 0 then
    v_expected_mission_status := 'VERIFYING';
  elsif v_mission.data->>'status' = 'BLOCKED'
        and v_failed_count = 0 and v_blocked_count = 0 then
    v_expected_mission_status := 'READY';
  end if;

  if p_next_mission->>'status' is distinct from v_expected_mission_status
     or p_next_mission->'completedTaskIds' is distinct from v_expected_completed
     or p_next_mission->'failedTaskIds' is distinct from v_expected_failed
     or p_next_mission->'blockedTaskIds' is distinct from v_expected_blocked
     or coalesce((p_next_mission->>'progressPercent')::integer, -1) <> v_expected_progress then
    raise exception 'MISSION_AGGREGATE_MISMATCH' using errcode = '42501';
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

  -- Append immutable audit evidence in this same PostgreSQL transaction.
  -- Any event constraint/policy failure rolls back both aggregate updates.
  insert into private.mission_task_transition_events (
    organization_id, workspace_id, user_id, actor_user_id,
    mission_id, task_id, from_status, to_status,
    mission_version_before, mission_version_after,
    task_version_before, task_version_after,
    verification_request_id, occurred_at
  ) values (
    p_organization_id, p_workspace_id, v_actor, v_actor,
    p_mission_id, p_task_id, v_current_task_status, v_next_task_status,
    p_expected_mission_version, p_expected_mission_version + 1,
    p_expected_task_version, p_expected_task_version + 1,
    p_verification_request_id, clock_timestamp()
  );

  return jsonb_build_object(
    'mission', jsonb_build_object('version', p_expected_mission_version + 1, 'data', p_next_mission),
    'task', jsonb_build_object('version', p_expected_task_version + 1, 'data', p_next_task)
  );
end;
$transition_mission_task$;

-- Immutable audit evidence for every durable mission task status transition.
-- The event is inserted by the same RPC transaction as task + mission updates.
create table if not exists private.mission_task_transition_events (
  event_id uuid primary key default gen_random_uuid(),
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null references auth.users(id) on delete restrict,
  actor_user_id uuid not null references auth.users(id) on delete restrict,
  mission_id text not null check (length(btrim(mission_id)) > 0),
  task_id text not null check (length(btrim(task_id)) > 0),
  from_status text not null,
  to_status text not null,
  mission_version_before bigint not null check (mission_version_before >= 1),
  mission_version_after bigint not null check (mission_version_after = mission_version_before + 1),
  task_version_before bigint not null check (task_version_before >= 1),
  task_version_after bigint not null check (task_version_after = task_version_before + 1),
  verification_request_id text,
  occurred_at timestamptz not null,
  constraint happy_mission_task_transition_status_change
    check (from_status <> to_status),
  constraint happy_mission_task_transition_workspace_fk
    foreign key (organization_id, workspace_id)
    references private.workspaces(organization_id, workspace_id)
    on delete restrict
);

create index if not exists mission_task_transition_events_scope_idx
  on private.mission_task_transition_events
    (organization_id, workspace_id, user_id, mission_id, occurred_at, event_id);

-- A task version can produce at most one transition event in a tenant mission.
-- This is a second idempotency boundary in addition to the row-version CAS.
create unique index if not exists mission_task_transition_events_version_uidx
  on private.mission_task_transition_events
    (organization_id, workspace_id, mission_id, task_id, task_version_after);

alter table private.mission_task_transition_events enable row level security;
revoke all on private.mission_task_transition_events
  from public, anon, authenticated, service_role;

create or replace function private.reject_mission_task_transition_event_mutation()
returns trigger
language plpgsql
set search_path = pg_catalog
as $immutable_task_event$
begin
  raise exception 'MISSION_TASK_TRANSITION_EVIDENCE_IS_APPEND_ONLY'
    using errcode = '55000';
end;
$immutable_task_event$;
revoke all on function private.reject_mission_task_transition_event_mutation()
  from public, anon, authenticated, service_role;

drop trigger if exists happy_mission_task_transition_event_immutable
  on private.mission_task_transition_events;
create trigger happy_mission_task_transition_event_immutable
before update or delete on private.mission_task_transition_events
for each row execute function private.reject_mission_task_transition_event_mutation();

drop trigger if exists happy_mission_task_transition_event_no_truncate
  on private.mission_task_transition_events;
create trigger happy_mission_task_transition_event_no_truncate
before truncate on private.mission_task_transition_events
for each statement execute function private.reject_mission_task_transition_event_mutation();

-- The owner-specific INSERT policy and column grant are installed only after
-- happy_mission_graph_rpc_owner is created in the separate ACL candidate.
-- No grants are issued here. A separate reviewed owner/ACL candidate must
-- establish exact function ownership and least-privilege EXECUTE grants.
revoke all on function public.happy_create_mission_graph(uuid, uuid, jsonb, jsonb)
  from public, anon, authenticated, service_role;
revoke all on function public.happy_transition_mission_task_atomic(uuid, uuid, text, text, bigint, bigint, jsonb, jsonb, text)
  from public, anon, authenticated, service_role;

commit;