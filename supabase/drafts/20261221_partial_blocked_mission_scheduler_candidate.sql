-- Allow independently dependency-ready roots to run while another task in
-- the same mission remains blocked. Approval and terminal mission states stay
-- excluded; task dependencies are still checked under row locks below.
begin;

create or replace function private.happy_worker_claim_mission_task(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_mission_id text,
  p_task_id text,
  p_owner_id text,
  p_lease_milliseconds integer
)
returns table (
  lease_id uuid,
  attempt integer,
  fencing_token bigint,
  expires_at timestamptz,
  task_version bigint,
  execution_request jsonb
)
language plpgsql
security definer
set search_path = pg_catalog
as $claim$
declare
  v_actor uuid;
  v_mission jsonb;
  v_mission_version bigint;
  v_task jsonb;
  v_task_version bigint;
  v_lease_id uuid := gen_random_uuid();
  v_attempt integer;
  v_fencing_token bigint;
  v_expires_at timestamptz;
  v_dependency text;
  v_request private.execution_requests%rowtype;
  v_execution_request jsonb;
  v_created_at_iso text;
  v_updated_at_iso text;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null
     or p_mission_id is null or length(btrim(p_mission_id)) = 0
     or p_task_id is null or length(btrim(p_task_id)) = 0
     or p_owner_id is null or length(btrim(p_owner_id)) = 0
     or p_lease_milliseconds is null
     or p_lease_milliseconds < 5000 or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_LEASE_INPUT' using errcode = '22023';
  end if;

  -- Stable lock order: mission record, then task record, then lease row.
  select r.data, r.version into v_mission, v_mission_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'MISSION'
     and r.record_id = p_mission_id
   for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data, r.version into v_task, v_task_version
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'TASK'
     and r.record_id = p_task_id
   for update;
  if not found then raise exception 'TASK_NOT_FOUND' using errcode = 'P0002'; end if;

  if coalesce(v_mission->>'status','') not in ('READY','RUNNING','VERIFYING','BLOCKED')
     or v_task->>'missionId' is distinct from p_mission_id
     or coalesce(v_task->>'status','') not in ('PENDING','READY','RUNNING')
     or jsonb_typeof(v_mission->'taskIds') <> 'array'
     or not ((v_mission->'taskIds') ? p_task_id) then
    raise exception 'TASK_NOT_ELIGIBLE' using errcode = '55000';
  end if;

  -- RUNNING tasks are reclaimable only when their previous persisted lease
  -- exists and has expired. A missing lease is an ambiguous crash window and
  -- must be reconciled, not treated as proof that dispatch never happened.
  if v_task->>'status' = 'RUNNING' and (
    not exists (
      select 1
        from public.happy_mission_task_leases prior
       where prior.organization_id = p_organization_id
         and prior.workspace_id = p_workspace_id
         and prior.user_id = v_actor
         and prior.mission_id = p_mission_id
         and prior.task_id = p_task_id
         and prior.expires_at <= clock_timestamp()
    )
    or exists (
      select 1
        from public.happy_mission_task_leases prior
        join public.happy_execution_dispatch_outbox dispatched
          on dispatched.organization_id = prior.organization_id
         and dispatched.workspace_id = prior.workspace_id
         and dispatched.user_id = prior.user_id
         and dispatched.lease_id = prior.lease_id
       where prior.organization_id = p_organization_id
         and prior.workspace_id = p_workspace_id
         and prior.user_id = v_actor
         and prior.mission_id = p_mission_id
         and prior.task_id = p_task_id
    )
  ) then
    -- Once an outbox row exists, the external side effect may be in flight or
    -- may already have happened. Lease expiry alone is not replay authority.
    raise exception 'RUNNING_TASK_REQUIRES_RECONCILIATION' using errcode = '55000';
  end if;

  if jsonb_typeof(v_task->'dependencyIds') is distinct from 'array' then
    raise exception 'INVALID_TASK_DEPENDENCIES' using errcode = '22023';
  end if;
  for v_dependency in
    select jsonb_array_elements_text(v_task->'dependencyIds')
  loop
    if not exists (
        select 1
          from public.happy_tenant_records dependency
         where dependency.organization_id = p_organization_id
           and dependency.workspace_id = p_workspace_id
           and dependency.user_id = v_actor
           and dependency.entity_type = 'TASK'
           and dependency.record_id = v_dependency
           and dependency.data->>'missionId' = p_mission_id
           and dependency.data->>'status' = 'COMPLETED'
    ) then
      raise exception 'TASK_DEPENDENCY_NOT_COMPLETED' using errcode = '55000';
    end if;
  end loop;

  v_updated_at_iso := to_char(
    clock_timestamp() at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(data, '{status}', '"RUNNING"'::jsonb, false),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'TASK'
     and record_id = p_task_id
     and version = v_task_version;

  if not found then raise exception 'TASK_VERSION_CONFLICT' using errcode = '40001'; end if;

  update public.happy_tenant_records
     set data = jsonb_set(
           jsonb_set(
             data,
             '{status}',
             to_jsonb(case when v_mission->>'status' = 'BLOCKED' then 'BLOCKED' else 'RUNNING' end),
             false
           ),
           '{updatedAt}', to_jsonb(v_updated_at_iso), false
         ),
         version = version + 1,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and entity_type = 'MISSION'
     and record_id = p_mission_id
     and version = v_mission_version;

  if not found then raise exception 'MISSION_VERSION_CONFLICT' using errcode = '40001'; end if;

  insert into public.happy_mission_task_leases (
    organization_id, workspace_id, user_id, mission_id, task_id,
    lease_id, owner_id, attempt, fencing_token, expires_at
  ) values (
    p_organization_id, p_workspace_id, v_actor, p_mission_id, p_task_id,
    v_lease_id, p_owner_id, 1, 1,
    clock_timestamp() + make_interval(secs => p_lease_milliseconds::double precision / 1000)
  )
  on conflict (organization_id, workspace_id, user_id, mission_id, task_id)
  do update set
    lease_id = excluded.lease_id,
    owner_id = excluded.owner_id,
    attempt = happy_mission_task_leases.attempt + 1,
    fencing_token = happy_mission_task_leases.fencing_token + 1,
    expires_at = excluded.expires_at,
    updated_at = clock_timestamp()
  where happy_mission_task_leases.expires_at <= clock_timestamp()
  returning happy_mission_task_leases.attempt,
            happy_mission_task_leases.fencing_token,
            happy_mission_task_leases.expires_at
       into v_attempt, v_fencing_token, v_expires_at;

  if not found then raise exception 'LEASE_HELD' using errcode = '55P03'; end if;

  -- A worker may claim only a task with one persisted, approved founder-gated
  -- execution envelope bound to this exact tenant, mission and task.
  select r.* into v_request
    from private.execution_requests r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor
     and r.executor_user_id = v_actor
     and r.mission_id = p_mission_id
     and r.task_id = p_task_id
     and r.status = 'READY'
     and r.approval_status = 'APPROVED'
     and r.requires_approval is true
     and r.risk = 'HIGH'
     and r.required_approval_role = 'FOUNDER'
     and r.decided_by is not null
     and r.decided_by not in (r.requester_user_id, r.executor_user_id)
     and r.decided_at is not null
     and r.capability in ('CODE','FILE','API','BROWSER','SHELL','DATABASE','AI','DEPLOYMENT','PUBLISH','AUTOMATION')
     and r.action is not null and length(btrim(r.action)) > 0
     and jsonb_typeof(r.input) = 'object'
     and r.input_digest ~ '^[0-9a-f]{64}$'
     and r.envelope_digest ~ '^[0-9a-f]{64}$'
     and r.idempotency_key is not null and length(btrim(r.idempotency_key)) > 0
   order by r.created_at desc
   limit 1
   for update;
  if not found then
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED' using errcode = '42501';
  end if;

  v_created_at_iso := to_char(
    v_request.created_at at time zone 'UTC',
    'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"'
  );
  v_execution_request := jsonb_build_object(
    'id',v_request.request_id,
    'taskId',v_request.task_id,
    'missionId',v_request.mission_id,
    'capability',v_request.capability,
    'action',v_request.action,
    'input',v_request.input,
    'targetReference',v_request.target_reference,
    'requiresApproval',true,
    'approved',true,
    'risk',v_request.risk,
    'createdAt',v_created_at_iso
  );

  return query select v_lease_id, v_attempt, v_fencing_token, v_expires_at, v_task_version + 1, v_execution_request;
end;
$claim$;

commit;
