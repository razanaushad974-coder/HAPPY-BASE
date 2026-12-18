#!/usr/bin/env bash
set -euo pipefail
# Canonical prerequisite fixture: exact 0001-0013 dependency subset on isolated PG17.
# This does not apply legacy FILE grant drafts or assert that migration 0033 exists.
# auth.uid() is claim-emulated; JWT signature verification needs Supabase Auth/PostgREST.

: "\${DATABASE_URL:?DATABASE_URL must point to a dedicated disposable PostgreSQL 17 database}"
version="$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "SHOW server_version_num;")"
if [[ "$version" -lt 170000 || "$version" -ge 180000 ]]; then echo "FAIL: PostgreSQL 17 required; got $version" >&2; exit 1; fi

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $roles$
BEGIN
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
 IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END
$roles$;
CREATE SCHEMA auth;
CREATE SCHEMA extensions;
CREATE TABLE auth.users (id uuid PRIMARY KEY);
CREATE FUNCTION auth.uid() RETURNS uuid LANGUAGE sql STABLE
AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
CREATE EXTENSION pgcrypto WITH SCHEMA extensions;
SQL

for migration in \
 supabase/migrations/20261124122931_0001_canonical_tenant_identity.sql \
 supabase/migrations/20261124122933_0002_tenant_scope_owner_role.sql \
 supabase/migrations/20261124122936_0004_execution_request_create_owner_role.sql \
 supabase/migrations/20261124122938_0005_execution_request_decision_owner_role.sql \
 supabase/migrations/20261124122942_0007_tenant_scope_authenticated_user_accessor.sql \
 supabase/migrations/20261124122944_0008_async_tenant_persistence.sql \
 supabase/migrations/20261124122946_0009_tenant_scope_owner_privileges.sql \
 supabase/migrations/20261124122948_0010_execution_request_base.sql \
 supabase/migrations/20261124122950_0011_authenticated_execution_envelope.sql \
 supabase/migrations/20261124122952_0012_execution_request_create_owner_privileges.sql \
 supabase/migrations/20261124122954_0013_execution_request_decision_owner_privileges.sql
do
 psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f "$migration"
done

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql

ORG='00000000-0000-4000-8000-000000000001'
WS='00000000-0000-4000-8000-000000000011'
REQUESTER='00000000-0000-4000-8000-000000000101'
FOUNDER='00000000-0000-4000-8000-000000000102'
OUTSIDER='00000000-0000-4000-8000-000000000103'
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<SQL
INSERT INTO auth.users(id) VALUES ('$REQUESTER'),('$FOUNDER'),('$OUTSIDER');
INSERT INTO private.organizations(organization_id,status) VALUES ('$ORG','ACTIVE');
INSERT INTO private.workspaces(workspace_id,organization_id,status) VALUES ('$WS','$ORG','ACTIVE');
INSERT INTO private.organization_memberships(organization_id,user_id,status,role) VALUES
 ('$ORG','$REQUESTER','ACTIVE','MEMBER'),('$ORG','$FOUNDER','ACTIVE','FOUNDER'),('$ORG','$OUTSIDER','ACTIVE','MEMBER');
INSERT INTO private.workspace_memberships(organization_id,workspace_id,user_id,status,role) VALUES
 ('$ORG','$WS','$REQUESTER','ACTIVE','MEMBER'),('$ORG','$WS','$FOUNDER','ACTIVE','OWNER'),('$ORG','$WS','$OUTSIDER','ACTIVE','MEMBER');
SQL

expect() { local e="$1" a="$2" label="$3"; if [[ "$a" != "$e" ]]; then echo "FAIL: $label expected=$e actual=$a" >&2; exit 1; fi; }

seed_task() {
 local user="$1" mission="$2" task="$3"
 psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 <<SQL
INSERT INTO public.happy_tenant_records(organization_id,workspace_id,user_id,entity_type,record_id,version,data)
VALUES
 ('$ORG','$WS','$user','MISSION','$mission',1,jsonb_build_object('id','$mission','status','READY','taskIds',jsonb_build_array('$task'))),
 ('$ORG','$WS','$user','TASK','$task',1,jsonb_build_object('id','$task','missionId','$mission','status','READY'))
ON CONFLICT (organization_id,workspace_id,user_id,entity_type,record_id) DO NOTHING;
SQL
}
create_request() {
 local user="$1" request="$2" idem="$3" mission="$4" task="$5"
 local input
 if [[ "$#" -ge 6 ]]; then input="$6"; else input='{"path":"reports/summary.txt"}'; fi
 seed_task "$user" "$mission" "$task"
 psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$user';
 SELECT status||':'||approval_status||':'||request_id
 FROM public.create_authenticated_execution_request(
 '$request','$task','$mission','$ORG','$WS','FILE','CREATE','$input'::jsonb,NULL,'$idem');
 COMMIT;" | grep -E '^(WAITING_APPROVAL|READY|CANCELLED):' | tail -n 1
}
resolve_request() {
 local user="$1" request="$2"
 psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$user';
 SELECT status||':'||approval_status||':'||required_approval_role
 FROM public.resolve_authenticated_execution_request('$request'); COMMIT;" |
 grep -E '^(WAITING_APPROVAL|READY|CANCELLED):' | tail -n 1 || true
}
decide_request() {
 local user="$1" request="$2" decision="$3"
 psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$user';
 SELECT public.decide_authenticated_execution_request('$request','$decision','Reviewed by founder');
 COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

expect 'WAITING_APPROVAL:PENDING:canonical-req-1' "$(create_request "$REQUESTER" canonical-req-1 canonical-idem-1 canonical-mission-1 canonical-task-1)" 'authenticated create'
expect 'WAITING_APPROVAL:PENDING:FOUNDER' "$(resolve_request "$REQUESTER" canonical-req-1)" 'executor resolves own request'
expect '' "$(resolve_request "$OUTSIDER" canonical-req-1)" 'outsider cannot resolve'
expect f "$(decide_request "$REQUESTER" canonical-req-1 APPROVED)" 'self-approval denied'
expect f "$(decide_request "$OUTSIDER" canonical-req-1 APPROVED)" 'non-founder denied'
expect t "$(decide_request "$FOUNDER" canonical-req-1 APPROVED)" 'distinct founder approval'
expect 'READY:APPROVED:FOUNDER' "$(resolve_request "$REQUESTER" canonical-req-1)" 'approval moves request to READY'
event="$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT actor_user_id::text||':'||decision FROM private.execution_request_approval_events WHERE request_id='canonical-req-1';")"
expect "$FOUNDER:APPROVED" "$event" 'append-only approval event'
expect f "$(decide_request "$FOUNDER" canonical-req-1 APPROVED)" 'decision replay denied'

expect 'READY:APPROVED:canonical-req-1' "$(create_request "$REQUESTER" canonical-new-id canonical-idem-1 canonical-mission-1 canonical-task-1)" 'idempotent retry returns original request'
if create_request "$REQUESTER" canonical-conflict canonical-idem-1 canonical-mission-1 canonical-task-1 '{"path":"changed.txt"}' >/dev/null 2>&1; then echo "FAIL: changed intent reused idempotency key" >&2; exit 1; fi

seed_task "$REQUESTER" canonical-mission-2 canonical-task-2
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 UPDATE public.happy_tenant_records SET data=jsonb_set(data,'{missionId}','\"wrong-mission\"'::jsonb)
 WHERE user_id='$REQUESTER' AND entity_type='TASK' AND record_id='canonical-task-2';"
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT * FROM public.create_authenticated_execution_request(
 'canonical-mismatch','canonical-task-2','canonical-mission-2','$ORG','$WS',
 'FILE','CREATE','{\"path\":\"x\"}'::jsonb,NULL,'canonical-idem-mismatch'); COMMIT;" >/dev/null 2>&1; then
 echo "FAIL: task/mission mismatch accepted" >&2; exit 1
fi

# Canonical FILE grant lifecycle: request intent is read from the persisted
# approved envelope; distinct founder decision; executor lookup and atomic consume.
seed_task "$REQUESTER" canonical-file-mission canonical-file-task
file_request="$(psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT status||':'||approval_status
 FROM public.create_authenticated_execution_request(
  'canonical-file-request','canonical-file-task','canonical-file-mission','$ORG','$WS',
  'FILE','CREATE',
  '{\"operation\":\"CREATE\",\"path\":\"docs/notes.txt\",\"content\":\"hello world\"}'::jsonb,
  '{\"token\":\"docs/notes.txt\",\"entityType\":\"FILE\",\"entityId\":\"file-entity-1\",\"confidence\":\"HIGH\",\"source\":\"ACTIVE_CONTEXT\"}'::jsonb,
  'canonical-file-idem');
 COMMIT;")"
expect 'WAITING_APPROVAL:PENDING' "$file_request" 'FILE request starts pending'
expect t "$(decide_request "$FOUNDER" canonical-file-request APPROVED)" 'founder approves FILE request'
grant_row="$(psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT grant_id::text||':'||status||':'||operation_digest
 FROM public.create_authenticated_file_mutation_approval_grant('canonical-file-request',900);
 COMMIT;")"
IFS=':' read -r file_grant_id file_grant_status file_operation_digest <<< "$grant_row"
expect PENDING "$file_grant_status" 'FILE grant starts pending'
if [[ ! "$file_operation_digest" =~ ^[0-9a-f]{64}$ ]]; then echo "FAIL: FILE operation digest malformed" >&2; exit 1; fi
expect f "$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT public.decide_authenticated_file_mutation_approval_grant('$file_grant_id','APPROVED','Self approval attempt');
 COMMIT;" | grep -E '^(t|f) "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
 | tail -n 1)" 'FILE requester cannot self-approve'
expect t "$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$FOUNDER';
 SELECT public.decide_authenticated_file_mutation_approval_grant('$file_grant_id','APPROVED','Founder approved exact file operation');
 COMMIT;" | grep -E '^(t|f) "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
 | tail -n 1)" 'distinct founder approves FILE grant'
lookup_row="$(psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT grant_id::text||':'||approver_user_id::text||':'||operation_digest||':'||status
 FROM public.resolve_authenticated_file_mutation_approval_grant(
  '$ORG','$WS','canonical-file-request','canonical-file-task','canonical-file-mission',
  '$REQUESTER','file-entity-1','CREATE','docs/notes.txt',NULL,'$file_operation_digest');
 COMMIT;")"
expect "$file_grant_id:$FOUNDER:$file_operation_digest:APPROVED" "$lookup_row" 'executor exact FILE grant lookup'
approver_row="$(psql "$DATABASE_URL" -XqAt -F ':' -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT approver_user_id::text||':'||organization_role||':'||workspace_role
 FROM public.resolve_authenticated_file_mutation_approver_membership('$file_grant_id','$ORG','$WS');
 COMMIT;")"
expect "$FOUNDER:FOUNDER:OWNER" "$approver_row" 'persisted approver membership lookup'
changed_lookup="$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT count(*) FROM public.resolve_authenticated_file_mutation_approval_grant(
  '$ORG','$WS','canonical-file-request','canonical-file-task','canonical-file-mission',
  '$REQUESTER','file-entity-1','CREATE','docs/notes.txt',NULL,repeat('f',64));
 COMMIT;")"
expect 0 "$changed_lookup" 'changed digest cannot discover grant'
expect t "$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT public.consume_file_mutation_approval_grant(
  '$file_grant_id','$ORG','$WS','canonical-file-request','canonical-file-task','canonical-file-mission',
  'file-entity-1','CREATE','docs/notes.txt',NULL,'$file_operation_digest');
 COMMIT;" | grep -E '^(t|f) "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
 | tail -n 1)" 'exact one-shot FILE grant consume'
expect f "$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT public.consume_file_mutation_approval_grant(
  '$file_grant_id','$ORG','$WS','canonical-file-request','canonical-file-task','canonical-file-mission',
  'file-entity-1','CREATE','docs/notes.txt',NULL,'$file_operation_digest');
 COMMIT;" | grep -E '^(t|f) "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
 | tail -n 1)" 'FILE grant replay denied'
event_count="$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "SELECT count(*) FROM private.file_mutation_approval_events WHERE grant_id='$file_grant_id';")"
expect 3 "$event_count" 'FILE grant create/approve/consume events'

# Executor may revoke a pending grant before approval.
seed_task "$REQUESTER" canonical-file-revoke-mission canonical-file-revoke-task
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT * FROM public.create_authenticated_execution_request(
 'canonical-file-revoke-request','canonical-file-revoke-task','canonical-file-revoke-mission',
 '$ORG','$WS','FILE','DELETE','{\"operation\":\"DELETE\",\"path\":\"docs/old.txt\"}'::jsonb,
 '{\"token\":\"docs/old.txt\",\"entityType\":\"FILE\",\"entityId\":\"file-entity-2\",\"confidence\":\"HIGH\",\"source\":\"ACTIVE_CONTEXT\"}'::jsonb,
 'canonical-file-revoke-idem'); COMMIT;"
expect t "$(decide_request "$FOUNDER" canonical-file-revoke-request APPROVED)" 'founder approves revoke test request'
pending_grant="$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT grant_id FROM public.create_authenticated_file_mutation_approval_grant('canonical-file-revoke-request',900);
 COMMIT;")"
expect t "$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
 BEGIN; SET LOCAL ROLE authenticated; SET LOCAL request.jwt.claim.sub='$REQUESTER';
 SELECT public.revoke_authenticated_file_mutation_approval_grant('$pending_grant','Executor revoked pending grant');
 COMMIT;" | grep -E '^(t|f) "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
 | tail -n 1)" 'executor revokes pending FILE grant'
revoked_status="$(psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "SELECT status FROM private.file_mutation_approval_grants WHERE grant_id='$pending_grant';")"
expect REVOKED "$revoked_status" 'FILE grant revocation persisted'

expect 'WAITING_APPROVAL:PENDING:canonical-req-3' "$(create_request "$REQUESTER" canonical-req-3 canonical-idem-3 canonical-mission-3 canonical-task-3)" 'second pending request'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "UPDATE private.organization_memberships SET status='REVOKED' WHERE organization_id='$ORG' AND user_id='$FOUNDER';"
expect f "$(decide_request "$FOUNDER" canonical-req-3 APPROVED)" 'revoked founder cannot approve'

expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_create_rpc_owner';")" 'create owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'
expect 'false:false:false' "$(psql "$DATABASE_URL" -XqAt -F ':' -c "SELECT rolcanlogin::text||':'||rolsuper::text||':'||rolbypassrls::text FROM pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner';")" 'decision owner NOLOGIN/NOSUPERUSER/NOBYPASSRLS'

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_requests SET input='{\"path\":\"tampered\"}'::jsonb WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote immutable request intent" >&2; exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
 SET ROLE happy_execution_request_decision_rpc_owner;
 UPDATE private.execution_request_approval_events SET reason='rewritten' WHERE request_id='canonical-req-1';" >/dev/null 2>&1; then
 echo "FAIL: decision owner rewrote append-only evidence" >&2; exit 1
fi
echo "Canonical execution-request prerequisite PG17 integration: PASS"
