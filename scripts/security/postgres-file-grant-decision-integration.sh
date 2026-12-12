#!/usr/bin/env bash
set -euo pipefail

if [ -z "${DATABASE_URL:-}" ]; then
  echo "DATABASE_URL must point to a disposable PostgreSQL database" >&2
  exit 2
fi

# Disposable PostgreSQL contract fixture only. This emulates auth.uid(); it
# does not prove signature verification by Supabase Auth/PostgREST.
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='anon') THEN CREATE ROLE anon NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='authenticated') THEN CREATE ROLE authenticated NOLOGIN; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname='service_role') THEN CREATE ROLE service_role NOLOGIN BYPASSRLS; END IF;
END $$;
DROP SCHEMA IF EXISTS private CASCADE;
DROP SCHEMA IF EXISTS auth CASCADE;
CREATE SCHEMA auth;
CREATE TABLE auth.users (id uuid primary key);
CREATE FUNCTION auth.uid() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT nullif(current_setting('request.jwt.claim.sub', true), '')::uuid $$;
DROP FUNCTION IF EXISTS public.consume_file_mutation_approval_grant(uuid,uuid,uuid,text,text,text,text,text,text,text,text);
DROP FUNCTION IF EXISTS public.decide_file_mutation_approval_grant(uuid,text,text);
SQL

psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql
psql "$DATABASE_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261212_file_mutation_authenticated_decision_candidate.sql

ORG='00000000-0000-0000-0000-000000000001'
WS='00000000-0000-0000-0000-000000000011'
REQUESTER='00000000-0000-0000-0000-000000000101'
EXECUTOR='00000000-0000-0000-0000-000000000102'
APPROVER='00000000-0000-0000-0000-000000000103'

seed_pending() {
  local grant="$1" request="$2" approver_status="${3:-ACTIVE}" approver_role="${4:-ADMIN}" expiry="${5:-5 minutes}" requester="${6:-$REQUESTER}"
  psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 <<SQL
INSERT INTO auth.users(id) VALUES
 ('$REQUESTER'),('$EXECUTOR'),('$APPROVER')
ON CONFLICT DO NOTHING;
INSERT INTO private.organizations VALUES ('$ORG','ACTIVE')
ON CONFLICT (organization_id) DO UPDATE SET status='ACTIVE';
INSERT INTO private.workspaces VALUES ('$WS','$ORG','ACTIVE')
ON CONFLICT (workspace_id) DO UPDATE SET status='ACTIVE';
INSERT INTO private.organization_memberships VALUES
 ('$ORG','$EXECUTOR','ACTIVE','MEMBER'),
 ('$ORG','$APPROVER','$approver_status','$approver_role')
ON CONFLICT (organization_id,user_id) DO UPDATE
 SET status=excluded.status, role=excluded.role;
INSERT INTO private.workspace_memberships VALUES
 ('$ORG','$WS','$EXECUTOR','ACTIVE','MEMBER')
ON CONFLICT (organization_id,workspace_id,user_id) DO UPDATE SET status='ACTIVE';
INSERT INTO private.execution_requests
 (request_id,task_id,mission_id,requester_user_id,executor_user_id,organization_id,workspace_id,status)
 VALUES ('$request','task-$request','mission-$request','$requester','$EXECUTOR','$ORG','$WS','READY')
ON CONFLICT (request_id) DO UPDATE SET status='READY';
INSERT INTO private.file_mutation_approval_grants
 (grant_id,request_id,task_id,mission_id,requester_user_id,executor_user_id,approver_user_id,
  organization_id,workspace_id,target_entity_type,target_entity_id,operation,source_path,
  destination_path,input_digest,required_role,status,expires_at,decided_at)
 VALUES ('$grant','$request','task-$request','mission-$request','$requester','$EXECUTOR','$APPROVER',
  '$ORG','$WS','FILE','file-$request','MODIFY','source-$request',NULL,
  'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa','ADMIN',
  'PENDING',clock_timestamp()+interval '$expiry',NULL)
ON CONFLICT (grant_id) DO NOTHING;
SQL
}

invoke_consume() {
  local grant="$1" request="$2" user="$3"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$user';
    SELECT public.consume_file_mutation_approval_grant(
      '$grant','$ORG','$WS','$request','task-$request','mission-$request',
      'file-$request','MODIFY','source-$request',NULL,
      'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'
    );
    COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

invoke_decision() {
  local grant="$1" actor="$2" decision="$3"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$actor';
    SELECT public.decide_file_mutation_approval_grant('$grant','$decision','integration-test');
    COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

expect_result() {
  local expected="$1" actual="$2" label="$3"
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $label expected=$expected actual=$actual" >&2
    exit 1
  fi
}

seed_pending '20000000-0000-0000-0000-000000000001' 'decision-valid'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000001' "$APPROVER" 'APPROVED')"
expect_result t "$actual" 'valid approver decision'
state="$(psql "$DATABASE_URL" -XqAt -c "SELECT status FROM private.file_mutation_approval_grants WHERE grant_id='20000000-0000-0000-0000-000000000001'")"
expect_result APPROVED "$state" 'persisted approved state'
audit="$(psql "$DATABASE_URL" -XqAt -c "SELECT count(*) FROM private.file_mutation_approval_decisions WHERE grant_id='20000000-0000-0000-0000-000000000001' AND actor_user_id='$APPROVER' AND decision='APPROVED'")"
expect_result 1 "$audit" 'persisted decision audit'
actual="$(invoke_consume '20000000-0000-0000-0000-000000000001' 'decision-valid' "$EXECUTOR")"
expect_result t "$actual" 'approved grant consumed by named executor'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000001' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'duplicate decision denied'

seed_pending '20000000-0000-0000-0000-000000000002' 'decision-wrong-actor'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000002' "$EXECUTOR" 'APPROVED')"
expect_result f "$actual" 'non-approver actor denied'

seed_pending '20000000-0000-0000-0000-000000000009' 'decision-invalid-value'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000009' "$APPROVER" 'NOT_A_DECISION')"
expect_result f "$actual" 'invalid decision value denied'

seed_pending '20000000-0000-0000-0000-000000000003' 'decision-rejected'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000003' "$APPROVER" 'REJECTED')"
expect_result t "$actual" 'valid rejection'
state="$(psql "$DATABASE_URL" -XqAt -c "SELECT status FROM private.file_mutation_approval_grants WHERE grant_id='20000000-0000-0000-0000-000000000003'")"
expect_result REJECTED "$state" 'persisted rejected state'

seed_pending '20000000-0000-0000-0000-000000000004' 'decision-revoked-member' 'REVOKED'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000004' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'revoked approver membership denied'

seed_pending '20000000-0000-0000-0000-000000000005' 'decision-demoted' 'ACTIVE' 'MEMBER'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000005' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'demoted approver role denied'

seed_pending '20000000-0000-0000-0000-000000000006' 'decision-expired' 'ACTIVE' 'ADMIN' '-1 second'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000006' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'expired grant decision denied'

seed_pending '20000000-0000-0000-0000-000000000007' 'decision-self-approval'
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  INSERT INTO private.file_mutation_approval_grants
   (grant_id,request_id,task_id,mission_id,requester_user_id,executor_user_id,approver_user_id,
    organization_id,workspace_id,target_entity_type,target_entity_id,operation,source_path,
    destination_path,input_digest,required_role,status,expires_at,decided_at)
  VALUES ('20000000-0000-0000-0000-000000000008','decision-self-approval',
    'task-decision-self-approval','mission-decision-self-approval',
    '$APPROVER','$EXECUTOR','$APPROVER','$ORG','$WS','FILE','file-self','MODIFY',
    'source-self',NULL,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'ADMIN','PENDING',clock_timestamp()+interval '5 minutes',NULL);" >/dev/null 2>&1; then
  echo "FAIL: schema allowed requester/approver identity collision" >&2
  exit 1
fi

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE authenticated;
  UPDATE private.file_mutation_approval_grants SET status='APPROVED'
   WHERE grant_id='20000000-0000-0000-0000-000000000002';" >/dev/null 2>&1; then
  echo "FAIL: authenticated role directly changed grant state" >&2
  exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE service_role;
  UPDATE private.file_mutation_approval_grants SET status='APPROVED'
   WHERE grant_id='20000000-0000-0000-0000-000000000002';" >/dev/null 2>&1; then
  echo "FAIL: service_role directly changed grant state" >&2
  exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE anon;
  SELECT public.decide_file_mutation_approval_grant(
    '20000000-0000-0000-0000-000000000002','APPROVED',NULL);" >/dev/null 2>&1; then
  echo "FAIL: anon role invoked decision RPC" >&2
  exit 1
fi

echo "PASS: auth.uid()-bound approver; tenant/status/role/expiry checks; self-approval prevention; one-way decision; decision audit; direct-write denial; anon denial."
 | tail -n 1
}

invoke_decision() {
  local grant="$1" actor="$2" decision="$3"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$actor';
    SELECT public.decide_file_mutation_approval_grant('$grant','$decision','integration-test');
    COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

expect_result() {
  local expected="$1" actual="$2" label="$3"
  if [ "$actual" != "$expected" ]; then
    echo "FAIL: $label expected=$expected actual=$actual" >&2
    exit 1
  fi
}

seed_pending '20000000-0000-0000-0000-000000000001' 'decision-valid'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000001' "$APPROVER" 'APPROVED')"
expect_result t "$actual" 'valid approver decision'
state="$(psql "$DATABASE_URL" -XqAt -c "SELECT status FROM private.file_mutation_approval_grants WHERE grant_id='20000000-0000-0000-0000-000000000001'")"
expect_result APPROVED "$state" 'persisted approved state'
audit="$(psql "$DATABASE_URL" -XqAt -c "SELECT count(*) FROM private.file_mutation_approval_decisions WHERE grant_id='20000000-0000-0000-0000-000000000001' AND actor_user_id='$APPROVER' AND decision='APPROVED'")"
expect_result 1 "$audit" 'persisted decision audit'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000001' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'duplicate decision denied'

seed_pending '20000000-0000-0000-0000-000000000002' 'decision-wrong-actor'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000002' "$EXECUTOR" 'APPROVED')"
expect_result f "$actual" 'non-approver actor denied'

seed_pending '20000000-0000-0000-0000-000000000009' 'decision-invalid-value'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000009' "$APPROVER" 'NOT_A_DECISION')"
expect_result f "$actual" 'invalid decision value denied'

seed_pending '20000000-0000-0000-0000-000000000003' 'decision-rejected'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000003' "$APPROVER" 'REJECTED')"
expect_result t "$actual" 'valid rejection'
state="$(psql "$DATABASE_URL" -XqAt -c "SELECT status FROM private.file_mutation_approval_grants WHERE grant_id='20000000-0000-0000-0000-000000000003'")"
expect_result REJECTED "$state" 'persisted rejected state'

seed_pending '20000000-0000-0000-0000-000000000004' 'decision-revoked-member' 'REVOKED'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000004' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'revoked approver membership denied'

seed_pending '20000000-0000-0000-0000-000000000005' 'decision-demoted' 'ACTIVE' 'MEMBER'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000005' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'demoted approver role denied'

seed_pending '20000000-0000-0000-0000-000000000006' 'decision-expired' 'ACTIVE' 'ADMIN' '-1 second'
actual="$(invoke_decision '20000000-0000-0000-0000-000000000006' "$APPROVER" 'APPROVED')"
expect_result f "$actual" 'expired grant decision denied'

seed_pending '20000000-0000-0000-0000-000000000007' 'decision-self-approval'
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  INSERT INTO private.file_mutation_approval_grants
   (grant_id,request_id,task_id,mission_id,requester_user_id,executor_user_id,approver_user_id,
    organization_id,workspace_id,target_entity_type,target_entity_id,operation,source_path,
    destination_path,input_digest,required_role,status,expires_at,decided_at)
  VALUES ('20000000-0000-0000-0000-000000000008','decision-self-approval',
    'task-decision-self-approval','mission-decision-self-approval',
    '$APPROVER','$EXECUTOR','$APPROVER','$ORG','$WS','FILE','file-self','MODIFY',
    'source-self',NULL,'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
    'ADMIN','PENDING',clock_timestamp()+interval '5 minutes',NULL);" >/dev/null 2>&1; then
  echo "FAIL: schema allowed requester/approver identity collision" >&2
  exit 1
fi

if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE authenticated;
  UPDATE private.file_mutation_approval_grants SET status='APPROVED'
   WHERE grant_id='20000000-0000-0000-0000-000000000002';" >/dev/null 2>&1; then
  echo "FAIL: authenticated role directly changed grant state" >&2
  exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE service_role;
  UPDATE private.file_mutation_approval_grants SET status='APPROVED'
   WHERE grant_id='20000000-0000-0000-0000-000000000002';" >/dev/null 2>&1; then
  echo "FAIL: service_role directly changed grant state" >&2
  exit 1
fi
if psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  SET ROLE anon;
  SELECT public.decide_file_mutation_approval_grant(
    '20000000-0000-0000-0000-000000000002','APPROVED',NULL);" >/dev/null 2>&1; then
  echo "FAIL: anon role invoked decision RPC" >&2
  exit 1
fi

echo "PASS: auth.uid()-bound approver; tenant/status/role/expiry checks; self-approval prevention; one-way decision; decision audit; direct-write denial; anon denial."
