-- HAPPY durable dispatch-attempt epoch and provider-start barrier.
-- DESIGN CANDIDATE ONLY. Do not apply to hosted/staging/production Supabase.
-- Depends on committed scheduler RPCs (0017), invocation ledger (0020),
-- exact worker RPC ACL baseline (0026), and dedicated LOGIN role (0031).
--
-- This is a child fence for an existing DISPATCHED outbox row, not another
-- queue. The row is never reclaimable after provider_started_at is set.
-- Lock order is mission -> task -> task lease -> outbox -> execution request
-- -> dispatch attempt. Outcome calls the existing outcome RPC first, so its
-- established lock order is preserved before the attempt row is locked.

begin;

-- Recovery SECURITY DEFINER functions execute as the fixed scheduler owner.
-- Permit that owner to call the registry-owned principal verifier; this does
-- not grant the worker LOGIN or API roles direct access to the verifier.
grant execute on function private.happy_require_worker_principal(text)
  to happy_worker_scheduler_rpc_owner;

create table if not exists private.happy_dispatch_attempts (
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  outbox_id uuid not null,
  attempt_id uuid not null,
  epoch bigint not null check (epoch >= 1),
  claim_token uuid not null,
  owner_id text not null check (length(btrim(owner_id)) > 0),
  expires_at timestamptz not null,
  provider_started_at timestamptz,
  provider_id text,
  outcome_status text check (
    outcome_status is null or outcome_status in
      ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')
  ),
  outcome jsonb,
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, user_id, outbox_id),
  unique (organization_id, workspace_id, user_id, attempt_id),
  foreign key (organization_id, workspace_id, user_id, outbox_id)
    references public.happy_execution_dispatch_outbox
      (organization_id, workspace_id, user_id, outbox_id)
    on delete restrict,
  check (
    (provider_started_at is null and provider_id is null)
    or
    (provider_started_at is not null and provider_id is not null
      and length(btrim(provider_id)) > 0)
  ),
  check (
    (outcome_status is null and outcome is null)
    or
    (provider_started_at is not null and outcome_status is not null
      and outcome is not null and jsonb_typeof(outcome) = 'object')
  )
);


-- Immutable per-epoch identity ledger. The mutable head below is only the
-- current pointer; recovery capabilities must reference this immutable row.
create table if not exists private.happy_dispatch_attempt_epochs (
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  outbox_id uuid not null,
  mission_id text not null,
  task_id text not null,
  execution_request_id text not null,
  attempt_id uuid not null,
  epoch bigint not null check (epoch >= 1),
  claim_token uuid not null,
  owner_id text not null check (length(btrim(owner_id)) > 0),
  original_lease_id uuid not null,
  original_fencing_token bigint not null check (original_fencing_token >= 1),
  created_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, user_id, outbox_id, epoch),
  unique (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token
  ),
  foreign key (organization_id, workspace_id, user_id, outbox_id)
    references public.happy_execution_dispatch_outbox
      (organization_id, workspace_id, user_id, outbox_id)
    on delete restrict
);

alter table private.happy_dispatch_attempt_epochs enable row level security;
revoke all on private.happy_dispatch_attempt_epochs
  from public, anon, authenticated, service_role, happy_worker_dispatch;

drop policy if exists happy_worker_attempt_epochs_select
  on private.happy_dispatch_attempt_epochs;
create policy happy_worker_attempt_epochs_select
  on private.happy_dispatch_attempt_epochs
  for select to happy_worker_scheduler_rpc_owner
  using (
    private.happy_worker_tenant_scope_policy(
      organization_id, workspace_id, user_id, 'CONTROL'
    )
  );
grant select on private.happy_dispatch_attempt_epochs
  to happy_worker_scheduler_rpc_owner;

create or replace function private.happy_guard_dispatch_attempt_epoch()
returns trigger
language plpgsql
set search_path = pg_catalog
as $attempt_epoch_guard$
begin
  raise exception 'DISPATCH_ATTEMPT_EPOCH_LEDGER_APPEND_ONLY'
    using errcode = '55000';
end;
$attempt_epoch_guard$;

revoke all on function private.happy_guard_dispatch_attempt_epoch()
  from public, anon, authenticated, service_role, happy_worker_dispatch;

drop trigger if exists happy_dispatch_attempt_epoch_immutable
  on private.happy_dispatch_attempt_epochs;
create trigger happy_dispatch_attempt_epoch_immutable
before update or delete on private.happy_dispatch_attempt_epochs
for each row execute function private.happy_guard_dispatch_attempt_epoch();

create or replace function private.happy_record_dispatch_attempt_epoch()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog
as $record_attempt_epoch$
declare
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
begin
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = new.organization_id
     and o.workspace_id = new.workspace_id
     and o.user_id = new.user_id
     and o.outbox_id = new.outbox_id;
  if not found
     or v_outbox.status is distinct from 'DISPATCHED'
     or v_outbox.lease_id is null
     or v_outbox.fencing_token is null then
    raise exception 'DISPATCH_ATTEMPT_EPOCH_OUTBOX_BINDING_REQUIRED'
      using errcode = '55000';
  end if;

  insert into private.happy_dispatch_attempt_epochs (
    organization_id, workspace_id, user_id, outbox_id,
    mission_id, task_id, execution_request_id,
    attempt_id, epoch, claim_token, owner_id,
    original_lease_id, original_fencing_token
  ) values (
    new.organization_id, new.workspace_id, new.user_id, new.outbox_id,
    v_outbox.mission_id, v_outbox.task_id, v_outbox.execution_request_id,
    new.attempt_id, new.epoch, new.claim_token, new.owner_id,
    v_outbox.lease_id, v_outbox.fencing_token
  ) on conflict (organization_id, workspace_id, user_id, outbox_id, epoch)
    do nothing;

  if not exists (
    select 1 from private.happy_dispatch_attempt_epochs e
     where e.organization_id = new.organization_id
       and e.workspace_id = new.workspace_id
       and e.user_id = new.user_id
       and e.outbox_id = new.outbox_id
       and e.attempt_id = new.attempt_id
       and e.epoch = new.epoch
       and e.claim_token = new.claim_token
       and e.owner_id = new.owner_id
       and e.original_lease_id = v_outbox.lease_id
       and e.original_fencing_token = v_outbox.fencing_token
  ) then
    raise exception 'DISPATCH_ATTEMPT_EPOCH_IMMUTABLE_IDENTITY_CONFLICT'
      using errcode = '55000';
  end if;
  return new;
end;
$record_attempt_epoch$;

revoke all on function private.happy_record_dispatch_attempt_epoch()
  from public, anon, authenticated, service_role, happy_worker_dispatch;

drop trigger if exists happy_dispatch_attempt_epoch_insert
  on private.happy_dispatch_attempts;
create trigger happy_dispatch_attempt_epoch_insert
after insert on private.happy_dispatch_attempts
for each row execute function private.happy_record_dispatch_attempt_epoch();

drop trigger if exists happy_dispatch_attempt_epoch_takeover
  on private.happy_dispatch_attempts;
create trigger happy_dispatch_attempt_epoch_takeover
after update of attempt_id, epoch, claim_token, owner_id
  on private.happy_dispatch_attempts
for each row
when (
  new.attempt_id is distinct from old.attempt_id
  or new.epoch is distinct from old.epoch
  or new.claim_token is distinct from old.claim_token
  or new.owner_id is distinct from old.owner_id
)
execute function private.happy_record_dispatch_attempt_epoch();

-- Idempotent backfill for an isolated candidate replay where the head table
-- may already contain rows from an earlier candidate revision.
insert into private.happy_dispatch_attempt_epochs (
  organization_id, workspace_id, user_id, outbox_id,
  mission_id, task_id, execution_request_id,
  attempt_id, epoch, claim_token, owner_id,
  original_lease_id, original_fencing_token
)
select a.organization_id, a.workspace_id, a.user_id, a.outbox_id,
       o.mission_id, o.task_id, o.execution_request_id,
       a.attempt_id, a.epoch, a.claim_token, a.owner_id,
       o.lease_id, o.fencing_token
  from private.happy_dispatch_attempts a
  join public.happy_execution_dispatch_outbox o
    on o.organization_id = a.organization_id
   and o.workspace_id = a.workspace_id
   and o.user_id = a.user_id
   and o.outbox_id = a.outbox_id
 where o.status = 'DISPATCHED'
on conflict (organization_id, workspace_id, user_id, outbox_id, epoch)
do nothing;

create index if not exists happy_dispatch_attempts_expiry_idx
  on private.happy_dispatch_attempts (expires_at)
  where provider_started_at is null and outcome_status is null;

alter table private.happy_dispatch_attempts enable row level security;
revoke all on private.happy_dispatch_attempts
  from public, anon, authenticated, service_role, happy_worker_dispatch;

create or replace function private.happy_guard_dispatch_attempt()
returns trigger
language plpgsql
set search_path = pg_catalog
as $attempt_guard$
begin
  if tg_op = 'DELETE' then
    raise exception 'DISPATCH_ATTEMPT_APPEND_ONLY' using errcode = '55000';
  end if;
  if new.organization_id is distinct from old.organization_id
     or new.workspace_id is distinct from old.workspace_id
     or new.user_id is distinct from old.user_id
     or new.outbox_id is distinct from old.outbox_id
     or new.created_at is distinct from old.created_at then
    raise exception 'DISPATCH_ATTEMPT_IMMUTABLE_BINDING' using errcode = '55000';
  end if;
  if new.updated_at <= old.updated_at then
    raise exception 'DISPATCH_ATTEMPT_UPDATED_AT_MUST_ADVANCE' using errcode = '55000';
  end if;

  if old.outcome_status is not null then
    raise exception 'DISPATCH_ATTEMPT_TERMINAL' using errcode = '55000';
  end if;

  if old.provider_started_at is not null then
    if new.attempt_id is distinct from old.attempt_id
       or new.epoch is distinct from old.epoch
       or new.claim_token is distinct from old.claim_token
       or new.owner_id is distinct from old.owner_id
       or new.provider_started_at is distinct from old.provider_started_at
       or new.provider_id is distinct from old.provider_id then
      raise exception 'DISPATCH_ATTEMPT_STARTED_FENCE_IMMUTABLE' using errcode = '55000';
    end if;
  else
    if new.provider_started_at is not null then
      if new.attempt_id is distinct from old.attempt_id
         or new.epoch is distinct from old.epoch
         or new.claim_token is distinct from old.claim_token
         or new.owner_id is distinct from old.owner_id then
        raise exception 'DISPATCH_ATTEMPT_START_FENCE_MISMATCH' using errcode = '55000';
      end if;
    elsif new.epoch = old.epoch + 1 then
      if old.expires_at > clock_timestamp()
         or new.attempt_id = old.attempt_id
         or new.claim_token = old.claim_token
         or new.owner_id is null or length(btrim(new.owner_id)) = 0
         or new.provider_id is not null then
        raise exception 'DISPATCH_ATTEMPT_TAKEOVER_NOT_AUTHORIZED' using errcode = '55000';
      end if;
    elsif new.epoch is distinct from old.epoch
       or new.attempt_id is distinct from old.attempt_id
       or new.claim_token is distinct from old.claim_token
       or new.owner_id is distinct from old.owner_id then
      raise exception 'DISPATCH_ATTEMPT_FENCE_MUTATION' using errcode = '55000';
    end if;
  end if;

  if new.outcome_status is not null then
    if old.provider_started_at is null
       or old.outcome_status is not null
       or new.outcome is null
       or jsonb_typeof(new.outcome) is distinct from 'object' then
      raise exception 'DISPATCH_ATTEMPT_OUTCOME_NOT_AUTHORIZED' using errcode = '55000';
    end if;
  elsif new.outcome is not null then
    raise exception 'DISPATCH_ATTEMPT_OUTCOME_STATUS_REQUIRED' using errcode = '55000';
  end if;
  return new;
end;
$attempt_guard$;

revoke all on function private.happy_guard_dispatch_attempt() from public, anon, authenticated, service_role, happy_worker_dispatch;
drop trigger if exists happy_dispatch_attempt_guard on private.happy_dispatch_attempts;
create trigger happy_dispatch_attempt_guard
before update or delete on private.happy_dispatch_attempts
for each row execute function private.happy_guard_dispatch_attempt();

-- Claim an existing DISPATCHED outbox. Only an expired pre-start attempt can
-- receive a new epoch; a started attempt is reconciliation-only forever.
create or replace function private.happy_worker_claim_dispatch_attempt(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_owner_id text,
  p_lease_milliseconds integer
)
returns table (
  claim_status text,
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
as $claim_attempt$
declare
  v_actor uuid;
  v_mission jsonb;
  v_task jsonb;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
  v_request private.execution_requests%rowtype;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_expiry timestamptz;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_outbox_id is null
     or p_owner_id is null or length(btrim(p_owner_id)) = 0
     or p_lease_milliseconds is null
     or p_lease_milliseconds < 5000 or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_DISPATCH_ATTEMPT_CLAIM' using errcode = '22023';
  end if;

  -- Read immutable selectors, then take the scheduler's established lock order.
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data into v_mission from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id
   for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;
  if coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    raise exception 'MISSION_NOT_EXECUTABLE' using errcode = '55000';
  end if;

  select r.data into v_task from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id
   for update;
  if not found then raise exception 'TASK_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    raise exception 'TASK_NOT_RUNNING_OR_MISSION_BINDING_MISMATCH' using errcode = '55000';
  end if;

  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id
     and l.workspace_id = p_workspace_id and l.user_id = v_actor
     and l.mission_id = v_outbox.mission_id and l.task_id = v_outbox.task_id
   for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token
     or v_lease.owner_id is distinct from p_owner_id
     or v_lease.expires_at <= clock_timestamp() then
    raise exception 'STALE_OR_EXPIRED_DISPATCH_LEASE' using errcode = '55000';
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id and o.user_id = v_actor
     and o.outbox_id = p_outbox_id
   for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED'
     or v_outbox.lease_id <> v_lease.lease_id
     or v_outbox.fencing_token <> v_lease.fencing_token then
    raise exception 'DISPATCHED_OUTBOX_REQUIRED' using errcode = '55000';
  end if;

  select r.* into v_request
    from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id
     and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id and r.task_id = v_outbox.task_id
   for share;
  if not found or v_request.status is distinct from 'READY'
     or v_request.approval_status is distinct from 'APPROVED'
     or v_request.requires_approval is distinct from true
     or v_request.required_approval_role is distinct from 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id, v_request.executor_user_id)
     or v_request.decided_at is null or v_request.risk is distinct from 'HIGH'
     or v_request.idempotency_key is distinct from v_outbox.idempotency_key then
    raise exception 'PERSISTED_APPROVED_EXECUTION_REQUEST_REQUIRED' using errcode = '42501';
  end if;

  v_expiry := least(
    v_lease.expires_at,
    clock_timestamp() + make_interval(secs => p_lease_milliseconds::double precision / 1000)
  );

  select * into v_attempt
    from private.happy_dispatch_attempts a
   where a.organization_id = p_organization_id
     and a.workspace_id = p_workspace_id and a.user_id = v_actor
     and a.outbox_id = p_outbox_id
   for update;

  if not found then
    insert into private.happy_dispatch_attempts (
      organization_id, workspace_id, user_id, outbox_id,
      attempt_id, epoch, claim_token, owner_id, expires_at
    ) values (
      p_organization_id, p_workspace_id, v_actor, p_outbox_id,
      gen_random_uuid(), 1, gen_random_uuid(), p_owner_id, v_expiry
    ) returning * into v_attempt;
  elsif v_attempt.provider_started_at is not null or v_attempt.outcome_status is not null then
    return query select 'RECONCILIATION_ONLY', p_outbox_id, null::uuid, v_attempt.epoch,
      null::uuid, v_attempt.owner_id, v_attempt.expires_at;
    return;
  elsif v_attempt.expires_at > clock_timestamp() then
    return query select 'BUSY', p_outbox_id, null::uuid, v_attempt.epoch,
      null::uuid, v_attempt.owner_id, v_attempt.expires_at;
    return;
  else
    update private.happy_dispatch_attempts a
       set attempt_id = gen_random_uuid(),
           epoch = a.epoch + 1,
           claim_token = gen_random_uuid(),
           owner_id = p_owner_id,
           expires_at = v_expiry,
           provider_id = null,
           updated_at = clock_timestamp()
     where organization_id = p_organization_id and workspace_id = p_workspace_id
       and user_id = v_actor and outbox_id = p_outbox_id
    returning * into v_attempt;
  end if;

  return query select 'ACQUIRED', p_outbox_id, v_attempt.attempt_id,
    v_attempt.epoch, v_attempt.claim_token, v_attempt.owner_id, v_attempt.expires_at;
end;
$claim_attempt$;

-- Commit the irreversible provider-start intent for the exact current fence.
create or replace function private.happy_worker_mark_dispatch_provider_start_intent(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_attempt_id uuid,
  p_epoch bigint,
  p_claim_token uuid,
  p_owner_id text,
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
as $start_intent$
declare
  v_actor uuid;
  v_mission jsonb;
  v_task jsonb;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
  v_request private.execution_requests%rowtype;
  v_attempt private.happy_dispatch_attempts%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_outbox_id is null or p_attempt_id is null
     or p_epoch is null or p_epoch < 1 or p_claim_token is null
     or p_owner_id is null or length(btrim(p_owner_id)) = 0
     or p_provider_id is null or length(btrim(p_provider_id)) = 0 then
    raise exception 'INVALID_PROVIDER_START_INTENT' using errcode = '22023';
  end if;

  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id and o.workspace_id = p_workspace_id
     and o.user_id = v_actor and o.outbox_id = p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;

  select r.data into v_mission from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id for update;
  if not found then raise exception 'MISSION_NOT_FOUND' using errcode = 'P0002'; end if;
  if coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    raise exception 'MISSION_NOT_EXECUTABLE' using errcode = '55000';
  end if;
  select r.data into v_task from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id for update;
  if not found then raise exception 'TASK_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    raise exception 'TASK_NOT_RUNNING_OR_MISSION_BINDING_MISMATCH' using errcode = '55000';
  end if;

  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id and l.workspace_id = p_workspace_id
     and l.user_id = v_actor and l.mission_id = v_outbox.mission_id
     and l.task_id = v_outbox.task_id for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token
     or v_lease.owner_id is distinct from p_owner_id or v_lease.expires_at <= clock_timestamp() then
    return query select 'EXPIRED', p_outbox_id, null::uuid, p_epoch, null::uuid, p_owner_id, null::timestamptz;
    return;
  end if;

  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id and o.workspace_id = p_workspace_id
     and o.user_id = v_actor and o.outbox_id = p_outbox_id for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED' then
    return query select 'DENIED', p_outbox_id, null::uuid, p_epoch, null::uuid, p_owner_id, null::timestamptz;
    return;
  end if;

  select r.* into v_request from private.execution_requests r
   where r.request_id = v_outbox.execution_request_id
     and r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.requester_user_id = v_actor and r.executor_user_id = v_actor
     and r.mission_id = v_outbox.mission_id and r.task_id = v_outbox.task_id
   for share;
  if not found or v_request.status is distinct from 'READY' or v_request.approval_status is distinct from 'APPROVED'
     or v_request.requires_approval is distinct from true
     or v_request.required_approval_role is distinct from 'FOUNDER'
     or v_request.decided_by is null
     or v_request.decided_by in (v_request.requester_user_id, v_request.executor_user_id)
     or v_request.decided_at is null or v_request.risk is distinct from 'HIGH'
     or v_request.idempotency_key is distinct from v_outbox.idempotency_key then
    return query select 'DENIED', p_outbox_id, null::uuid, p_epoch, null::uuid, p_owner_id, null::timestamptz;
    return;
  end if;

  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id = p_organization_id and a.workspace_id = p_workspace_id
     and a.user_id = v_actor and a.outbox_id = p_outbox_id for update;
  if not found or v_attempt.attempt_id <> p_attempt_id
     or v_attempt.epoch <> p_epoch or v_attempt.claim_token <> p_claim_token
     or v_attempt.owner_id <> p_owner_id then
    return query select 'STALE', p_outbox_id, null::uuid, p_epoch, null::uuid, p_owner_id, null::timestamptz;
    return;
  end if;
  if v_attempt.provider_started_at is not null then
    return query select 'ALREADY_COMMITTED', p_outbox_id, v_attempt.attempt_id,
      v_attempt.epoch, v_attempt.claim_token, v_attempt.owner_id, v_attempt.expires_at;
    return;
  end if;
  if v_attempt.expires_at <= clock_timestamp() then
    return query select 'EXPIRED', p_outbox_id, null::uuid, v_attempt.epoch, null::uuid, v_attempt.owner_id, v_attempt.expires_at;
    return;
  end if;

  update private.happy_dispatch_attempts
     set provider_started_at = clock_timestamp(),
         provider_id = p_provider_id,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id and workspace_id = p_workspace_id
     and user_id = v_actor and outbox_id = p_outbox_id
  returning * into v_attempt;

  return query select 'COMMITTED', p_outbox_id, v_attempt.attempt_id,
    v_attempt.epoch, v_attempt.claim_token, v_attempt.owner_id, v_attempt.expires_at;
end;
$start_intent$;

-- Heartbeat a started attempt only while both the task lease and attempt fence
-- remain current. This never transfers ownership after provider start.
create or replace function private.happy_worker_heartbeat_dispatch_attempt(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_attempt_id uuid,
  p_epoch bigint,
  p_claim_token uuid,
  p_owner_id text,
  p_lease_milliseconds integer
)
returns table (heartbeat_status text)
language plpgsql
security definer
set search_path = pg_catalog
as $heartbeat_attempt$
declare
  v_actor uuid;
  v_mission jsonb;
  v_task jsonb;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_expiry timestamptz;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_outbox_id is null or p_attempt_id is null
     or p_epoch is null or p_epoch < 1 or p_claim_token is null
     or p_owner_id is null or length(btrim(p_owner_id)) = 0
     or p_lease_milliseconds is null or p_lease_milliseconds < 5000
     or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_DISPATCH_ATTEMPT_HEARTBEAT' using errcode = '22023';
  end if;

  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id and o.workspace_id = p_workspace_id
     and o.user_id = v_actor and o.outbox_id = p_outbox_id;
  if not found then return query select 'DENIED'; return; end if;
  select r.data into v_mission from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'MISSION'
     and r.record_id = v_outbox.mission_id for update;
  if not found or coalesce(v_mission->>'status','') not in ('RUNNING','VERIFYING') then
    return query select 'DENIED'; return;
  end if;
  select r.data into v_task from public.happy_tenant_records r
   where r.organization_id = p_organization_id and r.workspace_id = p_workspace_id
     and r.user_id = v_actor and r.entity_type = 'TASK'
     and r.record_id = v_outbox.task_id for update;
  if not found or v_task->>'missionId' is distinct from v_outbox.mission_id
     or v_task->>'status' is distinct from 'RUNNING' then
    return query select 'DENIED'; return;
  end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id = p_organization_id and l.workspace_id = p_workspace_id
     and l.user_id = v_actor and l.mission_id = v_outbox.mission_id
     and l.task_id = v_outbox.task_id for update;
  if not found or v_lease.lease_id is distinct from v_outbox.lease_id
     or v_lease.fencing_token is distinct from v_outbox.fencing_token
     or v_lease.owner_id is distinct from p_owner_id or v_lease.expires_at <= clock_timestamp() then
    return query select 'EXPIRED'; return;
  end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id and o.workspace_id = p_workspace_id
     and o.user_id = v_actor and o.outbox_id = p_outbox_id for update;
  if not found or v_outbox.status is distinct from 'DISPATCHED' then
    return query select 'DENIED'; return;
  end if;
  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id = p_organization_id and a.workspace_id = p_workspace_id
     and a.user_id = v_actor and a.outbox_id = p_outbox_id for update;
  if not found or v_attempt.attempt_id <> p_attempt_id or v_attempt.epoch <> p_epoch
     or v_attempt.claim_token <> p_claim_token or v_attempt.owner_id <> p_owner_id
     or v_attempt.provider_started_at is null then
    return query select 'STALE'; return;
  end if;
  if v_attempt.outcome_status is not null then
    return query select 'ALREADY_RECORDED'; return;
  end if;
  if v_attempt.expires_at <= clock_timestamp() then
    return query select 'EXPIRED'; return;
  end if;
  v_expiry := least(
    v_lease.expires_at,
    clock_timestamp() + make_interval(secs => p_lease_milliseconds::double precision / 1000)
  );
  update private.happy_dispatch_attempts
     set expires_at = v_expiry, updated_at = clock_timestamp()
   where organization_id = p_organization_id and workspace_id = p_workspace_id
     and user_id = v_actor and outbox_id = p_outbox_id;
  return query select 'RECORDED';
end;
$heartbeat_attempt$;

-- Existing outcome RPC is deliberately invoked before the attempt-row lock.
-- PostgreSQL rolls both changes back if the attempt fence is stale.
create or replace function private.happy_worker_record_dispatch_attempt_outcome(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_lease_id uuid,
  p_owner_id text,
  p_fencing_token bigint,
  p_attempt_id uuid,
  p_epoch bigint,
  p_claim_token uuid,
  p_status text,
  p_outcome jsonb
)
returns public.happy_execution_dispatch_outbox
language plpgsql
security definer
set search_path = pg_catalog
as $record_attempt_outcome$
declare
  v_actor uuid;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_status is null
     or p_status not in ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')
     or p_outcome is null or jsonb_typeof(p_outcome) is distinct from 'object' then
    raise exception 'INVALID_DISPATCH_ATTEMPT_OUTCOME' using errcode = '22023';
  end if;

  perform private.happy_worker_record_dispatch_outcome(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id,
    p_outbox_id, p_lease_id, p_owner_id, p_fencing_token, p_status, p_outcome
  );

  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id = p_organization_id and a.workspace_id = p_workspace_id
     and a.user_id = v_actor and a.outbox_id = p_outbox_id for update;
  if not found or v_attempt.attempt_id <> p_attempt_id
     or v_attempt.epoch <> p_epoch or v_attempt.claim_token <> p_claim_token
     or v_attempt.owner_id <> p_owner_id or v_attempt.provider_started_at is null
     or v_attempt.expires_at <= clock_timestamp()
     or v_attempt.outcome_status is not null then
    raise exception 'STALE_OR_EXPIRED_DISPATCH_ATTEMPT_OUTCOME' using errcode = '55000';
  end if;

  update private.happy_dispatch_attempts
     set outcome_status = p_status, outcome = p_outcome,
         updated_at = clock_timestamp()
   where organization_id = p_organization_id and workspace_id = p_workspace_id
     and user_id = v_actor and outbox_id = p_outbox_id;

  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id and o.workspace_id = p_workspace_id
     and o.user_id = v_actor and o.outbox_id = p_outbox_id;
  return v_outbox;
end;
$record_attempt_outcome$;

-- The worker receives only these four SECURITY DEFINER RPCs; never table CRUD.
revoke all on function private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_mark_dispatch_provider_start_intent(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,text)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_heartbeat_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,integer)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_record_dispatch_attempt_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,uuid,bigint,uuid,text,jsonb)
  from public, anon, authenticated, service_role;

grant execute on function private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)
  to happy_worker_dispatch;
grant execute on function private.happy_worker_mark_dispatch_provider_start_intent(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,text)
  to happy_worker_dispatch;
grant execute on function private.happy_worker_heartbeat_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,integer)
  to happy_worker_dispatch;
grant execute on function private.happy_worker_record_dispatch_attempt_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,uuid,bigint,uuid,text,jsonb)
  to happy_worker_dispatch;

do $assert_attempt_acl$
declare
  v_allowed regprocedure[] := array[
    'private.happy_worker_list_authorized_tenant_scopes()'::regprocedure,
    'private.happy_worker_claim_mission_task(uuid,uuid,uuid,uuid,text,text,text,integer)'::regprocedure,
    'private.happy_worker_enqueue_mission_dispatch(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,text,text,text,text,text,jsonb)'::regprocedure,
    'private.happy_worker_heartbeat_mission_task_lease(uuid,uuid,uuid,uuid,text,text,uuid,text,bigint,integer)'::regprocedure,
    'private.happy_worker_claim_dispatch_outbox(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint)'::regprocedure,
    'private.happy_worker_claim_next_dispatch_outbox(uuid,uuid,uuid,uuid,text)'::regprocedure,
    'private.happy_worker_record_dispatch_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,text,jsonb)'::regprocedure,
    'private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)'::regprocedure,
    'private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)'::regprocedure,
    'private.happy_worker_append_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,uuid,text,text,text,timestamptz,jsonb)'::regprocedure,
    'private.happy_worker_list_dispatch_reconciliation_evidence(uuid,uuid,uuid,uuid,uuid,text,text,text)'::regprocedure,
    'private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)'::regprocedure,
    'private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)'::regprocedure,
    'private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)'::regprocedure,
    'private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)'::regprocedure,
    'private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)'::regprocedure,
    'private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)'::regprocedure,
    'private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)'::regprocedure,
    'private.happy_worker_mark_dispatch_provider_start_intent(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,text)'::regprocedure,
    'private.happy_worker_heartbeat_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,integer)'::regprocedure,
    'private.happy_worker_record_dispatch_attempt_outcome(uuid,uuid,uuid,uuid,uuid,uuid,text,bigint,uuid,bigint,uuid,text,jsonb)'::regprocedure
  ];
  v_execute_count integer;
begin
  select count(*) into v_execute_count
    from pg_catalog.pg_proc p
    join pg_catalog.pg_namespace n on n.oid = p.pronamespace
   where n.nspname = 'private'
     and has_function_privilege('happy_worker_dispatch', p.oid, 'EXECUTE');
  if v_execute_count <> cardinality(v_allowed)
     or exists (
       select 1 from unnest(v_allowed) allowed(proc)
        where not has_function_privilege('happy_worker_dispatch', allowed.proc::oid, 'EXECUTE')
     ) then
    raise exception 'Worker dispatch RPC allowlist mismatch: actual=%, expected=%, unexpected=%, missing=%',
      v_execute_count, cardinality(v_allowed),
      (select string_agg(p.proname || '(' || pg_get_function_identity_arguments(p.oid) || ')', ',')
         from pg_catalog.pg_proc p
         join pg_catalog.pg_namespace n on n.oid=p.pronamespace
        where n.nspname='private'
          and has_function_privilege('happy_worker_dispatch',p.oid,'EXECUTE')
          and not (p.oid = any(v_allowed))),
      (select string_agg(allowed.proc::text, ',')
         from unnest(v_allowed) allowed(proc)
        where not has_function_privilege('happy_worker_dispatch',allowed.proc::oid,'EXECUTE'));
  end if;
  if has_table_privilege('happy_worker_dispatch', 'private.happy_dispatch_attempts', 'SELECT')
     or has_table_privilege('happy_worker_dispatch', 'private.happy_dispatch_attempts', 'INSERT')
     or has_table_privilege('happy_worker_dispatch', 'private.happy_dispatch_attempts', 'UPDATE')
     or has_table_privilege('happy_worker_dispatch', 'private.happy_dispatch_attempts', 'DELETE') then
    raise exception 'Worker must not have direct dispatch attempt table privileges';
  end if;
  if not has_function_privilege('happy_worker_scheduler_rpc_owner',
       'private.happy_require_worker_principal(text)', 'EXECUTE') then
    raise exception 'Scheduler RPC owner cannot invoke the trusted worker principal verifier';
  end if;
  if has_function_privilege('happy_worker_dispatch',
       'private.happy_require_worker_principal(text)', 'EXECUTE')
     or has_function_privilege('anon',
       'private.happy_require_worker_principal(text)', 'EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_require_worker_principal(text)', 'EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_require_worker_principal(text)', 'EXECUTE') then
    raise exception 'Trusted worker principal verifier effective ACL mismatch: worker_dispatch=%, anon=%, authenticated=%, service_role=%, scheduler_owner=%, memberships=%',
      has_function_privilege('happy_worker_dispatch',
        'private.happy_require_worker_principal(text)', 'EXECUTE'),
      has_function_privilege('anon',
        'private.happy_require_worker_principal(text)', 'EXECUTE'),
      has_function_privilege('authenticated',
        'private.happy_require_worker_principal(text)', 'EXECUTE'),
      has_function_privilege('service_role',
        'private.happy_require_worker_principal(text)', 'EXECUTE'),
      has_function_privilege('happy_worker_scheduler_rpc_owner',
        'private.happy_require_worker_principal(text)', 'EXECUTE'),
      (select string_agg(member.rolname || '->' || parent.rolname, ',')
         from pg_catalog.pg_auth_members m
         join pg_catalog.pg_roles parent on parent.oid=m.roleid
         join pg_catalog.pg_roles member on member.oid=m.member
        where member.rolname in ('happy_worker_dispatch','anon','authenticated','service_role')
          and parent.rolname in ('happy_worker_scheduler_rpc_owner','happy_worker_registry_owner'));
  end if;
  if has_function_privilege('anon', 'private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)', 'EXECUTE')
     or has_function_privilege('authenticated', 'private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)', 'EXECUTE')
     or has_function_privilege('service_role', 'private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)', 'EXECUTE') then
    raise exception 'Dispatch attempt RPCs must remain worker-only';
  end if;
end
$assert_attempt_acl$;

commit;
