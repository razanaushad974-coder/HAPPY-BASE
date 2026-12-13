-- HAPPY Model B recovery capability issuance and pre-start epoch advance.
-- DESIGN CANDIDATE ONLY. Disposable local PostgreSQL 17 only.
-- This RPC is the only path that can mint a replacement attempt epoch.
-- It never mutates the original task lease or immutable dispatch outbox.

begin;

-- The capability's existing attempt_* fields bind the expired source epoch.
-- These additional immutable fields bind the newly appended target epoch.
alter table private.happy_dispatch_recovery_capabilities
  add column recovered_attempt_id uuid not null,
  add column recovered_epoch bigint not null check (recovered_epoch >= 2),
  add column recovered_claim_token uuid not null,
  add column recovered_owner_id text not null
    check (length(btrim(recovered_owner_id)) > 0);

alter table private.happy_dispatch_recovery_capabilities
  add constraint happy_dispatch_recovery_target_epoch_fk
  foreign key (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    recovered_attempt_id, recovered_epoch, recovered_claim_token,
    recovered_owner_id, original_lease_id, original_fencing_token
  ) references private.happy_dispatch_attempt_epochs (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token
  ) on delete restrict;

-- Target epoch binding is immutable alongside the source epoch binding.
create or replace function private.happy_guard_dispatch_recovery_capability()
returns trigger
language plpgsql
set search_path = pg_catalog
as $recovery_capability_guard$
begin
  if tg_op = 'DELETE' then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_APPEND_ONLY'
      using errcode = '55000';
  end if;

  if new.capability_id is distinct from old.capability_id
     or new.capability_digest is distinct from old.capability_digest
     or new.organization_id is distinct from old.organization_id
     or new.workspace_id is distinct from old.workspace_id
     or new.user_id is distinct from old.user_id
     or new.worker_principal_id is distinct from old.worker_principal_id
     or new.mission_id is distinct from old.mission_id
     or new.task_id is distinct from old.task_id
     or new.outbox_id is distinct from old.outbox_id
     or new.execution_request_id is distinct from old.execution_request_id
     or new.attempt_id is distinct from old.attempt_id
     or new.epoch is distinct from old.epoch
     or new.claim_token is distinct from old.claim_token
     or new.owner_id is distinct from old.owner_id
     or new.original_lease_id is distinct from old.original_lease_id
     or new.original_fencing_token is distinct from old.original_fencing_token
     or new.recovered_attempt_id is distinct from old.recovered_attempt_id
     or new.recovered_epoch is distinct from old.recovered_epoch
     or new.recovered_claim_token is distinct from old.recovered_claim_token
     or new.recovered_owner_id is distinct from old.recovered_owner_id
     or new.issued_at is distinct from old.issued_at
     or new.expires_at is distinct from old.expires_at
     or new.created_at is distinct from old.created_at then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_BINDING_IMMUTABLE'
      using errcode = '55000';
  end if;

  if new.updated_at <= old.updated_at then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_UPDATED_AT_MUST_ADVANCE'
      using errcode = '55000';
  end if;

  if old.consumed_at is not null or old.revoked_at is not null
     or (new.consumed_at is null and new.revoked_at is null)
     or (new.consumed_at is not null and new.revoked_at is not null)
     or (new.consumed_at is not null and new.consumed_at < old.issued_at)
     or (new.revoked_at is not null and new.revoked_at < old.issued_at) then
    raise exception 'DISPATCH_RECOVERY_CAPABILITY_ILLEGAL_TRANSITION'
      using errcode = '55000';
  end if;
  return new;
end;
$recovery_capability_guard$;

-- The attempt head is mutable only through this fixed SECURITY DEFINER owner.
drop policy if exists happy_worker_attempt_head_update
  on private.happy_dispatch_attempts;
create policy happy_worker_attempt_head_update
  on private.happy_dispatch_attempts
  for update to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  )
  with check (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );
grant update (attempt_id, epoch, claim_token, owner_id, expires_at, provider_id, updated_at)
  on private.happy_dispatch_attempts to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_worker_recover_dispatch_attempt(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_lease_milliseconds integer default 300000
)
returns table (
  recovery_status text,
  outbox_id uuid,
  attempt_id uuid,
  epoch bigint,
  claim_token uuid,
  owner_id text,
  expires_at timestamptz,
  capability_expires_at timestamptz,
  recovery_capability text
)
language plpgsql
security definer
set search_path = pg_catalog
as $recover_dispatch$
declare
  v_actor uuid;
  v_principal_id uuid;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_mission jsonb;
  v_task jsonb;
  v_lease public.happy_mission_task_leases%rowtype;
  v_request private.execution_requests%rowtype;
  v_head private.happy_dispatch_attempts%rowtype;
  v_source private.happy_dispatch_attempt_epochs%rowtype;
  v_target private.happy_dispatch_attempts%rowtype;
  v_token text;
  v_now timestamptz;
  v_expiry timestamptz;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    'CONTROL'
  );
  if v_actor is null or p_outbox_id is null
     or p_lease_milliseconds is null
     or p_lease_milliseconds < 5000 or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_DISPATCH_RECOVERY_INPUT' using errcode = '22023';
  end if;

  select principal.worker_principal_id into v_principal_id
    from private.happy_require_worker_principal('CONTROL') principal
   where principal.worker_principal_id = p_worker_principal_id;
  if not found then
    raise exception 'WORKER_PRINCIPAL_SCOPE_MISMATCH' using errcode = '42501';
  end if;

  -- Discover immutable selectors without locking the outbox first.
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  -- Global scheduler lock order: mission -> task -> original lease -> outbox
  -- -> approved request -> mutable attempt head -> immutable source epoch
  -- -> recovery capability.
  select r.data into v_mission
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id
   for update;
  if not found or coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    raise exception 'MISSION_NOT_EXECUTABLE' using errcode = '55000';
  end if;

  select r.data into v_task
    from public.happy_tenant_records r
   where r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.user_id = v_actor
     and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id
   for update;
  if not found or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    raise exception 'TASK_NOT_RUNNING_OR_MISSION_BINDING_MISMATCH'
      using errcode = '55000';
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id
     and l.workspace_id = p_workspace_id
     and l.user_id = v_actor
     and l.mission_id = v_outbox.mission_id
     and l.task_id = v_outbox.task_id
   for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token then
    raise exception 'ORIGINAL_TASK_LEASE_BINDING_MISMATCH'
      using errcode = '55000';
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id
   for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED'
     or v_outbox.lease_id is distinct from v_lease.lease_id
     or v_outbox.fencing_token is distinct from v_lease.fencing_token then
    raise exception 'DISPATCHED_OUTBOX_REQUIRED' using errcode = '55000';
  end if;

  select * into v_request
    from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor
     and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id
     and r.task_id = v_outbox.task_id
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
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED'
      using errcode = '42501';
  end if;

  select * into v_head
    from private.happy_dispatch_attempts a
   where a.organization_id = p_organization_id
     and a.workspace_id = p_workspace_id
     and a.user_id = v_actor
     and a.outbox_id = p_outbox_id
   for update;
  if not found then
    return query select 'RECONCILIATION_REQUIRED', p_outbox_id,
      null::uuid, null::bigint, null::uuid, null::text, null::timestamptz, null::timestamptz, null::text;
    return;
  end if;
  if v_head.provider_started_at is not null or v_head.outcome_status is not null then
    return query select 'RECONCILIATION_REQUIRED', p_outbox_id,
      null::uuid, v_head.epoch, null::uuid, v_head.owner_id, v_head.expires_at, null::timestamptz, null::text;
    return;
  end if;
  if v_head.expires_at > clock_timestamp() then
    return query select 'BUSY', p_outbox_id,
      null::uuid, v_head.epoch, null::uuid, v_head.owner_id, v_head.expires_at, null::timestamptz, null::text;
    return;
  end if;

  select * into v_source
    from private.happy_dispatch_attempt_epochs e
   where e.organization_id = p_organization_id
     and e.workspace_id = p_workspace_id
     and e.user_id = v_actor
     and e.outbox_id = p_outbox_id
     and e.attempt_id = v_head.attempt_id
     and e.epoch = v_head.epoch
     and e.claim_token = v_head.claim_token
     and e.owner_id = v_head.owner_id
     and e.original_lease_id = v_outbox.lease_id
     and e.original_fencing_token = v_outbox.fencing_token;
  if not found then
    raise exception 'CURRENT_ATTEMPT_EPOCH_LEDGER_MISMATCH'
      using errcode = '55000';
  end if;

  v_now := clock_timestamp();

  -- Revoke expired outstanding capabilities under the serialized head lock.
  update private.happy_dispatch_recovery_capabilities c
     set revoked_at = v_now,
         updated_at = clock_timestamp()
   where c.organization_id = p_organization_id
     and c.workspace_id = p_workspace_id
     and c.user_id = v_actor
     and c.outbox_id = p_outbox_id
     and c.consumed_at is null
     and c.revoked_at is null
     and c.expires_at <= v_now;

  if exists (
    select 1
      from private.happy_dispatch_recovery_capabilities c
     where c.organization_id = p_organization_id
       and c.workspace_id = p_workspace_id
       and c.user_id = v_actor
       and c.outbox_id = p_outbox_id
       and c.consumed_at is null
       and c.revoked_at is null
       and c.expires_at > v_now
  ) then
    return query select 'RECOVERY_ALREADY_ISSUED', p_outbox_id,
      null::uuid, v_head.epoch, null::uuid, v_head.owner_id, v_head.expires_at, null::timestamptz, null::text;
    return;
  end if;

  -- Two UUIDs provide a 244-bit unpredictable bearer secret. Only its
  -- SHA-256 digest is persisted; the raw token is returned once.
  v_token := replace(gen_random_uuid()::text, '-', '')
          || replace(gen_random_uuid()::text, '-', '');
  v_expiry := v_now + interval '5 minutes';

  update private.happy_dispatch_attempts a
     set attempt_id = gen_random_uuid(),
         epoch = a.epoch + 1,
         claim_token = gen_random_uuid(),
         owner_id = session_user::text,
         expires_at = v_now + make_interval(secs => p_lease_milliseconds::double precision / 1000),
         provider_id = null,
         updated_at = clock_timestamp()
   where a.organization_id = p_organization_id
     and a.workspace_id = p_workspace_id
     and a.user_id = v_actor
     and a.outbox_id = p_outbox_id
  returning * into v_target;

  insert into private.happy_dispatch_recovery_capabilities (
    capability_id, capability_digest,
    organization_id, workspace_id, user_id, worker_principal_id,
    mission_id, task_id, outbox_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token,
    issued_at, expires_at,
    recovered_attempt_id, recovered_epoch, recovered_claim_token, recovered_owner_id
  ) values (
    gen_random_uuid(),
    extensions.digest(convert_to(v_token, 'UTF8'), 'sha256'),
    p_organization_id, p_workspace_id, v_actor, v_principal_id,
    v_outbox.mission_id, v_outbox.task_id, p_outbox_id, v_outbox.execution_request_id,
    v_source.attempt_id, v_source.epoch, v_source.claim_token, v_source.owner_id,
    v_outbox.lease_id, v_outbox.fencing_token,
    v_now, v_expiry,
    v_target.attempt_id, v_target.epoch, v_target.claim_token, v_target.owner_id
  );

  return query select 'RECOVERED', p_outbox_id,
    v_target.attempt_id, v_target.epoch, v_target.claim_token,
    v_target.owner_id, v_target.expires_at, v_expiry, v_token;
end;
$recover_dispatch$;

revoke all on function private.happy_worker_recover_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,integer
) from public, anon, authenticated, service_role;
grant execute on function private.happy_worker_recover_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,integer
) to happy_worker_dispatch;

grant create on schema private to happy_worker_scheduler_rpc_owner;
alter function private.happy_worker_recover_dispatch_attempt(
  uuid,uuid,uuid,uuid,uuid,integer
) owner to happy_worker_scheduler_rpc_owner;
revoke create on schema private from happy_worker_scheduler_rpc_owner;

do $assert_recovery_issue_acl$
declare
  v_count integer;
begin
  select count(*) into v_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid=p.pronamespace
   where n.nspname='private'
     and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE');
  if v_count <> 24 then
    raise exception 'Worker RPC allowlist must contain exactly 24 functions after recovery capability issuance';
  end if;
  if not has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_recover_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_worker_recover_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_recover_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
       'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_recover_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,integer)',
       'EXECUTE') then
    raise exception 'Recovery capability issuance RPC execution boundary is invalid';
  end if;
  if has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempts','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_attempts','UPDATE')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','SELECT')
     or has_table_privilege('happy_worker_dispatch',
       'private.happy_dispatch_recovery_capabilities','INSERT') then
    raise exception 'Recovery issuance must not grant worker direct table privileges';
  end if;
end
$assert_recovery_issue_acl$;

commit;
