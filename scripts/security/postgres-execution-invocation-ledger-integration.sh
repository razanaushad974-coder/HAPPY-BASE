#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL is required}"
ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
LEDGER_SQL="$ROOT_DIR/supabase/drafts/20261207_execution_invocation_ledger_candidate.sql"
OWNER_SQL="$ROOT_DIR/supabase/drafts/20261207_execution_invocation_ledger_owner_privileges_candidate.sql"
GRANTS_SQL="$ROOT_DIR/supabase/drafts/20261207_execution_invocation_ledger_grant_candidate.sql"
for sql_file in "$LEDGER_SQL" "$OWNER_SQL" "$GRANTS_SQL"; do
  [[ -f "$sql_file" ]] || { echo "Missing ledger SQL draft: $sql_file" >&2; exit 1; }
done

psql=(psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1)

MIGRATIONS="$ROOT_DIR/supabase/migrations"
ROLE_ASSERT_SQL="$ROOT_DIR/supabase/drafts/20261207_worker_function_owner_roles_candidate.sql"
REGISTRY_OWNER_ASSERT_SQL="$ROOT_DIR/supabase/drafts/20261207_worker_function_owner_privileges_candidate.sql"
MIGRATION_0003="$MIGRATIONS/20261124122934_0003_worker_registry_owner_role.sql"
MIGRATION_0006="$MIGRATIONS/20261124122940_0006_worker_scheduler_owner_role.sql"
MIGRATION_0015="$MIGRATIONS/20261124122957_0015_worker_principal_registry.sql"
MIGRATION_0016="$MIGRATIONS/20261124122959_0016_worker_registry_owner_privileges.sql"
for sql_file in "$MIGRATION_0003" "$MIGRATION_0006" "$MIGRATION_0015" "$MIGRATION_0016" "$ROLE_ASSERT_SQL" "$REGISTRY_OWNER_ASSERT_SQL" "$LEDGER_SQL" "$OWNER_SQL" "$GRANTS_SQL"; do
  [[ -f "$sql_file" ]] || { echo "Missing canonical migration/ledger SQL: $sql_file" >&2; exit 1; }
done

# This step runs after other PostgreSQL harnesses in the same disposable CI
# database. Reset only private worker state and this test's outbox fixture.
"${psql[@]}" <<'SQL'
drop schema if exists private cascade;
create schema private;
drop table if exists public.happy_execution_dispatch_outbox cascade;
create schema if not exists auth;
create table if not exists auth.users (id uuid primary key);

create table private.organizations (
  organization_id uuid primary key,
  status text not null
);
create table private.workspaces (
  organization_id uuid not null,
  workspace_id uuid not null,
  status text not null,
  primary key (organization_id, workspace_id)
);
create table private.organization_memberships (
  organization_id uuid not null,
  user_id uuid not null references auth.users(id),
  status text not null,
  role text not null,
  primary key (organization_id, user_id)
);
create table private.workspace_memberships (
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null references auth.users(id),
  status text not null,
  role text not null,
  primary key (organization_id, workspace_id, user_id),
  foreign key (organization_id, workspace_id)
    references private.workspaces(organization_id, workspace_id)
);

insert into auth.users(id)
values ('30000000-0000-4000-8000-000000000003')
on conflict do nothing;
insert into private.organizations values
 ('10000000-0000-4000-8000-000000000001','ACTIVE');
insert into private.workspaces values
 ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','ACTIVE');
insert into private.organization_memberships values
 ('10000000-0000-4000-8000-000000000001','30000000-0000-4000-8000-000000000003','ACTIVE','MEMBER');
insert into private.workspace_memberships values
 ('10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','ACTIVE','MEMBER');
SQL

"${psql[@]}" <<'SQL'
do $roles$
begin
  create role anon nologin;
exception when duplicate_object then null;
end
$roles$;
do $roles$
begin
  create role authenticated nologin;
exception when duplicate_object then null;
end
$roles$;
do $roles$
begin
  create role service_role nologin;
exception when duplicate_object then null;
end
$roles$;
do $roles$
begin
  create role happy_worker_dispatch login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
exception when duplicate_object then null;
end
$roles$;
do $roles$
begin
  create role happy_worker_verify login noinherit nosuperuser nocreatedb nocreaterole noreplication nobypassrls;
exception when duplicate_object then null;
end
$roles$;
SQL

# Apply the canonical role and worker-registry migrations from the
# 19-migration staging chain. The following two draft files are assertions
# only; they must not create roles or redefine/transfer the tenant helper.
"${psql[@]}" -f "$MIGRATION_0003"
"${psql[@]}" -f "$MIGRATION_0006"
"${psql[@]}" -f "$MIGRATION_0015"
"${psql[@]}" -f "$MIGRATION_0016"
"${psql[@]}" -f "$ROLE_ASSERT_SQL"
"${psql[@]}" -f "$REGISTRY_OWNER_ASSERT_SQL"

"${psql[@]}" <<'SQL'
insert into private.happy_worker_principal_registry (
  worker_principal_id, db_login_role, issuer, subject, audience, environment,
  capabilities, enabled, activated_at
) values
 ('60000000-0000-4000-8000-000000000006','happy_worker_dispatch',
  'https://issuer.example.test','worker/dispatch','happy-worker','test',
  array['CONTROL'],true,clock_timestamp()),
 ('70000000-0000-4000-8000-000000000007','happy_worker_verify',
  'https://issuer.example.test','worker/verify','happy-worker','test',
  array['VERIFY'],true,clock_timestamp());

insert into private.happy_worker_tenant_grants (
  worker_principal_id, organization_id, workspace_id, user_id,
  capabilities, enabled
) values
 ('60000000-0000-4000-8000-000000000006',
  '10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',array['CONTROL'],true),
 ('70000000-0000-4000-8000-000000000007',
  '10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',array['VERIFY'],true);

create table public.happy_execution_dispatch_outbox (
  outbox_id uuid not null,
  organization_id uuid not null,
  workspace_id uuid not null,
  user_id uuid not null,
  mission_id text not null,
  task_id text not null,
  execution_request_id text not null,
  idempotency_key text not null,
  payload_digest text not null,
  payload jsonb not null,
  status text not null,
  outcome jsonb not null default '{}'::jsonb,
  updated_at timestamptz not null default clock_timestamp(),
  primary key (organization_id,workspace_id,user_id,outbox_id),
  unique (organization_id,workspace_id,user_id,idempotency_key)
);
alter table public.happy_execution_dispatch_outbox enable row level security;
alter table public.happy_execution_dispatch_outbox force row level security;

-- Fixture-equivalent of the canonical migration 0018 CONTROL outbox policy.
-- The production candidate reuses migration 0018 instead of adding a duplicate.
create policy happy_worker_scheduler_outbox_control_select
  on public.happy_execution_dispatch_outbox
  for select to happy_worker_scheduler_rpc_owner
  using (private.happy_worker_tenant_scope_policy(
    organization_id,workspace_id,user_id,'CONTROL'
  ));
create policy happy_worker_scheduler_outbox_control_update
  on public.happy_execution_dispatch_outbox
  for update to happy_worker_scheduler_rpc_owner
  using (private.happy_worker_tenant_scope_policy(
    organization_id,workspace_id,user_id,'CONTROL'
  ) and status in ('PENDING','DISPATCHED'))
  with check (private.happy_worker_tenant_scope_policy(
    organization_id,workspace_id,user_id,'CONTROL'
  ) and status in ('DISPATCHED','ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED'));
grant select on public.happy_execution_dispatch_outbox to happy_worker_scheduler_rpc_owner;
grant update (status) on public.happy_execution_dispatch_outbox to happy_worker_scheduler_rpc_owner;
-- Canonical migration 0018 also grants this helper to the scheduler SECURITY
-- DEFINER owner; the ledger RPC bodies call it directly for tenant validation.
grant execute on function private.happy_require_worker_tenant_scope(uuid,uuid,uuid,uuid,text)
  to happy_worker_scheduler_rpc_owner;

insert into public.happy_execution_dispatch_outbox (
 outbox_id,organization_id,workspace_id,user_id,mission_id,task_id,
 execution_request_id,idempotency_key,payload_digest,payload,status
) values
 ('80000000-0000-4000-8000-000000000008','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','mission-1','task-1','request-1','key-1','sha256:'||repeat('a',64),'{"id":"request-1","missionId":"mission-1","taskId":"task-1"}','DISPATCHED'),
 ('80000000-0000-4000-8000-000000000009','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','mission-2','task-2','request-2','key-2','sha256:'||repeat('b',64),'{"id":"request-2","missionId":"mission-2","taskId":"task-2"}','DISPATCHED'),
 ('80000000-0000-4000-8000-000000000010','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','mission-3','task-3','request-3','key-3','sha256:'||repeat('c',64),'{"id":"request-3","missionId":"mission-3","taskId":"task-3"}','DISPATCHED'),
 ('80000000-0000-4000-8000-000000000011','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','mission-4','task-4','request-4','key-4','sha256:'||repeat('d',64),'{"id":"request-4","missionId":"mission-4","taskId":"task-4"}','DISPATCHED');
SQL

# Apply the invocation-ledger delta using the tenant helper and owner roles
# already established by canonical migrations 0015/0016.
"${psql[@]}" -f "$LEDGER_SQL"
"${psql[@]}" -f "$OWNER_SQL"
"${psql[@]}" -f "$GRANTS_SQL"

"${psql[@]}" <<'SQL'
do $privileges$
begin
  if has_table_privilege('happy_worker_dispatch','private.happy_execution_invocations','SELECT')
     or has_table_privilege('happy_worker_dispatch','private.happy_execution_invocations','INSERT')
     or has_table_privilege('happy_worker_dispatch','private.happy_execution_invocations','UPDATE')
     or has_table_privilege('happy_worker_dispatch','private.happy_execution_invocations','DELETE')
     or has_table_privilege('happy_worker_verify','private.happy_execution_invocations','SELECT')
     or has_function_privilege('happy_worker_verify',
       'private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE')
     or has_function_privilege('happy_worker_verify',
       'private.happy_worker_complete_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,uuid,jsonb)','EXECUTE')
     or has_function_privilege('happy_worker_dispatch',
       'private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)','EXECUTE')
     or has_function_privilege('authenticated',
       'private.happy_worker_claim_execution_invocation(uuid,uuid,uuid,uuid,uuid,text,text,text,text)','EXECUTE')
     or has_function_privilege('service_role',
       'private.happy_worker_lookup_execution_invocation(uuid,uuid,uuid,uuid,text,text)','EXECUTE') then
    raise exception 'LEDGER_PRIVILEGE_BOUNDARY_FAILED';
  end if;
end
$privileges$;
SQL

# A single CONTROL worker acquires the first invocation. Repeating the same
# immutable key/payload must not re-run the provider operation.
"${psql[@]}" <<'SQL'
set session authorization happy_worker_dispatch;
select claim_token as invocation_claim_token
  from private.happy_worker_claim_execution_invocation(
    '60000000-0000-4000-8000-000000000006',
    '10000000-0000-4000-8000-000000000001',
    '20000000-0000-4000-8000-000000000002',
    '30000000-0000-4000-8000-000000000003',
    '80000000-0000-4000-8000-000000000008',
    'key-1','sha256:'||repeat('a',64),'request-1','provider-1'
  ) \gset
do $in_progress$
declare v_status text;
begin
  select claim_status into v_status
    from private.happy_worker_claim_execution_invocation(
      '60000000-0000-4000-8000-000000000006',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '80000000-0000-4000-8000-000000000008',
      'key-1','sha256:'||repeat('a',64),'request-1','provider-1'
    );
  if v_status <> 'IN_PROGRESS' then
    raise exception 'duplicate invocation was not fenced: %',v_status;
  end if;
end
$in_progress$;
select set_config('happy.test.invocation_claim_token', :'invocation_claim_token', false);
do $malformed_observation$
begin
  begin
    perform private.happy_worker_complete_execution_invocation(
      '60000000-0000-4000-8000-000000000006',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '80000000-0000-4000-8000-000000000008',
      'key-1','sha256:'||repeat('a',64), current_setting('happy.test.invocation_claim_token')::uuid,
      '{"provider":"fixture","providerRequestId":"provider-1","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-1","requestId":"foreign-request","evidenceIds":[],"completedAt":null}}'::jsonb
    );
    raise exception 'misbound acknowledgement request unexpectedly accepted';
  exception when sqlstate '22023' then null;
  end;

  begin
    perform private.happy_worker_complete_execution_invocation(
      '60000000-0000-4000-8000-000000000006',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '80000000-0000-4000-8000-000000000008',
      'key-1','sha256:'||repeat('a',64), current_setting('happy.test.invocation_claim_token')::uuid,
      '{"provider":"fixture","providerRequestId":"provider-1","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-1","requestId":"request-1","evidenceIds":["evidence-1","evidence-1"],"completedAt":null}}'::jsonb
    );
    raise exception 'duplicate acknowledgement evidence IDs unexpectedly accepted';
  exception when sqlstate '22023' then null;
  end;

  begin
    perform private.happy_worker_complete_execution_invocation(
      '60000000-0000-4000-8000-000000000006',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '80000000-0000-4000-8000-000000000008',
      'key-1','sha256:'||repeat('a',64), current_setting('happy.test.invocation_claim_token')::uuid,
      '{"provider":"fixture","providerRequestId":"provider-1","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-1","requestId":"request-1","evidenceIds":[],"completedAt":"not-a-timestamp"}}'::jsonb
    );
    raise exception 'invalid acknowledgement timestamp unexpectedly accepted';
  exception when sqlstate '22023' then null;
  end;
end
$malformed_observation$;
do $fencing$
begin
  begin
    perform private.happy_worker_complete_execution_invocation(
      '60000000-0000-4000-8000-000000000006',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '30000000-0000-4000-8000-000000000003',
      '80000000-0000-4000-8000-000000000008',
      'key-1','sha256:'||repeat('a',64),
      '99999999-0000-4000-8000-000000000099',
      '{"provider":"fixture","providerRequestId":"provider-1","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-1","requestId":"request-1","evidenceIds":[],"completedAt":null}}'::jsonb
    );
    raise exception 'stale claim token unexpectedly completed invocation';
  exception when sqlstate '55000' then null;
  end;
end
$fencing$;
select private.happy_worker_complete_execution_invocation(
  '60000000-0000-4000-8000-000000000006',
  '10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',
  '80000000-0000-4000-8000-000000000008',
  'key-1','sha256:'||repeat('a',64), current_setting('happy.test.invocation_claim_token')::uuid,
  '{"provider":"fixture","providerRequestId":"provider-1","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-1","requestId":"request-1","evidenceIds":[],"completedAt":null}}'::jsonb
);
SQL

# Append-only guarantees cover row mutation and TRUNCATE, not only ordinary
# worker RPC paths. Exercise all three guards with the disposable DB owner.
"${psql[@]}" <<'SQL'
do $append_only$
declare
  v_rejected boolean;
begin
  v_rejected := false;
  begin
    update private.happy_execution_invocations
       set claim_token = '99999999-0000-4000-8000-000000000099'
     where idempotency_key = 'key-1';
  exception when sqlstate '55000' then
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'immutable invocation binding unexpectedly updated';
  end if;

  v_rejected := false;
  begin
    delete from private.happy_execution_invocations
     where idempotency_key = 'key-1';
  exception when sqlstate '55000' then
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'append-only invocation unexpectedly deleted';
  end if;

  v_rejected := false;
  begin
    execute 'truncate table private.happy_execution_invocations';
  exception when sqlstate '55000' then
    v_rejected := true;
  end;
  if not v_rejected then
    raise exception 'append-only invocation ledger unexpectedly truncated';
  end if;
end
$append_only$;
SQL

# The completed result is cached. A changed digest cannot reuse the same key.
"${psql[@]}" <<'SQL'
set session authorization happy_worker_dispatch;
do $cached$
declare v_status text;
begin
  select claim_status into v_status
    from private.happy_worker_claim_execution_invocation(
     '60000000-0000-4000-8000-000000000006','10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
     '80000000-0000-4000-8000-000000000008','key-1','sha256:'||repeat('a',64),'request-1','provider-1'
    );
  if v_status <> 'COMPLETED' then raise exception 'completed invocation was not cached: %',v_status; end if;
end
$cached$;
do $conflict$
begin
  begin
    perform * from private.happy_worker_claim_execution_invocation(
     '60000000-0000-4000-8000-000000000006','10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
     '80000000-0000-4000-8000-000000000008','key-1','sha256:'||repeat('f',64),'request-1','provider-1'
    );
    raise exception 'changed digest unexpectedly accepted';
  exception when sqlstate '55000' then null;
  end;
end
$conflict$;
SQL

# Definitive failure observations remain bound to the provider request; they
# become durable COMPLETED outcomes and must never be replayed.
"${psql[@]}" <<'SQL'
set session authorization happy_worker_dispatch;
select claim_token as failure_claim_token
  from private.happy_worker_claim_execution_invocation(
    '60000000-0000-4000-8000-000000000006',
    '10000000-0000-4000-8000-000000000001',
    '20000000-0000-4000-8000-000000000002',
    '30000000-0000-4000-8000-000000000003',
    '80000000-0000-4000-8000-000000000009',
    'key-2','sha256:'||repeat('b',64),'request-2','provider-2'
  ) \gset
select private.happy_worker_complete_execution_invocation(
  '60000000-0000-4000-8000-000000000006',
  '10000000-0000-4000-8000-000000000001',
  '20000000-0000-4000-8000-000000000002',
  '30000000-0000-4000-8000-000000000003',
  '80000000-0000-4000-8000-000000000009',
  'key-2','sha256:'||repeat('b',64), :'failure_claim_token'::uuid,
  '{"provider":"fixture","providerRequestId":"provider-2","kind":"DEFINITIVE_FAILURE","code":"PROVIDER_REJECTED","message":"provider rejected request"}'::jsonb
);
SQL

# A third invocation left IN_PROGRESS models a crash after a possible side
# effect. It remains ambiguous and is not automatically reclaimed.
"${psql[@]}" <<'SQL'
set session authorization happy_worker_dispatch;
do $crash$
declare v_status text;
begin
  perform * from private.happy_worker_claim_execution_invocation(
   '60000000-0000-4000-8000-000000000006','10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
   '80000000-0000-4000-8000-000000000010','key-3','sha256:'||repeat('c',64),'request-3','provider-3'
  );
  select claim_status into v_status from private.happy_worker_claim_execution_invocation(
   '60000000-0000-4000-8000-000000000006','10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
   '80000000-0000-4000-8000-000000000010','key-3','sha256:'||repeat('c',64),'request-3','provider-3'
  );
  if v_status <> 'IN_PROGRESS' then raise exception 'crashed invocation was reclaimed: %',v_status; end if;
end
$crash$;
SQL

# VERIFY-only role can read status but cannot claim or complete. CONTROL-only
# role cannot use the lookup RPC. Both still lack direct table access.
"${psql[@]}" <<'SQL'
set session authorization happy_worker_verify;
do $lookup$
declare v_status text;
begin
  select claim_status into v_status from private.happy_worker_lookup_execution_invocation(
   '70000000-0000-4000-8000-000000000007','10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
   'key-1','provider-1'
  );
  if v_status <> 'COMPLETED' then raise exception 'VERIFY lookup did not recover durable completion: %',v_status; end if;

  -- A worker crash after claim is an ambiguous side-effect boundary. VERIFY
  -- must be able to observe IN_PROGRESS so reconciliation can investigate it,
  -- but lookup must not reclaim or replay the CONTROL invocation.
  select claim_status into v_status from private.happy_worker_lookup_execution_invocation(
   '70000000-0000-4000-8000-000000000007','10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
   'key-3','provider-3'
  );
  if v_status <> 'IN_PROGRESS' then
    raise exception 'VERIFY lookup did not expose crashed ambiguous invocation: %',v_status;
  end if;

  -- Repeated observation must remain read-only: VERIFY has no claim or
  -- completion authority and cannot turn an ambiguous invocation terminal.
  begin
    perform * from private.happy_worker_claim_execution_invocation(
     '70000000-0000-4000-8000-000000000007','10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
     '80000000-0000-4000-8000-000000000010','key-3','sha256:'||repeat('c',64),'request-3','provider-3'
    );
    raise exception 'VERIFY unexpectedly acquired CONTROL invocation';
  exception when insufficient_privilege then null;
  end;

  begin
    perform private.happy_worker_complete_execution_invocation(
     '70000000-0000-4000-8000-000000000007','10000000-0000-4000-8000-000000000001',
     '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
     '80000000-0000-4000-8000-000000000010','key-3','sha256:'||repeat('c',64),
     '99999999-0000-4000-8000-000000000099',
     '{"provider":"fixture","providerRequestId":"provider-3","kind":"ACKNOWLEDGED","response":{"executionResultId":"result-3","requestId":"request-3","evidenceIds":[],"completedAt":null}}'::jsonb
    );
    raise exception 'VERIFY unexpectedly completed CONTROL invocation';
  exception when insufficient_privilege then null;
  end;

  select claim_status into v_status from private.happy_worker_lookup_execution_invocation(
   '70000000-0000-4000-8000-000000000007','10000000-0000-4000-8000-000000000001',
   '20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003',
   'key-3','provider-3'
  );
  if v_status <> 'IN_PROGRESS' then
    raise exception 'VERIFY lookup mutated ambiguous invocation state: %',v_status;
  end if;
end
$lookup$;
do $cross_tenant$
begin
  begin
    perform * from private.happy_worker_lookup_execution_invocation(
      '70000000-0000-4000-8000-000000000007',
      '10000000-0000-4000-8000-000000000001',
      '20000000-0000-4000-8000-000000000002',
      '40000000-0000-4000-8000-000000000004',
      'key-1','provider-1'
    );
    raise exception 'cross-tenant lookup unexpectedly succeeded';
  exception when insufficient_privilege then null;
  end;
end
$cross_tenant$;
SQL

# Concurrent claims serialize on the outbox row: exactly one ACQUIRED and one
# IN_PROGRESS result for the same immutable dispatch.
concurrent_sql="set session authorization happy_worker_dispatch; select claim_status from private.happy_worker_claim_execution_invocation('60000000-0000-4000-8000-000000000006','10000000-0000-4000-8000-000000000001','20000000-0000-4000-8000-000000000002','30000000-0000-4000-8000-000000000003','80000000-0000-4000-8000-000000000011','key-4','sha256:'||repeat('d',64),'request-4','provider-4');"
tmp_a="$(mktemp)"
tmp_b="$(mktemp)"
trap 'rm -f "$tmp_a" "$tmp_b"' EXIT
"${psql[@]}" -At -c "$concurrent_sql" >"$tmp_a" &
pid_a=$!
"${psql[@]}" -At -c "$concurrent_sql" >"$tmp_b" &
pid_b=$!
wait "$pid_a"
wait "$pid_b"
result_a="$(tail -n 1 "$tmp_a" | tr -d '[:space:]')"
result_b="$(tail -n 1 "$tmp_b" | tr -d '[:space:]')"
acquired_count=0
in_progress_count=0
for result in "$result_a" "$result_b"; do
  [[ "$result" == "ACQUIRED" ]] && acquired_count=$((acquired_count+1))
  [[ "$result" == "IN_PROGRESS" ]] && in_progress_count=$((in_progress_count+1))
done
if [[ "$acquired_count" -ne 1 || "$in_progress_count" -ne 1 ]]; then
  echo "Concurrent claim fencing failed: outputs '$result_a' and '$result_b'" >&2
  exit 1
fi

"${psql[@]}" <<'SQL'
do $owner$
declare v_owner text;
begin
  select pg_get_userbyid(c.relowner) into v_owner
    from pg_class c where c.oid='private.happy_execution_invocations'::regclass;
  if v_owner='happy_worker_scheduler_rpc_owner' then
    raise exception 'ledger table must not be owned by the SECURITY DEFINER role';
  end if;
  if not (select relforcerowsecurity from pg_class
           where oid='private.happy_execution_invocations'::regclass) then
    raise exception 'ledger table FORCE RLS is not enabled';
  end if;
end
$owner$;
select 'PostgreSQL execution invocation ledger integration: PASS (isolated PostgreSQL only)' as result;
SQL
