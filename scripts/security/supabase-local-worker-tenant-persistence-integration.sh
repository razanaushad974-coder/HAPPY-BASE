#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; printf "ERROR: worker tenant-persistence integration line %s failed (exit %s): %s\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2; exit "$rc"' ERR

# Disposable local Supabase only. Never point this harness at a hosted project.
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"
for command in supabase curl jq psql openssl python3; do
  command -v "$command" >/dev/null 2>&1 || { echo "Required command not found: $command" >&2; exit 1; }
done
eval "$(supabase status --output env)"
[[ -n "$API_URL" && -n "$DB_URL" && -n "$ANON_KEY" && -n "$SERVICE_ROLE_KEY" ]] || {
  echo "Local Supabase status is missing required connection values." >&2; exit 1;
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
suffix="$GITHUB_RUN_ID"
[[ -n "$suffix" ]] || suffix=local
suffix="$suffix-$$"
email="happy-worker-persist-$suffix@example.test"
auth_password="$(openssl rand -hex 24)"
worker_password="$(openssl rand -hex 32)"
org_id="11111111-1111-4111-8111-111111111111"
workspace_id="22222222-2222-4222-8222-222222222222"
principal_id="33333333-3333-4333-8333-333333333333"
record_id="worker-persistence-$suffix"

payload="$(jq -cn --arg email "$email" --arg password "$auth_password" '{email:$email,password:$password,email_confirm:true}')"
status="$(curl -sS -o "$tmp_dir/auth-user.json" -w '%{http_code}' \
  -X POST "$API_URL/auth/v1/admin/users" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' --data "$payload")"
if [[ ! "$status" =~ ^2 ]]; then
  echo "Local Auth user creation failed (HTTP $status)." >&2
  cat "$tmp_dir/auth-user.json" >&2
  exit 1
fi
user_id="$(jq -er '.id' "$tmp_dir/auth-user.json")"

# This LOGIN and password exist only in the disposable local database.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v worker_password="$worker_password" <<'SQL'
CREATE ROLE happy_worker_dispatch LOGIN PASSWORD :'worker_password'
  NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOREPLICATION NOBYPASSRLS;
SQL

psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_id="$user_id" -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v principal_id="$principal_id" <<'SQL'
INSERT INTO private.organizations(organization_id,status)
VALUES (:'org_id','ACTIVE');
INSERT INTO private.workspaces(workspace_id,organization_id,status)
VALUES (:'workspace_id',:'org_id','ACTIVE');
INSERT INTO private.organization_memberships(organization_id,user_id,status,role)
VALUES (:'org_id',:'user_id','ACTIVE','MEMBER');
INSERT INTO private.workspace_memberships(organization_id,workspace_id,user_id,status,role)
VALUES (:'org_id',:'workspace_id',:'user_id','ACTIVE','MEMBER');
INSERT INTO private.happy_worker_principal_registry(
  worker_principal_id,db_login_role,issuer,subject,audience,environment,
  capabilities,enabled,activated_at
) VALUES (
  :'principal_id','happy_worker_dispatch','https://worker.test',
  'happy-worker-dispatch','happy-worker-staging','staging',
  ARRAY['DATABASE']::text[],true,clock_timestamp()
);
INSERT INTO private.happy_worker_tenant_grants(
  worker_principal_id,organization_id,workspace_id,user_id,capabilities,enabled
) VALUES (
  :'principal_id',:'org_id',:'workspace_id',:'user_id',
  ARRAY['DATABASE']::text[],true
);
SQL

# Candidate is applied only to the disposable local database created by CI.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/drafts/20261203_worker_tenant_persistence_rpc_candidate.sql

# Apply the execution capability candidate only to this disposable local DB.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/drafts/20261208_worker_execution_capability_allowlist_candidate.sql

# Confirm both claim paths enforce the database-side allowlist before dispatch.
capability_contract="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  (pg_get_functiondef('private.happy_worker_claim_mission_task(uuid,uuid,uuid,uuid,text,text,text,integer)'::regprocedure)
    LIKE '%happy_worker_execution_capability_allowed%')::text || '|' ||
  (pg_get_functiondef('private.happy_worker_claim_next_dispatch_outbox(uuid,uuid,uuid,uuid,text)'::regprocedure)
    LIKE '%happy_worker_execution_capability_allowed%')::text ||
  '|' || has_function_privilege('happy_worker_dispatch',
    'private.happy_worker_execution_capability_allowed(uuid,uuid,uuid,uuid,text)','EXECUTE')::text;
SQL
)"
if [[ "$capability_contract" != "true|true|false" ]]; then
  echo "Worker execution capability SQL integration contract failed: $capability_contract" >&2
  exit 1
fi

# Activate exactly five RPCs for this disposable LOGIN. No direct table grants.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
GRANT USAGE ON SCHEMA private TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)
  TO happy_worker_dispatch;
SQL

acl_audit="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','SELECT')::text || '|' ||
  has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','INSERT')::text || '|' ||
  has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','UPDATE')::text || '|' ||
  has_table_privilege('happy_worker_dispatch','public.happy_tenant_records','DELETE')::text || '|' ||
  pg_has_role('happy_worker_dispatch','happy_worker_tenant_persistence_rpc_owner','MEMBER')::text || '|' ||
  pg_has_role('happy_worker_dispatch','happy_worker_registry_owner','MEMBER')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_get_tenant_record(uuid,uuid,uuid,text,text)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_list_tenant_records(uuid,uuid,uuid,text,integer)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_create_tenant_record(uuid,uuid,uuid,text,text,jsonb)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_update_tenant_record(uuid,uuid,uuid,text,text,bigint,jsonb)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_delete_tenant_record(uuid,uuid,uuid,text,text,bigint)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE')::text;
SQL
)"
expected="false|false|false|false|false|false|true|true|true|true|true|false"
if [[ "$acl_audit" != "$expected" ]]; then
  echo "Worker ACL audit mismatch." >&2
  echo "Expected: $expected" >&2
  echo "Actual:   $acl_audit" >&2
  exit 1
fi

WORKER_DB_URL="$(python3 - "$DB_URL" "$worker_password" <<'PY'
import sys
from urllib.parse import urlsplit, urlunsplit, quote
source = urlsplit(sys.argv[1])
host = source.hostname or "127.0.0.1"
port = source.port or 5432
database = source.path or "/postgres"
password = quote(sys.argv[2], safe="")
print(urlunsplit((source.scheme or "postgresql",
                  "happy_worker_dispatch:" + password + "@" + host + ":" + str(port),
                  database, "", "")))
PY
)"
session_user="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 -c 'SELECT session_user')"
[[ "$session_user" == "happy_worker_dispatch" ]] || {
  echo "Fresh TCP session_user mismatch: $session_user" >&2; exit 1;
}

created="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v record_id="$record_id" <<'SQL'
SELECT (private.happy_worker_create_tenant_record(
  :'org_id',:'workspace_id',:'user_id','PROJECT',:'record_id',
  '{"source":"worker-login-integration"}'::jsonb
)).record_id;
SQL
)"
[[ "$created" == "$record_id" ]] || { echo "Create returned unexpected record ID: $created" >&2; exit 1; }

got="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v record_id="$record_id" <<'SQL'
SELECT (private.happy_worker_get_tenant_record(
  :'org_id',:'workspace_id',:'user_id','PROJECT',:'record_id'
)).record_id;
SQL
)"
[[ "$got" == "$record_id" ]] || { echo "Get did not return the created record." >&2; exit 1; }

listed="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" <<'SQL'
SELECT count(*) FROM private.happy_worker_list_tenant_records(
  :'org_id',:'workspace_id',:'user_id','PROJECT',10
);
SQL
)"
[[ "$listed" == "1" ]] || { echo "List returned unexpected count: $listed" >&2; exit 1; }

updated="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v record_id="$record_id" <<'SQL'
SELECT (private.happy_worker_update_tenant_record(
  :'org_id',:'workspace_id',:'user_id','PROJECT',:'record_id',1,
  '{"source":"worker-login-integration","updated":true}'::jsonb
)).version;
SQL
)"
[[ "$updated" == "2" ]] || { echo "CAS update did not increment version to 2: $updated" >&2; exit 1; }

# Two independent TCP sessions race the same expected version. Exactly one
# compare-and-swap update may commit; the other must observe a serialization/
# version conflict rather than overwrite the winner.
set +e
psql "$WORKER_DB_URL" -X -v ON_ERROR_STOP=1 -c "SELECT (private.happy_worker_update_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id',2,jsonb_build_object('race','A'))).version" >"$tmp_dir/cas-a.out" 2>"$tmp_dir/cas-a.err" &
cas_a_pid=$!
psql "$WORKER_DB_URL" -X -v ON_ERROR_STOP=1 -c "SELECT (private.happy_worker_update_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id',2,jsonb_build_object('race','B'))).version" >"$tmp_dir/cas-b.out" 2>"$tmp_dir/cas-b.err" &
cas_b_pid=$!
if wait "$cas_a_pid"; then cas_a_status=0; else cas_a_status=$?; fi
if wait "$cas_b_pid"; then cas_b_status=0; else cas_b_status=$?; fi
set -e
if ! { [[ "$cas_a_status" -eq 0 && "$cas_b_status" -ne 0 ]] || [[ "$cas_a_status" -ne 0 && "$cas_b_status" -eq 0 ]]; }; then
  echo "Concurrent CAS must have exactly one winner (A=$cas_a_status, B=$cas_b_status)." >&2
  cat "$tmp_dir/cas-a.err" "$tmp_dir/cas-b.err" >&2
  exit 1
fi
cas_winner_version="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" -v record_id="$record_id" -c "SELECT (private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')).version")"
[[ "$cas_winner_version" == "3" ]] || { echo "Concurrent CAS left unexpected version: $cas_winner_version" >&2; exit 1; }

expect_denied() {
  local label="$1"
  shift
  if psql "$WORKER_DB_URL" -X -v ON_ERROR_STOP=1 "$@" >/dev/null 2>"$tmp_dir/denied.err"; then
    echo "$label unexpectedly succeeded." >&2
    exit 1
  fi
}
expect_denied "stale CAS update" -c "SELECT private.happy_worker_update_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id',1,'{\"stale\":true}'::jsonb)"
expect_denied "cross-tenant selector" -c "SELECT private.happy_worker_get_tenant_record('aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','$workspace_id','$user_id','PROJECT','$record_id')"
expect_denied "cross-workspace selector" -c "SELECT private.happy_worker_get_tenant_record('$org_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','$user_id','PROJECT','$record_id')"
expect_denied "cross-user selector" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa','PROJECT','$record_id')"
expect_denied "unbounded list" -c "SELECT count(*) FROM private.happy_worker_list_tenant_records('$org_id','$workspace_id','$user_id',NULL,501)"
expect_denied "verification record create" -c "SELECT private.happy_worker_create_tenant_record('$org_id','$workspace_id','$user_id','EVIDENCE','forbidden','{}'::jsonb)"
# Independently revoke the exact worker->tenant grant, then the worker principal.
# Both must be re-evaluated on the next fresh TCP operation.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" -v org_id="$org_id" <<'SQL'
UPDATE private.happy_worker_tenant_grants
   SET enabled = false
 WHERE worker_principal_id = :'principal_id'
   AND organization_id = :'org_id';
SQL
expect_denied "disabled tenant grant" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"

psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_tenant_grants
   SET enabled = true
 WHERE worker_principal_id = :'principal_id';
UPDATE private.happy_worker_principal_registry
   SET enabled = false
 WHERE worker_principal_id = :'principal_id';
SQL
expect_denied "disabled worker principal" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"

psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET enabled = true, capabilities = ARRAY['CONTROL']::text[]
 WHERE worker_principal_id = :'principal_id';
SQL
expect_denied "missing DATABASE capability" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities = ARRAY['DATABASE']::text[]
 WHERE worker_principal_id = :'principal_id';
SQL
expect_denied "direct table read" -c "SELECT count(*) FROM public.happy_tenant_records"

deleted="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v record_id="$record_id" <<'SQL'
SELECT private.happy_worker_delete_tenant_record(
  :'org_id',:'workspace_id',:'user_id','PROJECT',:'record_id',3
);
SQL
)"
[[ "$deleted" == "t" ]] || { echo "CAS delete did not return true: $deleted" >&2; exit 1; }

psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v user_id="$user_id" -v org_id="$org_id" -v workspace_id="$workspace_id" <<'SQL'
UPDATE private.workspace_memberships SET status='REVOKED'
 WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'user_id';
SQL
expect_denied "revoked workspace membership" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"

psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v user_id="$user_id" -v org_id="$org_id" <<'SQL'
UPDATE private.organization_memberships SET status='REVOKED'
 WHERE organization_id=:'org_id' AND user_id=:'user_id';
SQL
expect_denied "revoked organization membership" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"

echo "PASS: full local Supabase migration replay plus real dedicated PostgreSQL worker LOGIN."
echo "PASS: session_user identity, ACL boundaries, exact-scope get/list/create/CAS-update/CAS-delete, and fail-closed scope checks."