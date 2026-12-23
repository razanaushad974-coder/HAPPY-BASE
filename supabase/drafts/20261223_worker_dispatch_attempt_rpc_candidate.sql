-- HAPPY durable dispatch-attempt fencing RPC candidate.
-- DESIGN DRAFT ONLY: do not apply to hosted Supabase or production.
-- Depends on:
--   * public.happy_execution_dispatch_outbox
--   * public.happy_mission_task_leases
--   * private.happy_require_worker_tenant_scope(uuid,uuid,uuid,uuid,text)
--   * the dedicated session_user-mapped worker principal registry/grant tables.
-- No EXECUTE grants are issued here. A reviewed migration and real worker
-- principal/concurrency tests are required before enabling these operations.

begin;

create table if not exists private.happy_dispatch_attempts (
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  outbox_id uuid not null,
  attempt_id uuid not null,
  epoch bigint not null check (epoch > 0),
  claim_token uuid not null,
  owner_id text not null check (length(btrim(owner_id)) > 0),
  expires_at timestamptz not null,
  lease_until timestamptz not null,
  provider_id text,
  state text not null check (state in ('CLAIMED','START_COMMITTED','RECORDED','RECONCILIATION_ONLY')),
  outcome_status text check (outcome_status in ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')),
  created_at timestamptz not null default clock_timestamp(),
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, user_id, outbox_id),
  unique (organization_id, workspace_id, user_id, attempt_id),
  foreign key (organization_id, workspace_id, user_id, outbox_id)
    references public.happy_execution_dispatch_outbox
      (organization_id, workspace_id, user_id, outbox_id)
    on delete restrict,
  check ((state = 'RECORDED') = (outcome_status is not null))
);

create index if not exists happy_dispatch_attempts_expiry_idx
  on private.happy_dispatch_attempts (expires_at)
  where state = 'CLAIMED';

alter table private.happy_dispatch_attempts enable row level security;
revoke all on private.happy_dispatch_attempts from public, anon, authenticated, service_role;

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
  status text,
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
as $claim$
declare
  v_actor uuid;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
  v_attempt private.happy_dispatch_attempts%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,'CONTROL'
  );
  if p_outbox_id is null or p_owner_id is null or length(btrim(p_owner_id)) = 0
     or p_lease_milliseconds is null or p_lease_milliseconds < 5000
     or p_lease_milliseconds > 300000 then
    raise exception 'INVALID_DISPATCH_ATTEMPT_CLAIM' using errcode = '22023';
  end if;

  -- Read immutable selectors first, then follow lease -> outbox -> attempt lock order.
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;
  select * into v_lease
    from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id
     and l.task_id=v_outbox.task_id
   for update;
  if not found then
    return query select 'DENIED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id
   for update;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode = 'P0002'; end if;
  if v_outbox.status IS DISTINCT FROM 'DISPATCHED' then
    return query select 'RECONCILIATION_ONLY',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  if v_lease.lease_id IS DISTINCT FROM v_outbox.lease_id
     or v_lease.fencing_token IS DISTINCT FROM v_outbox.fencing_token
     or v_lease.owner_id IS DISTINCT FROM p_owner_id or v_lease.expires_at <= clock_timestamp() then
    return query select 'DENIED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz;
    return;
  end if;

  select * into v_attempt
    from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id
   for update;

  if found then
    if v_attempt.state in ('START_COMMITTED','RECORDED','RECONCILIATION_ONLY') then
      return query select 'RECONCILIATION_ONLY',null::uuid,null::uuid,null::bigint,
        null::uuid,null::text,null::timestamptz;
      return;
    end if;
    if v_attempt.lease_until > clock_timestamp() then
      return query select 'BUSY',null::uuid,null::uuid,null::bigint,
        null::uuid,null::text,null::timestamptz;
      return;
    end if;
    update private.happy_dispatch_attempts a
       set attempt_id=gen_random_uuid(), epoch=a.epoch+1, claim_token=gen_random_uuid(),
           owner_id=p_owner_id,
           expires_at=clock_timestamp()+make_interval(secs=>p_lease_milliseconds::double precision/1000),
           lease_until=clock_timestamp()+make_interval(secs=>p_lease_milliseconds::double precision/1000),
           provider_id=null,state='CLAIMED',outcome_status=null,updated_at=clock_timestamp()
     where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
       and a.user_id=v_actor and a.outbox_id=p_outbox_id
     returning * into v_attempt;
  else
    insert into private.happy_dispatch_attempts(
      organization_id,workspace_id,user_id,outbox_id,attempt_id,epoch,claim_token,
      owner_id,expires_at,lease_until,state
    ) values (
      p_organization_id,p_workspace_id,v_actor,p_outbox_id,gen_random_uuid(),1,gen_random_uuid(),
      p_owner_id,clock_timestamp()+make_interval(secs=>p_lease_milliseconds::double precision/1000),
      clock_timestamp()+make_interval(secs=>p_lease_milliseconds::double precision/1000),'CLAIMED'
    ) returning * into v_attempt;
  end if;

  return query select 'ACQUIRED',v_attempt.outbox_id,v_attempt.attempt_id,
    v_attempt.epoch,v_attempt.claim_token,v_attempt.owner_id,v_attempt.expires_at;
end;
$claim$;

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
  p_expires_at timestamptz,
  p_provider_id text
)
returns table (
  status text,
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
as $start$
declare
  v_actor uuid;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
begin
  v_actor:=private.happy_require_worker_tenant_scope(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,'CONTROL'
  );
  if p_provider_id is null or length(btrim(p_provider_id))=0 then
    raise exception 'INVALID_PROVIDER_ID' using errcode='22023';
  end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then
    return query select 'DENIED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id and l.task_id=v_outbox.task_id
   for update;
  if not found then
    return query select 'STALE',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id for update;
  if not found or v_outbox.status IS DISTINCT FROM 'DISPATCHED' then
    return query select 'RECONCILIATION_ONLY',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  if v_lease.lease_id IS DISTINCT FROM v_outbox.lease_id or v_lease.fencing_token IS DISTINCT FROM v_outbox.fencing_token
     or v_lease.owner_id IS DISTINCT FROM p_owner_id or v_lease.expires_at<=clock_timestamp() then
    return query select 'EXPIRED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id for update;
  if not found or v_attempt.attempt_id IS DISTINCT FROM p_attempt_id or v_attempt.epoch IS DISTINCT FROM p_epoch
     or v_attempt.claim_token IS DISTINCT FROM p_claim_token or v_attempt.owner_id IS DISTINCT FROM p_owner_id
     or v_attempt.expires_at IS DISTINCT FROM p_expires_at then
    return query select 'STALE',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  if v_attempt.lease_until<=clock_timestamp() then
    return query select 'EXPIRED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  if v_attempt.state='START_COMMITTED' or v_attempt.state='RECORDED' then
    return query select 'ALREADY_COMMITTED',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  if v_attempt.state<>'CLAIMED' then
    return query select 'RECONCILIATION_ONLY',null::uuid,null::uuid,null::bigint,
      null::uuid,null::text,null::timestamptz; return;
  end if;
  update private.happy_dispatch_attempts a
     set state='START_COMMITTED',provider_id=p_provider_id,updated_at=clock_timestamp()
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id
   returning * into v_attempt;
  return query select 'COMMITTED',v_attempt.outbox_id,v_attempt.attempt_id,
    v_attempt.epoch,v_attempt.claim_token,v_attempt.owner_id,v_attempt.expires_at;
end;
$start$;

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
  p_expires_at timestamptz,
  p_lease_milliseconds integer
)
returns text
language plpgsql
security definer
set search_path = pg_catalog
as $heartbeat$
declare
  v_actor uuid;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
begin
  v_actor:=private.happy_require_worker_tenant_scope(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,'CONTROL'
  );
  if p_lease_milliseconds is null or p_lease_milliseconds<5000 or p_lease_milliseconds>300000 then
    raise exception 'INVALID_DISPATCH_ATTEMPT_LEASE' using errcode='22023';
  end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then return 'DENIED'; end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id and l.task_id=v_outbox.task_id
   for update;
  if not found then return 'CONFLICT'; end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id for update;
  if not found then return 'DENIED'; end if;
  if v_outbox.status IS DISTINCT FROM 'DISPATCHED' then return 'TERMINAL'; end if;
  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id for update;
  if not found or v_attempt.attempt_id IS DISTINCT FROM p_attempt_id or v_attempt.epoch IS DISTINCT FROM p_epoch
     or v_attempt.claim_token IS DISTINCT FROM p_claim_token or v_attempt.owner_id IS DISTINCT FROM p_owner_id
     or v_attempt.expires_at IS DISTINCT FROM p_expires_at then return 'STALE'; end if;
  if v_attempt.lease_until<=clock_timestamp() then return 'EXPIRED'; end if;
  if v_attempt.state='RECORDED' then return 'ALREADY_RECORDED'; end if;
  if v_attempt.state not in ('CLAIMED','START_COMMITTED') then return 'RECONCILIATION_REQUIRED'; end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id and l.task_id=v_outbox.task_id
   for update;
  if not found or v_lease.lease_id IS DISTINCT FROM v_outbox.lease_id
     or v_lease.fencing_token IS DISTINCT FROM v_outbox.fencing_token or v_lease.owner_id IS DISTINCT FROM p_owner_id
     or v_lease.expires_at<=clock_timestamp() then return 'CONFLICT'; end if;
  update private.happy_dispatch_attempts a
     set lease_until=clock_timestamp()+make_interval(secs=>p_lease_milliseconds::double precision/1000),
         updated_at=clock_timestamp()
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id;
  return 'RECORDED';
end;
$heartbeat$;

create or replace function private.happy_worker_record_dispatch_attempt_outcome(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_attempt_id uuid,
  p_epoch bigint,
  p_claim_token uuid,
  p_attempt_owner_id text,
  p_attempt_expires_at timestamptz,
  p_lease_id uuid,
  p_owner_id text,
  p_fencing_token bigint,
  p_status text,
  p_outcome jsonb
)
returns public.happy_execution_dispatch_outbox
language plpgsql
security definer
set search_path = pg_catalog
as $outcome$
declare
  v_actor uuid;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_attempt private.happy_dispatch_attempts%rowtype;
  v_lease public.happy_mission_task_leases%rowtype;
begin
  v_actor:=private.happy_require_worker_tenant_scope(
    p_worker_principal_id,p_organization_id,p_workspace_id,p_user_id,'CONTROL'
  );
  if p_status is null
     or p_status not in ('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED')
     or p_outcome is null or jsonb_typeof(p_outcome) is distinct from 'object' then
    raise exception 'INVALID_DISPATCH_ATTEMPT_OUTCOME' using errcode='22023';
  end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode='P0002'; end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id and l.task_id=v_outbox.task_id
   for update;
  if not found then raise exception 'STALE_TASK_LEASE_FENCE' using errcode='55000'; end if;
  select * into v_outbox from public.happy_execution_dispatch_outbox o
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id for update;
  if not found then raise exception 'OUTBOX_NOT_FOUND' using errcode='P0002'; end if;
  select * into v_attempt from private.happy_dispatch_attempts a
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id for update;
  if not found or v_attempt.attempt_id IS DISTINCT FROM p_attempt_id or v_attempt.epoch IS DISTINCT FROM p_epoch
     or v_attempt.claim_token IS DISTINCT FROM p_claim_token or v_attempt.owner_id IS DISTINCT FROM p_attempt_owner_id
     or v_attempt.expires_at IS DISTINCT FROM p_attempt_expires_at then
    raise exception 'STALE_DISPATCH_ATTEMPT_FENCE' using errcode='55000';
  end if;
  if v_attempt.state='RECORDED' then
    -- Exact-fence retries may read back the already committed result after the
    -- renewable lease expires. This cannot start or replay provider work.
    -- A retry is idempotent only when status and persisted JSONB are identical.
    if v_attempt.outcome_status=p_status
       and v_outbox.status IS NOT DISTINCT FROM p_status
       and v_outbox.outcome=p_outcome then
      return v_outbox;
    end if;
    raise exception 'DISPATCH_ATTEMPT_OUTCOME_CONFLICT' using errcode='55000';
  end if;
  if v_attempt.lease_until<=clock_timestamp() then
    raise exception 'EXPIRED_DISPATCH_ATTEMPT_FENCE' using errcode='55000';
  end if;
  if v_attempt.state<>'START_COMMITTED' then
    raise exception 'PROVIDER_START_INTENT_NOT_COMMITTED' using errcode='55000';
  end if;
  select * into v_lease from public.happy_mission_task_leases l
   where l.organization_id=p_organization_id and l.workspace_id=p_workspace_id
     and l.user_id=v_actor and l.mission_id=v_outbox.mission_id and l.task_id=v_outbox.task_id
   for update;
  if not found or v_lease.lease_id IS DISTINCT FROM p_lease_id or v_lease.lease_id IS DISTINCT FROM v_outbox.lease_id
     or v_lease.owner_id IS DISTINCT FROM p_owner_id or v_lease.fencing_token IS DISTINCT FROM p_fencing_token
     or v_lease.fencing_token IS DISTINCT FROM v_outbox.fencing_token
     or v_lease.expires_at<=clock_timestamp() then
    raise exception 'STALE_TASK_LEASE_FENCE' using errcode='55000';
  end if;
  if v_outbox.status IS DISTINCT FROM 'DISPATCHED' then
    raise exception 'OUTBOX_NOT_DISPATCHED' using errcode='55000';
  end if;
  update public.happy_execution_dispatch_outbox o
     set status=p_status,outcome=p_outcome,updated_at=clock_timestamp()
   where o.organization_id=p_organization_id and o.workspace_id=p_workspace_id
     and o.user_id=v_actor and o.outbox_id=p_outbox_id
   returning * into v_outbox;
  update private.happy_dispatch_attempts a
     set state='RECORDED',outcome_status=p_status,updated_at=clock_timestamp()
   where a.organization_id=p_organization_id and a.workspace_id=p_workspace_id
     and a.user_id=v_actor and a.outbox_id=p_outbox_id;
  return v_outbox;
end;
$outcome$;

revoke all on function private.happy_worker_claim_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,text,integer)
  from public,anon,authenticated,service_role;
revoke all on function private.happy_worker_mark_dispatch_provider_start_intent(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,timestamptz,text)
  from public,anon,authenticated,service_role;
revoke all on function private.happy_worker_heartbeat_dispatch_attempt(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,timestamptz,integer)
  from public,anon,authenticated,service_role;
revoke all on function private.happy_worker_record_dispatch_attempt_outcome(uuid,uuid,uuid,uuid,uuid,uuid,bigint,uuid,text,timestamptz,uuid,text,bigint,text,jsonb)
  from public,anon,authenticated,service_role;

comment on table private.happy_dispatch_attempts is
  'Tenant-scoped dispatch attempt fences. A committed provider-start intent is never reclaimed for replay; it requires reconciliation.';

commit;
