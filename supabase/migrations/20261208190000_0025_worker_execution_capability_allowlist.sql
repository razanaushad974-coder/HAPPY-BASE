-- HAPPY ordered worker execution capability allowlist migration.
-- Source reviewed candidate: supabase/drafts/20261208_worker_execution_capability_allowlist_candidate.sql.
-- Disposable-local integration and owner/grant review required before ordering.
begin;

-- Worker execution authority is the intersection of the session_user-mapped
-- principal and tenant-grant capability arrays. Both rows are operator-managed.
create or replace function private.happy_worker_execution_capability_allowed(
  p_worker_principal_id uuid,p_organization_id uuid,p_workspace_id uuid,
  p_user_id uuid,p_execution_capability text
) returns boolean
language sql stable security definer set search_path = pg_catalog
as $allowed$
 select p_worker_principal_id is not null
    and p_organization_id is not null and p_workspace_id is not null
    and p_user_id is not null
    and p_execution_capability is not null
    and p_execution_capability = any(array[
      'CODE','FILE','API','BROWSER','SHELL','DATABASE','AI',
      'DEPLOYMENT','PUBLISH','AUTOMATION'
    ]::text[])
    and exists (
      select 1 from private.happy_worker_principal_registry p
      join private.happy_worker_tenant_grants g
        on g.worker_principal_id=p.worker_principal_id
      where p.worker_principal_id=p_worker_principal_id
        and p.db_login_role=session_user::text
        and p.enabled is true and p.activated_at is not null and p.revoked_at is null
        and p.capabilities @> array[p_execution_capability]::text[]
        and g.organization_id=p_organization_id and g.workspace_id=p_workspace_id
        and g.user_id=p_user_id and g.enabled is true
        and g.capabilities @> array[p_execution_capability]::text[]
    );
$allowed$;
revoke all on function private.happy_worker_execution_capability_allowed(uuid,uuid,uuid,uuid,text)
 from public,anon,authenticated,service_role;
grant create on schema private to happy_worker_registry_owner;
alter function private.happy_worker_execution_capability_allowed(uuid,uuid,uuid,uuid,text)
 owner to happy_worker_registry_owner;
revoke create on schema private from happy_worker_registry_owner;
grant execute on function private.happy_worker_execution_capability_allowed(uuid,uuid,uuid,uuid,text)
 to happy_worker_scheduler_rpc_owner;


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

  if coalesce(v_mission->>'status','') not in ('READY','RUNNING','VERIFYING')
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
           jsonb_set(data, '{status}', '"RUNNING"'::jsonb, false),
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

  if not private.happy_worker_execution_capability_allowed(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,v_request.capability
  ) then
    raise exception 'WORKER_EXECUTION_CAPABILITY_DENIED' using errcode = '42501';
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

-- Worker-only twin of happy_enqueue_mission_dispatch; uses DB-derived identity and a
-- transactionally locked worker-to-user tenant scope.

create or replace function private.happy_worker_claim_next_dispatch_outbox(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_owner_id text
)
returns setof public.happy_execution_dispatch_outbox
language plpgsql
security definer
set search_path = pg_catalog
as $claim_next$
declare
  v_actor uuid;
  v_lease public.happy_mission_task_leases%rowtype;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_request private.execution_requests%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null or p_owner_id is null or length(btrim(p_owner_id)) = 0 then
    raise exception 'WORKER_TENANT_SCOPE_REQUIRED' using errcode = '42501';
  end if;

  -- Lock one eligible lease first. SKIP LOCKED lets concurrent workers safely
  -- compete without selecting a lease another worker is currently claiming.
  select l.* into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id
     and l.workspace_id = p_workspace_id
     and l.user_id = v_actor
     and l.owner_id = p_owner_id
     and l.expires_at > clock_timestamp()
     and l.fencing_token > 0
     and exists (
       select 1
         from public.happy_execution_dispatch_outbox o
        where o.organization_id = l.organization_id
          and o.workspace_id = l.workspace_id
          and o.user_id = l.user_id
          and o.lease_id = l.lease_id
          and o.fencing_token = l.fencing_token
          and o.status = 'PENDING'
          and private.happy_worker_execution_capability_allowed(
            p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,o.capability
          )
     )
   order by l.updated_at, l.lease_id
   limit 1
   for update of l skip locked;

  if not found then
    return;
  end if;

  -- Preserve the common lease -> outbox lock order and re-check all bindings
  -- after acquiring the outbox lock.
  select o.* into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.lease_id = v_lease.lease_id
     and o.fencing_token = v_lease.fencing_token
     and o.status = 'PENDING'
   order by o.created_at, o.outbox_id
   limit 1
   for update;

  if not found then
    return;
  end if;

  if v_lease.expires_at <= clock_timestamp()
     or v_lease.owner_id is null or length(btrim(v_lease.owner_id)) = 0
     or v_outbox.lease_id <> v_lease.lease_id
     or v_outbox.fencing_token <> v_lease.fencing_token then
    raise exception 'STALE_OR_EXPIRED_DISPATCH_LEASE' using errcode = '55000';
  end if;

  -- Approval is revalidated at dispatch time, not only when the outbox was
  -- enqueued. The request row is locked so a concurrent approval revocation
  -- cannot race the transition from PENDING to DISPATCHED.
  select r.* into v_request
    from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor
     and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id
     and r.task_id = v_outbox.task_id
   for share;

  if not found
     or v_request.status <> 'READY'
     or v_request.approval_status <> 'APPROVED'
     or v_request.requires_approval is distinct from true
     or v_request.required_approval_role <> 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id,v_request.executor_user_id)
     or v_request.decided_at is null
     or v_request.risk <> 'HIGH'
     or v_request.idempotency_key <> v_outbox.idempotency_key
     or v_request.capability <> v_outbox.capability
     or v_request.action <> v_outbox.action then
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED' using errcode = '42501';
  end if;

  if not private.happy_worker_execution_capability_allowed(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,v_outbox.capability
  ) then
    raise exception 'WORKER_EXECUTION_CAPABILITY_DENIED' using errcode = '42501';
  end if;

  update public.happy_execution_dispatch_outbox
     set status = 'DISPATCHED',
         updated_at = clock_timestamp()
   where outbox_id = v_outbox.outbox_id
     and organization_id = p_organization_id
     and workspace_id = p_workspace_id
     and user_id = v_actor
     and status = 'PENDING'
  returning * into v_outbox;

  if not found then
    raise exception 'OUTBOX_ALREADY_CLAIMED' using errcode = '55000';
  end if;

  return next v_outbox;
  return;
end;
$claim_next$;

-- Worker-only twin of happy_record_dispatch_outcome; uses DB-derived identity and a
-- transactionally locked worker-to-user tenant scope.

commit;
