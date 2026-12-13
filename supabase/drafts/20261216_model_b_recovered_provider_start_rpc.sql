-- HAPPY Model B recovered provider-start intent.
-- DESIGN CANDIDATE ONLY. Disposable local PostgreSQL 17 only.
-- A successful COMMITTED result is the only response that permits a provider
-- call. ALREADY_COMMITTED, EXPIRED, DENIED, and unknown/lost responses do not.

begin;

grant update (provider_started_at)
  on private.happy_dispatch_attempts to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_worker_mark_recovered_provider_start_intent(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_recovery_capability text,
  p_provider_id text
)
returns table (
  intent_status text,
  outbox_id uuid,
  attempt_id uuid,
  epoch bigint,
  claim_token uuid,
  owner_id text,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog
as $recovered_start$
declare
  v_actor uuid;
  v_principal_id uuid;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_mission jsonb;
  v_task jsonb;
  v_lease public.happy_mission_task_leases%rowtype;
  v_request private.execution_requests%rowtype;
  v_head private.happy_dispatch_attempts%rowtype;
  v_cap private.happy_dispatch_recovery_capabilities%rowtype;
  v_digest bytea;
  v_now timestamptz;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null or p_outbox_id is null
     or p_recovery_capability is null or length(p_recovery_capability) <> 64
     or p_recovery_capability !~ '^[0-9a-f]{64}$'
     or p_provider_id is null or length(btrim(p_provider_id)) = 0 then
    raise exception 'INVALID_RECOVERED_PROVIDER_START_INTENT'
      using errcode = '22023';
  end if;

  select principal.worker_principal_id into v_principal_id
    from private.happy_require_worker_principal('CONTROL') principal
   where principal.worker_principal_id = p_worker_principal_id;
  if not found then
    raise exception 'WORKER_PRINCIPAL_SCOPE_MISMATCH' using errcode = '42501';
  end if;
  v_digest := extensions.digest(convert_to(p_recovery_capability,'UTF8'),'sha256');

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id
     and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  -- Keep the scheduler's global lock order. The original task lease is locked
  -- and compared to the immutable outbox, never renewed or transferred.
  select r.data into v_mission
    from public.happy_tenant_records r
   where r.organization_id=p_organization_id and r.workspace_id=p_workspace_id
     and r.user_id=v_actor and r.entity_type='MISSION'
     and r.record_id=v_outbox.mission_id for update;
  if not found or coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select r.data into v_task
    from public.happy_tenant_records r
   where r.organization_id=p_organization_id and r.workspace_id=p_workspace_id
     and r.user_id=v_actor and r.entity_type='TASK'
     and r.record_id=v_outbox.task_id for update;
  if not found or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id
     and l.task_id=v_outbox.task_id for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED'
     or v_outbox.lease_id is distinct from v_lease.lease_id
     or v_outbox.fencing_token is distinct from v_lease.fencing_token then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_request
    from private.execution_requests r
   where r.request_id=v_outbox.execution_request_id
     and r.organization_id=p_organization_id and r.workspace_id=p_workspace_id
     and r.requester_user_id=v_actor and r.executor_user_id=v_actor
     and r.mission_id=v_outbox.mission_id and r.task_id=v_outbox.task_id
   for share;
  if not found or v_request.status not in ('READY','RUNNING')
     or v_request.approval_status is distinct from 'APPROVED'
     or v_request.requires_approval is distinct from true
     or v_request.required_approval_role is distinct from 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id,v_request.executor_user_id)
     or v_request.decided_at is null
     or v_request.risk is distinct from 'HIGH'
     or v_request.idempotency_key is distinct from v_outbox.idempotency_key then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_head
    from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id for update;
  if not found then
    return query select 'RECONCILIATION_REQUIRED',p_outbox_id,null::uuid,null::bigint,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_cap
    from private.happy_dispatch_recovery_capabilities c
   where c.capability_digest=v_digest
     and c.organization_id=p_organization_id
     and c.workspace_id=p_workspace_id
     and c.user_id=v_actor
     and c.outbox_id=p_outbox_id
     and c.worker_principal_id=v_principal_id;
  if not found
     or v_cap.original_lease_id is distinct from v_outbox.lease_id
     or v_cap.original_fencing_token is distinct from v_outbox.fencing_token
     or v_cap.recovered_attempt_id is distinct from v_head.attempt_id
     or v_cap.recovered_epoch is distinct from v_head.epoch
     or v_cap.recovered_claim_token is distinct from v_head.claim_token
     or v_cap.recovered_owner_id is distinct from v_head.owner_id
     or v_head.owner_id is distinct from session_user::text then
    return query select 'DENIED',p_outbox_id,null::uuid,v_head.epoch,null::uuid,null::text,null::timestamptz;
    return;
  end if;

  -- A retry after a committed start marker is deliberately non-authorizing:
  -- it tells the caller that the barrier exists but never permits a second call.
  if v_head.provider_started_at is not null then
    if v_cap.consumed_at is not null and v_cap.revoked_at is null then
      return query select 'ALREADY_COMMITTED',p_outbox_id,v_head.attempt_id,
        v_head.epoch,v_head.claim_token,v_head.owner_id,v_head.expires_at;
    else
      return query select 'RECONCILIATION_REQUIRED',p_outbox_id,null::uuid,
        v_head.epoch,null::uuid,null::text,v_head.expires_at;
    end if;
    return;
  end if;

  if v_cap.revoked_at is not null or v_cap.consumed_at is not null then
    return query select 'DENIED',p_outbox_id,null::uuid,v_head.epoch,null::uuid,null::text,v_head.expires_at;
    return;
  end if;

  v_now := clock_timestamp();
  if v_cap.expires_at <= v_now or v_head.expires_at <= v_now then
    return query select 'EXPIRED',p_outbox_id,null::uuid,v_head.epoch,null::uuid,null::text,v_head.expires_at;
    return;
  end if;

  -- Lock the active capability only after the attempt head; concurrent start
  -- requests serialize here. The RLS UPDATE policy admits only active rows.
  select * into v_cap
    from private.happy_dispatch_recovery_capabilities c
   where c.capability_id=v_cap.capability_id
     and c.capability_digest=v_digest
     and c.worker_principal_id=v_principal_id
     and c.consumed_at is null and c.revoked_at is null
   for update;
  if not found then
    return query select 'DENIED',p_outbox_id,null::uuid,v_head.epoch,null::uuid,null::text,v_head.expires_at;
    return;
  end if;
  if v_cap.expires_at <= clock_timestamp() then
    return query select 'EXPIRED',p_outbox_id,null::uuid,v_head.epoch,null::uuid,null::text,v_head.expires_at;
    return;
  end if;

  update private.happy_dispatch_attempts a
     set provider_started_at=clock_timestamp(),
         provider_id=p_provider_id,
         updated_at=clock_timestamp()
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id
  returning * into v_head;

  update private.happy_dispatch_recovery_capabilities c
     set consumed_at=clock_timestamp(),
         updated_at=clock_timestamp()
   where c.capability_id=v_cap.capability_id;

  return query select 'COMMITTED',p_outbox_id,v_head.attempt_id,
    v_head.epoch,v_head.claim_token,v_head.owner_id,v_head.expires_at;
end;
$recovered_start$;

revoke all on function private.happy_worker_mark_recovered_provider_start_intent(
  uuid,uuid,uuid,uuid,uuid,text,text
) from public, anon, authenticated, service_role;
grant execute on function private.happy_worker_mark_recovered_provider_start_intent(
  uuid,uuid,uuid,uuid,uuid,text,text
) to happy_worker_dispatch;

grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_mark_recovered_provider_start_intent(
  uuid,uuid,uuid,uuid,uuid,text,text
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_recovered_start_acl$
declare
  v_count integer;
begin
  select count(*) into v_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_count <> 25 then
    raise exception 'Worker RPC allowlist must contain exactly 25 functions after recovered start intent';
  end if;
  if not has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_mark_recovered_provider_start_intent(uuid,uuid,uuid,uuid,uuid,text,text)',
       'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_worker_mark_recovered_provider_start_intent(uuid,uuid,uuid,uuid,uuid,text,text)',
       'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_mark_recovered_provider_start_intent(uuid,uuid,uuid,uuid,uuid,text,text)',
       'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_mark_recovered_provider_start_intent(uuid,uuid,uuid,uuid,uuid,text,text)',
       'EXECUTE') then
    raise exception 'Recovered provider-start RPC execution boundary is invalid';
  end if;
end
$assert_recovered_start_acl$;

commit;
