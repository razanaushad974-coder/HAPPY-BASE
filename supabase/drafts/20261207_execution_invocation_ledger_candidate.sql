-- DESIGN-ONLY PostgreSQL execution invocation ledger.
-- Depends on the reviewed worker principal registry and worker scheduler RPC
-- candidates. DO NOT APPLY to hosted/shared/production Supabase.
--
-- The invocation is a child of the existing immutable dispatch outbox row.
-- It is not a second queue. An IN_PROGRESS invocation is never reclaimed:
-- a worker crash after a possible side effect requires reconciliation.
--
-- This candidate deliberately contains no GRANT EXECUTE. A separate reviewed
-- least-privilege owner/grant plan and disposable PostgreSQL adversarial tests
-- are required before any deployment.

begin;

create table if not exists private.happy_execution_invocations (
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  outbox_id uuid not null,
  idempotency_key text not null check (length(btrim(idempotency_key)) > 0),
  execution_request_id text not null check (length(btrim(execution_request_id)) > 0),
  payload_digest text not null check (payload_digest ~ '^sha256:[a-f0-9]{64}$'),
  provider_request_id text not null check (length(btrim(provider_request_id)) > 0),
  status text not null check (status in ('IN_PROGRESS','COMPLETED')),
  claim_token uuid not null,
  observation jsonb,
  created_at timestamptz not null default clock_timestamp(),
  completed_at timestamptz,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id, workspace_id, user_id, idempotency_key),
  unique (organization_id, workspace_id, user_id, outbox_id),
  foreign key (organization_id, workspace_id, user_id, outbox_id)
    references public.happy_execution_dispatch_outbox
      (organization_id, workspace_id, user_id, outbox_id)
    on delete restrict,
  check (
    (status = 'IN_PROGRESS' and observation is null and completed_at is null)
    or
    (status = 'COMPLETED' and observation is not null
      and jsonb_typeof(observation) = 'object' and completed_at is not null)
  )
);

create index if not exists happy_execution_invocations_outbox_idx
  on private.happy_execution_invocations
    (organization_id, workspace_id, user_id, outbox_id);

alter table private.happy_execution_invocations enable row level security;
revoke all on private.happy_execution_invocations
  from public, anon, authenticated, service_role;

create or replace function private.happy_guard_execution_invocation()
returns trigger
language plpgsql
set search_path = pg_catalog
as $invocation_guard$
begin
  if tg_op = 'DELETE' then
    raise exception 'EXECUTION_INVOCATION_APPEND_ONLY' using errcode = '55000';
  end if;
  if new.organization_id is distinct from old.organization_id
     or new.workspace_id is distinct from old.workspace_id
     or new.user_id is distinct from old.user_id
     or new.outbox_id is distinct from old.outbox_id
     or new.idempotency_key is distinct from old.idempotency_key
     or new.execution_request_id is distinct from old.execution_request_id
     or new.payload_digest is distinct from old.payload_digest
     or new.provider_request_id is distinct from old.provider_request_id
     or new.claim_token is distinct from old.claim_token
     or new.created_at is distinct from old.created_at then
    raise exception 'EXECUTION_INVOCATION_IMMUTABLE_BINDING' using errcode = '55000';
  end if;
  if old.status <> 'IN_PROGRESS' or new.status <> 'COMPLETED'
     or old.observation is not null or new.observation is null
     or jsonb_typeof(new.observation) is distinct from 'object'
     or old.completed_at is not null or new.completed_at is null
     or new.updated_at <= old.updated_at then
    raise exception 'EXECUTION_INVOCATION_ILLEGAL_TRANSITION' using errcode = '55000';
  end if;
  return new;
end;
$invocation_guard$;

drop trigger if exists happy_execution_invocation_guard
  on private.happy_execution_invocations;
create trigger happy_execution_invocation_guard
before update or delete on private.happy_execution_invocations
for each row execute function private.happy_guard_execution_invocation();

-- Row-level UPDATE/DELETE guards do not intercept TRUNCATE. Protect the
-- append-only ledger against accidental or privileged bulk truncation too.
create or replace function private.happy_reject_execution_invocation_truncate()
returns trigger
language plpgsql
set search_path = pg_catalog
as $invocation_truncate_guard$
begin
  raise exception 'EXECUTION_INVOCATION_APPEND_ONLY' using errcode = '55000';
end;
$invocation_truncate_guard$;

drop trigger if exists happy_execution_invocation_no_truncate
  on private.happy_execution_invocations;
create trigger happy_execution_invocation_no_truncate
before truncate on private.happy_execution_invocations
for each statement execute function private.happy_reject_execution_invocation_truncate();

-- Atomic claim bound to one already-DISPATCHED outbox row. Scope and principal
-- are re-derived from session_user by the existing helper; caller fields are
-- selectors only.
create or replace function private.happy_worker_claim_execution_invocation(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_idempotency_key text,
  p_payload_digest text,
  p_execution_request_id text,
  p_provider_request_id text
)
returns table (
  claim_status text,
  claim_token uuid,
  provider_request_id text,
  observation jsonb
)
language plpgsql
security definer
set search_path = pg_catalog
as $claim_invocation$
declare
  v_actor uuid;
  v_outbox public.happy_execution_dispatch_outbox%rowtype;
  v_existing private.happy_execution_invocations%rowtype;
  v_match_count integer;
  v_token uuid := gen_random_uuid();
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_outbox_id is null
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) = 0
     or p_payload_digest is null or p_payload_digest !~ '^sha256:[a-f0-9]{64}$'
     or p_execution_request_id is null or length(btrim(p_execution_request_id)) = 0
     or p_provider_request_id is null or length(btrim(p_provider_request_id)) = 0 then
    raise exception 'INVALID_EXECUTION_INVOCATION_CLAIM' using errcode = '22023';
  end if;

  select * into v_outbox
    from public.happy_execution_dispatch_outbox o
   where o.organization_id = p_organization_id
     and o.workspace_id = p_workspace_id
     and o.user_id = v_actor
     and o.outbox_id = p_outbox_id
   for update;

  if not found or v_outbox.status <> 'DISPATCHED'
     or v_outbox.idempotency_key <> p_idempotency_key
     or v_outbox.payload_digest <> p_payload_digest
     or v_outbox.execution_request_id <> p_execution_request_id
     or v_outbox.payload->>'id' is distinct from p_execution_request_id
     or v_outbox.payload->>'missionId' is distinct from v_outbox.mission_id
     or v_outbox.payload->>'taskId' is distinct from v_outbox.task_id then
    raise exception 'EXECUTION_INVOCATION_OUTBOX_BINDING_MISMATCH' using errcode = '55000';
  end if;

  insert into private.happy_execution_invocations (
    organization_id, workspace_id, user_id, outbox_id,
    idempotency_key, execution_request_id, payload_digest,
    provider_request_id, status, claim_token
  ) values (
    p_organization_id, p_workspace_id, v_actor, p_outbox_id,
    p_idempotency_key, p_execution_request_id, p_payload_digest,
    p_provider_request_id, 'IN_PROGRESS', v_token
  )
  on conflict do nothing;

  select count(*)::integer into v_match_count
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and (i.idempotency_key = p_idempotency_key or i.outbox_id = p_outbox_id);

  if v_match_count > 1 then
    return query select 'CONFLICT'::text, null::uuid, p_provider_request_id, null::jsonb;
    return;
  end if;

  select * into v_existing
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and (i.idempotency_key = p_idempotency_key or i.outbox_id = p_outbox_id)
   for update;

  if not found
     or v_existing.outbox_id <> p_outbox_id
     or v_existing.idempotency_key <> p_idempotency_key
     or v_existing.execution_request_id <> p_execution_request_id
     or v_existing.payload_digest <> p_payload_digest
     or v_existing.provider_request_id <> p_provider_request_id then
    return query select 'CONFLICT'::text, null::uuid, p_provider_request_id, null::jsonb;
  elsif v_existing.status = 'COMPLETED' then
    return query select 'COMPLETED'::text, null::uuid,
      v_existing.provider_request_id, v_existing.observation;
  elsif v_existing.claim_token = v_token then
    return query select 'ACQUIRED'::text, v_existing.claim_token,
      v_existing.provider_request_id, null::jsonb;
  else
    return query select 'IN_PROGRESS'::text, null::uuid,
      v_existing.provider_request_id, null::jsonb;
  end if;
end;
$claim_invocation$;

create or replace function private.happy_worker_complete_execution_invocation(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_outbox_id uuid,
  p_idempotency_key text,
  p_payload_digest text,
  p_claim_token uuid,
  p_observation jsonb
)
returns boolean
language plpgsql
security definer
set search_path = pg_catalog
as $complete_invocation$
declare
  v_actor uuid;
  v_execution_request_id text;
  v_evidence_count bigint;
  v_distinct_evidence_count bigint;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'CONTROL'
  );
  if v_actor is null or p_outbox_id is null or p_claim_token is null
     or p_idempotency_key is null or length(btrim(p_idempotency_key)) = 0
     or p_payload_digest is null or p_payload_digest !~ '^sha256:[a-f0-9]{64}$'
     or p_observation is null or jsonb_typeof(p_observation) is distinct from 'object'
     or length(btrim(coalesce(p_observation->>'provider',''))) = 0
     or coalesce(p_observation->>'kind','') not in ('ACKNOWLEDGED','DEFINITIVE_FAILURE')
     or length(btrim(coalesce(p_observation->>'providerRequestId',''))) = 0 then
    raise exception 'INVALID_EXECUTION_INVOCATION_COMPLETION' using errcode = '22023';
  end if;

  -- Validate the complete terminal observation against the immutable request
  -- binding before the one-way IN_PROGRESS -> COMPLETED transition.
  select i.execution_request_id into v_execution_request_id
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.outbox_id = p_outbox_id
     and i.idempotency_key = p_idempotency_key
     and i.payload_digest = p_payload_digest
     and i.claim_token = p_claim_token
     and i.provider_request_id = p_observation->>'providerRequestId'
     and i.status = 'IN_PROGRESS'
   for update;

  if not found then
    raise exception 'EXECUTION_INVOCATION_FENCING_CONFLICT' using errcode = '55000';
  end if;

  if p_observation->>'kind' = 'ACKNOWLEDGED' then
    if jsonb_typeof(p_observation->'response') is distinct from 'object'
       or length(btrim(coalesce(p_observation->'response'->>'executionResultId',''))) = 0
       or p_observation->'response'->>'requestId' is distinct from v_execution_request_id
       or jsonb_typeof(p_observation->'response'->'evidenceIds') is distinct from 'array'
       or not (p_observation->'response' ? 'completedAt')
       or not (
         jsonb_typeof(p_observation->'response'->'completedAt') = 'null'
         or (
           jsonb_typeof(p_observation->'response'->'completedAt') = 'string'
           and pg_input_is_valid(p_observation->'response'->>'completedAt', 'timestamptz')
         )
       ) then
      raise exception 'INVALID_EXECUTION_INVOCATION_ACKNOWLEDGEMENT' using errcode = '22023';
    end if;

    select count(*), count(distinct evidence_id)
      into v_evidence_count, v_distinct_evidence_count
      from (
        select evidence.value #>> '{}' as evidence_id
          from jsonb_array_elements(p_observation->'response'->'evidenceIds') evidence(value)
      ) evidence_rows
     where evidence_id is not null;

    if v_evidence_count <> jsonb_array_length(p_observation->'response'->'evidenceIds')
       or v_evidence_count <> v_distinct_evidence_count
       or exists (
         select 1
           from jsonb_array_elements(p_observation->'response'->'evidenceIds') evidence(value)
          where jsonb_typeof(evidence.value) is distinct from 'string'
             or length(btrim(evidence.value #>> '{}')) = 0
       ) then
      raise exception 'INVALID_EXECUTION_INVOCATION_EVIDENCE_IDS' using errcode = '22023';
    end if;
  elsif length(btrim(coalesce(p_observation->>'code',''))) = 0
        or jsonb_typeof(p_observation->'message') is distinct from 'string' then
    raise exception 'INVALID_EXECUTION_INVOCATION_FAILURE' using errcode = '22023';
  end if;

  update private.happy_execution_invocations i
     set status = 'COMPLETED',
         observation = p_observation,
         completed_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.outbox_id = p_outbox_id
     and i.idempotency_key = p_idempotency_key
     and i.payload_digest = p_payload_digest
     and i.claim_token = p_claim_token
     and i.provider_request_id = p_observation->>'providerRequestId'
     and i.status = 'IN_PROGRESS';

  if not found then
    raise exception 'EXECUTION_INVOCATION_FENCING_CONFLICT' using errcode = '55000';
  end if;
  return true;
end;
$complete_invocation$;

create or replace function private.happy_worker_lookup_execution_invocation(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_idempotency_key text,
  p_provider_request_id text
)
returns table (
  claim_status text,
  provider_request_id text,
  observation jsonb
)
language plpgsql
security definer
set search_path = pg_catalog
as $lookup_invocation$
declare
  v_actor uuid;
  v_existing private.happy_execution_invocations%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'VERIFY'
  );
  if v_actor is null or p_idempotency_key is null
     or length(btrim(p_idempotency_key)) = 0
     or p_provider_request_id is null or length(btrim(p_provider_request_id)) = 0 then
    raise exception 'INVALID_EXECUTION_INVOCATION_LOOKUP' using errcode = '22023';
  end if;

  select * into v_existing
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.idempotency_key = p_idempotency_key
   for share;

  if not found then
    return query select 'NOT_FOUND'::text, p_provider_request_id, null::jsonb;
  elsif v_existing.provider_request_id <> p_provider_request_id then
    return query select 'CONFLICT'::text, v_existing.provider_request_id, null::jsonb;
  elsif v_existing.status = 'COMPLETED' then
    return query select 'COMPLETED'::text, v_existing.provider_request_id, v_existing.observation;
  else
    return query select 'IN_PROGRESS'::text, v_existing.provider_request_id, null::jsonb;
  end if;
end;
$lookup_invocation$;

revoke all on function private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)
  from public, anon, authenticated, service_role;

commit;

     or p_observation is null or jsonb_typeof(p_observation) is distinct from 'object'
     or length(btrim(coalesce(p_observation->>'provider',''))) = 0
     or coalesce(p_observation->>'kind','') not in ('ACKNOWLEDGED','DEFINITIVE_FAILURE')
     or length(btrim(coalesce(p_observation->>'providerRequestId',''))) = 0 then
    raise exception 'INVALID_EXECUTION_INVOCATION_COMPLETION' using errcode = '22023';
  end if;

  -- Validate the complete terminal observation against the immutable request
  -- binding before the one-way IN_PROGRESS -> COMPLETED transition.
  select i.execution_request_id into v_execution_request_id
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.outbox_id = p_outbox_id
     and i.idempotency_key = p_idempotency_key
     and i.payload_digest = p_payload_digest
     and i.claim_token = p_claim_token
     and i.provider_request_id = p_observation->>'providerRequestId'
     and i.status = 'IN_PROGRESS'
   for update;

  if not found then
    raise exception 'EXECUTION_INVOCATION_FENCING_CONFLICT' using errcode = '55000';
  end if;

  if p_observation->>'kind' = 'ACKNOWLEDGED' then
    if jsonb_typeof(p_observation->'response') is distinct from 'object'
       or length(btrim(coalesce(p_observation->'response'->>'executionResultId',''))) = 0
       or p_observation->'response'->>'requestId' is distinct from v_execution_request_id
       or jsonb_typeof(p_observation->'response'->'evidenceIds') is distinct from 'array'
       or not (p_observation->'response' ? 'completedAt')
       or not (
         jsonb_typeof(p_observation->'response'->'completedAt') = 'null'
         or (
           jsonb_typeof(p_observation->'response'->'completedAt') = 'string'
           and pg_input_is_valid(p_observation->'response'->>'completedAt', 'timestamptz')
         )
       ) then
      raise exception 'INVALID_EXECUTION_INVOCATION_ACKNOWLEDGEMENT' using errcode = '22023';
    end if;

    select count(*), count(distinct evidence_id)
      into v_evidence_count, v_distinct_evidence_count
      from (
        select evidence.value #>> '{}' as evidence_id
          from jsonb_array_elements(p_observation->'response'->'evidenceIds') evidence(value)
      ) evidence_rows
     where evidence_id is not null;

    if v_evidence_count <> jsonb_array_length(p_observation->'response'->'evidenceIds')
       or v_evidence_count <> v_distinct_evidence_count
       or exists (
         select 1
           from jsonb_array_elements(p_observation->'response'->'evidenceIds') evidence(value)
          where jsonb_typeof(evidence.value) is distinct from 'string'
             or length(btrim(evidence.value #>> '{}')) = 0
       ) then
      raise exception 'INVALID_EXECUTION_INVOCATION_EVIDENCE_IDS' using errcode = '22023';
    end if;
  elsif length(btrim(coalesce(p_observation->>'code',''))) = 0
        or jsonb_typeof(p_observation->'message') is distinct from 'string' then
    raise exception 'INVALID_EXECUTION_INVOCATION_FAILURE' using errcode = '22023';
  end if;

  update private.happy_execution_invocations i
     set status = 'COMPLETED',
         observation = p_observation,
         completed_at = clock_timestamp(),
         updated_at = clock_timestamp()
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.outbox_id = p_outbox_id
     and i.idempotency_key = p_idempotency_key
     and i.payload_digest = p_payload_digest
     and i.claim_token = p_claim_token
     and i.provider_request_id = p_observation->>'providerRequestId'
     and i.status = 'IN_PROGRESS';

  if not found then
    raise exception 'EXECUTION_INVOCATION_FENCING_CONFLICT' using errcode = '55000';
  end if;
  return true;
end;
$complete_invocation$;

create or replace function private.happy_worker_lookup_execution_invocation(
  p_worker_principal_id uuid,
  p_organization_id uuid,
  p_workspace_id uuid,
  p_user_id uuid,
  p_idempotency_key text,
  p_provider_request_id text
)
returns table (
  claim_status text,
  provider_request_id text,
  observation jsonb
)
language plpgsql
security definer
set search_path = pg_catalog
as $lookup_invocation$
declare
  v_actor uuid;
  v_existing private.happy_execution_invocations%rowtype;
begin
  v_actor := private.happy_require_worker_tenant_scope(
    p_worker_principal_id, p_organization_id, p_workspace_id, p_user_id, 'VERIFY'
  );
  if v_actor is null or p_idempotency_key is null
     or length(btrim(p_idempotency_key)) = 0
     or p_provider_request_id is null or length(btrim(p_provider_request_id)) = 0 then
    raise exception 'INVALID_EXECUTION_INVOCATION_LOOKUP' using errcode = '22023';
  end if;

  select * into v_existing
    from private.happy_execution_invocations i
   where i.organization_id = p_organization_id
     and i.workspace_id = p_workspace_id
     and i.user_id = v_actor
     and i.idempotency_key = p_idempotency_key
   for share;

  if not found then
    return query select 'NOT_FOUND'::text, p_provider_request_id, null::jsonb;
  elsif v_existing.provider_request_id <> p_provider_request_id then
    return query select 'CONFLICT'::text, v_existing.provider_request_id, null::jsonb;
  elsif v_existing.status = 'COMPLETED' then
    return query select 'COMPLETED'::text, v_existing.provider_request_id, v_existing.observation;
  else
    return query select 'IN_PROGRESS'::text, v_existing.provider_request_id, null::jsonb;
  end if;
end;
$lookup_invocation$;

revoke all on function private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)
  from public, anon, authenticated, service_role;
revoke all on function private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)
  from public, anon, authenticated, service_role;

commit;
