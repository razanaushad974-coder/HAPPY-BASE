-- HAPPY Model B recovered attempt heartbeat.
-- DESIGN CANDIDATE ONLY. Disposable local PostgreSQL 17 only.
-- Heartbeats extend only the recovered dispatch-attempt fence, never the
-- original mission task lease or immutable outbox binding.

begin;

create or replace function private.happy_worker_heartbeat_recovered_dispatch_attempt(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_recovery_capability text,
  p_lease_milliseconds integer default 300000
)
returns table (
  heartbeat_status text,
  outbox_id uuid,
  attempt_id uuid,
  epoch bigint,
  expires_at timestamptz
)
language plpgsql
security definer
set search_path = pg_catalog
as $recovered_heartbeat$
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
  v_expiry timestamptz;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,'CONTROL'
  );
  if v_actor is null or p_outbox_id is null
     or p_recovery_capability is null or length(p_recovery_capability) <> 64
     or p_recovery_capability !~ '^[0-9a-f]{64}$'
     or p_lease_milliseconds is null
     or p_lease_milliseconds < 5000 or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_RECOVERED_DISPATCH_HEARTBEAT' using errcode='22023';
  end if;

  select principal.worker_principal_id into v_principal_id
    from private.happy_require_worker_principal('CONTROL') principal
   where principal.worker_principal_id=p_worker_principal_id;
  if not found then
    raise exception 'WORKER_PRINCIPAL_SCOPE_MISMATCH' using errcode='42501';
  end if;
  v_digest := extensions.digest(convert_to(p_recovery_capability,'UTF8'),'sha256');

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  -- Same global lock order as recovery issuance and provider-start intent.
  select r.data into v_mission
    from public.happy_tenant_records r
   where r.organization_id=p_organization_id and r.workspace_id=p_workspace_id
     and r.user_id=v_actor and r.entity_type='MISSION'
     and r.record_id=v_outbox.mission_id for update;
  if not found or coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  select r.data into v_task
    from public.happy_tenant_records r
   where r.organization_id=p_organization_id and r.workspace_id=p_workspace_id
     and r.user_id=v_actor and r.entity_type='TASK'
     and r.record_id=v_outbox.task_id for update;
  if not found or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id
     and l.task_id=v_outbox.task_id for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED'
     or v_outbox.lease_id is distinct from v_lease.lease_id
     or v_outbox.fencing_token is distinct from v_lease.fencing_token then
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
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
    return query select 'DENIED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  select * into v_head
    from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id for update;
  if not found then
    return query select 'RECONCILIATION_REQUIRED',p_outbox_id,null::uuid,null::bigint,null::timestamptz;
    return;
  end if;

  select * into v_cap
    from private.happy_dispatch_recovery_capabilities c
   where c.capability_digest=v_digest
     and c.organization_id=p_organization_id and c.workspace_id=p_workspace_id
     and c.user_id=v_actor and c.outbox_id=p_outbox_id
     and c.worker_principal_id=v_principal_id;
  if not found
     or v_cap.original_lease_id is distinct from v_outbox.lease_id
     or v_cap.original_fencing_token is distinct from v_outbox.fencing_token
     or v_cap.recovered_attempt_id is distinct from v_head.attempt_id
     or v_cap.recovered_epoch is distinct from v_head.epoch
     or v_cap.recovered_claim_token is distinct from v_head.claim_token
     or v_cap.recovered_owner_id is distinct from v_head.owner_id
     or v_head.owner_id is distinct from session_user::text then
    return query select 'STALE',p_outbox_id,null::uuid,v_head.epoch,null::timestamptz;
    return;
  end if;

  if v_cap.revoked_at is not null or v_head.outcome_status is not null then
    return query select 'TERMINAL',p_outbox_id,null::uuid,v_head.epoch,v_head.expires_at;
    return;
  end if;

  v_now := clock_timestamp();
  if v_cap.consumed_at is null then
    -- Before provider start, a heartbeat cannot revive an expired capability
    -- or attempt and cannot extend beyond the capability's fixed five-minute TTL.
    if v_head.provider_started_at is not null then
      return query select 'RECONCILIATION_REQUIRED',p_outbox_id,null::uuid,v_head.epoch,v_head.expires_at;
      return;
    end if;
    if v_cap.expires_at <= v_now or v_head.expires_at <= v_now then
      return query select 'EXPIRED',p_outbox_id,null::uuid,v_head.epoch,v_head.expires_at;
      return;
    end if;
    v_expiry := least(
      v_cap.expires_at,
      v_now + make_interval(secs=>p_lease_milliseconds::double precision/1000)
    );
  else
    -- After the one-way provider-start barrier, the consumed capability remains
    -- bound to this principal/epoch for outcome delivery; it never authorizes replay.
    if v_head.provider_started_at is null then
      return query select 'RECONCILIATION_REQUIRED',p_outbox_id,null::uuid,v_head.epoch,v_head.expires_at;
      return;
    end if;
    v_expiry := v_now + make_interval(secs=>p_lease_milliseconds::double precision/1000);
  end if;

  update private.happy_dispatch_attempts a
     set expires_at=v_expiry,
         updated_at=clock_timestamp()
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id
  returning * into v_head;

  return query select 'RECORDED',p_outbox_id,v_head.attempt_id,
    v_head.epoch,v_head.expires_at;
end;
$recovered_heartbeat$;

revoke all on function private.happy_worker_heartbeat_recovered_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,text,integer
) from public,anon,authenticated,service_role;
grant execute on function private.happy_worker_heartbeat_recovered_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,text,integer
) to happy_worker_dispatch;

grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_heartbeat_recovered_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,text,integer
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_recovered_heartbeat_acl$
declare
  v_count integer;
begin
  select count(*) into v_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_count <> 26 then
    raise exception 'Worker RPC allowlist must contain exactly 26 functions after recovered heartbeat';
  end if;
  if not has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_heartbeat_recovered_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)',
       'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_worker_heartbeat_recovered_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)',
       'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_heartbeat_recovered_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)',
       'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_heartbeat_recovered_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)',
       'EXECUTE') then
    raise exception 'Recovered heartbeat RPC execution boundary is invalid';
  end if;
end
$assert_recovered_heartbeat_acl$;

commit;
