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
  ARRAY['CONTROL','PERSIST']::text[],true,clock_timestamp()
);
INSERT INTO private.happy_worker_tenant_grants(
  worker_principal_id,organization_id,workspace_id,user_id,capabilities,enabled
) VALUES (
  :'principal_id',:'org_id',:'workspace_id',:'user_id',
  ARRAY['CONTROL','PERSIST']::text[],true
);
SQL

# Candidate is applied only to the disposable local database created by CI.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/migrations/20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql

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

# Real claim-path behavior: unsupported AI work must remain unleased/PENDING.
founder_email="happy-worker-founder-$suffix@example.test"
founder_payload="$(jq -cn --arg email "$founder_email" --arg password "$auth_password" '{email:$email,password:$password,email_confirm:true}')"
status="$(curl -sS -o "$tmp_dir/founder-user.json" -w '%{http_code}' \
  -X POST "$API_URL/auth/v1/admin/users" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  -H 'Content-Type: application/json' --data "$founder_payload")"
if [[ ! "$status" =~ ^2 ]]; then
  echo "Local founder user creation failed (HTTP $status)." >&2
  cat "$tmp_dir/founder-user.json" >&2
  exit 1
fi
founder_user_id="$(jq -er '.id' "$tmp_dir/founder-user.json")"
mission_id="capability-mission-$suffix"
task_id="capability-task-$suffix"
outbox_mission_id="capability-outbox-mission-$suffix"
outbox_task_id="capability-outbox-task-$suffix"
mission_request_id="capability-request-$suffix"
outbox_request_id="capability-outbox-request-$suffix"
lease_id="44444444-4444-4444-8444-444444444444"
outbox_lease_id="55555555-5555-4555-8555-555555555555"
outbox_id="66666666-6666-4666-8666-666666666666"
owner_id="capability-test-owner-$suffix"

psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_id="$user_id" -v founder_user_id="$founder_user_id" \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" \
  -v outbox_mission_id="$outbox_mission_id" -v outbox_task_id="$outbox_task_id" \
  -v mission_request_id="$mission_request_id" -v outbox_request_id="$outbox_request_id" \
  -v lease_id="$lease_id" -v outbox_lease_id="$outbox_lease_id" -v suffix="$suffix" \
  -v outbox_id="$outbox_id" -v owner_id="$owner_id" <<'SQL'
GRANT USAGE ON SCHEMA private TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_mission_task(uuid,uuid,uuid,uuid,text,text,text,integer)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_claim_next_dispatch_outbox(uuid,uuid,uuid,uuid,text)
  TO happy_worker_dispatch;

INSERT INTO public.happy_tenant_records(
  organization_id,workspace_id,user_id,entity_type,record_id,data
) VALUES
  (:'org_id',:'workspace_id',:'user_id','MISSION',:'mission_id',
   jsonb_build_object('id',:'mission_id','status','READY','taskIds',jsonb_build_array(:'task_id'))),
  (:'org_id',:'workspace_id',:'user_id','TASK',:'task_id',
   jsonb_build_object('id',:'task_id','missionId',:'mission_id','status','PENDING','dependencyIds','[]'::jsonb)),
  (:'org_id',:'workspace_id',:'user_id','MISSION',:'outbox_mission_id',
   jsonb_build_object('id',:'outbox_mission_id','status','READY','taskIds',jsonb_build_array(:'outbox_task_id'))),
  (:'org_id',:'workspace_id',:'user_id','TASK',:'outbox_task_id',
   jsonb_build_object('id',:'outbox_task_id','missionId',:'outbox_mission_id','status','PENDING','dependencyIds','[]'::jsonb));

INSERT INTO private.execution_requests(
  request_id,task_id,mission_id,requester_user_id,executor_user_id,
  organization_id,workspace_id,status,capability,action,input,requires_approval,
  risk,approval_status,required_approval_role,input_digest,envelope_digest,idempotency_key
) VALUES
  (:'mission_request_id',:'task_id',:'mission_id',:'user_id',:'user_id',
   :'org_id',:'workspace_id','WAITING_APPROVAL','AI','test.ai','{"prompt":"safe test"}',
   true,'HIGH','PENDING','FOUNDER',repeat('a',64),repeat('b',64),'mission-idem-'||:'suffix'),
  (:'outbox_request_id',:'outbox_task_id',:'outbox_mission_id',:'user_id',:'user_id',
   :'org_id',:'workspace_id','WAITING_APPROVAL','AI','test.ai','{"prompt":"safe test"}',
   true,'HIGH','PENDING','FOUNDER',repeat('c',64),repeat('d',64),'outbox-idem-'||:'suffix');

UPDATE private.execution_requests
   SET status='READY',approval_status='APPROVED',
       decided_by=:'founder_user_id',decided_at=clock_timestamp(),
       decision_reason='Disposable local integration fixture'
 WHERE request_id IN (:'mission_request_id',:'outbox_request_id');

INSERT INTO public.happy_mission_task_leases(
  organization_id,workspace_id,user_id,mission_id,task_id,lease_id,
  owner_id,attempt,fencing_token,expires_at
) VALUES (
  :'org_id',:'workspace_id',:'user_id',:'outbox_mission_id',:'outbox_task_id',
  :'outbox_lease_id',:'owner_id',1,1,clock_timestamp()+interval '5 minutes'
);
INSERT INTO public.happy_execution_dispatch_outbox(
  outbox_id,organization_id,workspace_id,user_id,mission_id,task_id,lease_id,
  fencing_token,attempt,execution_request_id,idempotency_key,capability,action,
  payload_digest,payload,status
) VALUES (
  :'outbox_id',:'org_id',:'workspace_id',:'user_id',:'outbox_mission_id',:'outbox_task_id',
  :'outbox_lease_id',1,1,:'outbox_request_id','outbox-idem-'||:'suffix',
  'AI','test.ai','sha256:'||repeat('e',64),'{"fixture":true}','PENDING'
);

-- CONTROL is sufficient to enter the claim RPC, but AI is deliberately absent.
UPDATE private.happy_worker_principal_registry
   SET capabilities=ARRAY['CONTROL']::text[]
 WHERE worker_principal_id='33333333-3333-4333-8333-333333333333';
UPDATE private.happy_worker_tenant_grants
   SET capabilities=ARRAY['CONTROL']::text[]
 WHERE worker_principal_id='33333333-3333-4333-8333-333333333333';
SQL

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

# Mission-task claim must fail closed and transactionally roll back status/lease changes.
if psql "$WORKER_DB_URL" -X -v ON_ERROR_STOP=1 \
  -v principal_id="$principal_id" -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v user_id="$user_id" -v mission_id="$mission_id" -v task_id="$task_id" \
  -v owner_id="$owner_id" -c "SELECT * FROM private.happy_worker_claim_mission_task('$principal_id','$org_id','$workspace_id','$user_id','$mission_id','$task_id','$owner_id',60000)" \
  >"$tmp_dir/mission-denied.out" 2>"$tmp_dir/mission-denied.err"; then
  mission_denied_status=0
else
  mission_denied_status=$?
fi
if [[ "$mission_denied_status" -eq 0 ]] || ! grep -q "WORKER_EXECUTION_CAPABILITY_DENIED" "$tmp_dir/mission-denied.err"; then
  echo "Mission claim did not reject unsupported AI capability." >&2
  cat "$tmp_dir/mission-denied.err" >&2
  exit 1
fi
mission_rollback="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v task_id="$task_id" -c "SELECT data->>'status' FROM public.happy_tenant_records WHERE organization_id='$org_id' AND workspace_id='$workspace_id' AND user_id='$user_id' AND entity_type='TASK' AND record_id='$task_id'")"
mission_lease_count="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM public.happy_mission_task_leases WHERE organization_id='$org_id' AND workspace_id='$workspace_id' AND user_id='$user_id' AND mission_id='$mission_id' AND task_id='$task_id'")"
[[ "$mission_rollback" == "PENDING" && "$mission_lease_count" == "0" ]] || {
  echo "Disallowed mission claim mutated task or lease (status=$mission_rollback leases=$mission_lease_count)." >&2
  exit 1
}

# Outbox claim must leave unsupported work PENDING and unclaimed.
outbox_denied_count="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM private.happy_worker_claim_next_dispatch_outbox('$principal_id','$org_id','$workspace_id','$user_id','$owner_id')")"
outbox_pending="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT status FROM public.happy_execution_dispatch_outbox WHERE outbox_id='$outbox_id'")"
[[ "$outbox_denied_count" == "0" && "$outbox_pending" == "PENDING" ]] || {
  echo "Disallowed outbox was claimed or changed (rows=$outbox_denied_count status=$outbox_pending)." >&2
  exit 1
}

# PERSIST is infrastructure-only: it cannot satisfy CONTROL or the execution claim allowlist.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry SET capabilities=ARRAY['PERSIST']::text[] WHERE worker_principal_id=:'principal_id';
UPDATE private.happy_worker_tenant_grants SET capabilities=ARRAY['PERSIST']::text[] WHERE worker_principal_id=:'principal_id';
SQL
if psql "$WORKER_DB_URL" -X -v ON_ERROR_STOP=1 -c "SELECT * FROM private.happy_worker_claim_mission_task('$principal_id','$org_id','$workspace_id','$user_id','$mission_id','$task_id','$owner_id',60000)" >"$tmp_dir/persist-claim.out" 2>"$tmp_dir/persist-claim.err"; then
  echo "PERSIST-only worker unexpectedly claimed an execution task." >&2; exit 1;
fi
persist_only_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -c "SELECT data->>'status' FROM public.happy_tenant_records WHERE organization_id='$org_id' AND workspace_id='$workspace_id' AND user_id='$user_id' AND entity_type='TASK' AND record_id='$task_id'")"
[[ "$persist_only_state" == "PENDING" ]] || { echo "PERSIST-only claim changed task state: $persist_only_state" >&2; exit 1; }

# Add AI to both operator-managed grants; the exact same persisted work can now be claimed.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities=ARRAY['CONTROL','AI']::text[]
 WHERE worker_principal_id=:'principal_id';
UPDATE private.happy_worker_tenant_grants
   SET capabilities=ARRAY['CONTROL','AI']::text[]
 WHERE worker_principal_id=:'principal_id';
SQL
mission_allowed_count="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM private.happy_worker_claim_mission_task('$principal_id','$org_id','$workspace_id','$user_id','$mission_id','$task_id','$owner_id',60000)")"
[[ "$mission_allowed_count" == "1" ]] || { echo "Allowed mission task was not claimed." >&2; exit 1; }
mission_allowed_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT data->>'status' FROM public.happy_tenant_records WHERE organization_id='$org_id' AND workspace_id='$workspace_id' AND user_id='$user_id' AND entity_type='TASK' AND record_id='$task_id'")"
[[ "$mission_allowed_state" == "RUNNING" ]] || { echo "Allowed mission task did not enter RUNNING." >&2; exit 1; }

outbox_allowed_count="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT count(*) FROM private.happy_worker_claim_next_dispatch_outbox('$principal_id','$org_id','$workspace_id','$user_id','$owner_id')")"
outbox_dispatched="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -c "SELECT status FROM public.happy_execution_dispatch_outbox WHERE outbox_id='$outbox_id'")"
[[ "$outbox_allowed_count" == "1" && "$outbox_dispatched" == "DISPATCHED" ]] || {
  echo "Allowed outbox was not dispatched (rows=$outbox_allowed_count status=$outbox_dispatched)." >&2
  exit 1
}

# Restore the PERSIST capability for the independent tenant-persistence RPC tests.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities=ARRAY['PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
UPDATE private.happy_worker_tenant_grants
   SET capabilities=ARRAY['PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
SQL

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
GRANT EXECUTE ON FUNCTION private.happy_require_worker_principal(text)
  TO happy_worker_dispatch;
GRANT EXECUTE ON FUNCTION private.happy_worker_list_authorized_tenant_scopes()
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
  has_function_privilege('happy_worker_dispatch','private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_require_worker_principal(text)','EXECUTE')::text || '|' ||
  has_function_privilege('happy_worker_dispatch','private.happy_worker_list_authorized_tenant_scopes()','EXECUTE')::text;
SQL
)"
expected="false|false|false|false|false|false|true|true|true|true|true|false|true|true"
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
# The scope-discovery RPC is a CONTROL operation; PERSIST alone cannot list or
# claim work. Restore the exact AI-worker infrastructure profile for this check.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities=ARRAY['CONTROL','PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
UPDATE private.happy_worker_tenant_grants
   SET capabilities=ARRAY['CONTROL','PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
SQL
scope_count="$(psql "$WORKER_DB_URL" -XAt -v ON_ERROR_STOP=1 -c 'SELECT count(*) FROM private.happy_worker_list_authorized_tenant_scopes()')"
[[ "$scope_count" == "1" ]] || { echo "Worker scope discovery returned unexpected count: $scope_count" >&2; exit 1; }
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities=ARRAY['PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
UPDATE private.happy_worker_tenant_grants
   SET capabilities=ARRAY['PERSIST']::text[]
 WHERE worker_principal_id=:'principal_id';
SQL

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
expect_denied "missing PERSIST capability" -c "SELECT private.happy_worker_get_tenant_record('$org_id','$workspace_id','$user_id','PROJECT','$record_id')"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v principal_id="$principal_id" <<'SQL'
UPDATE private.happy_worker_principal_registry
   SET capabilities = ARRAY['PERSIST']::text[]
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