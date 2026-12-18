#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; printf "ERROR: JWT harness line %s failed (exit %s): %s\\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2; exit "$rc"' ERR

# Real Supabase Auth JWT -> GoTrue -> PostgREST -> PostgreSQL/RLS integration.
# Runs only against the disposable local stack started by supabase start.
# The service key is used only to create confirmed test users; every tested
# application read/write uses the individual user's short-lived access token.
# Never point this script at a hosted project.

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
cd "$ROOT_DIR"
for command in supabase curl jq psql openssl; do
  command -v "$command" >/dev/null 2>&1 || { echo "Required command not found: $command" >&2; exit 1; }
done

status_output="$(supabase status --output env)"
eval "$status_output"
: "${API_URL:?Supabase local API_URL missing}"
: "${DB_URL:?Supabase local DB_URL missing}"
: "${ANON_KEY:?Supabase local ANON_KEY missing}"
: "${SERVICE_ROLE_KEY:?Supabase local SERVICE_ROLE_KEY missing}"

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
run_suffix="${GITHUB_RUN_ID:-local}-$$"
password="$(openssl rand -hex 24)"
org_a="10000000-0000-4000-8000-000000000001"
workspace_a="20000000-0000-4000-8000-000000000002"
org_b="11000000-0000-4000-8000-000000000011"
workspace_b="22000000-0000-4000-8000-000000000022"
record_a="jwt-tenant-isolation-${run_suffix}"

create_user() {
  local label="$1" email="happy-jwt-$1-${run_suffix}@example.test"
  local body="$tmp_dir/create-$1.json" payload status
  payload="$(jq -cn --arg email "$email" --arg password "$password" '{email:$email,password:$password,email_confirm:true}')"
  status="$(curl -sS -o "$body" -w '%{http_code}' -X POST "$API_URL/auth/v1/admin/users" \
    -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
    -H 'Content-Type: application/json' --data "$payload")"
  if [[ ! "$status" =~ ^2 ]]; then echo "Auth user creation failed for $label (HTTP $status)." >&2; cat "$body" >&2; exit 1; fi
  jq -er '.id' "$body"
}

login_user() {
  local label="$1" email="$2" body="$tmp_dir/token-$1.json" payload status
  payload="$(jq -cn --arg email "$email" --arg password "$password" '{email:$email,password:$password}')"
  status="$(curl -sS -o "$body" -w '%{http_code}' -X POST "$API_URL/auth/v1/token?grant_type=password" \
    -H "apikey: $ANON_KEY" -H 'Content-Type: application/json' --data "$payload")"
  if [[ ! "$status" =~ ^2 ]]; then echo "Auth password grant failed for $label (HTTP $status)." >&2; cat "$body" >&2; exit 1; fi
  jq -er '.access_token' "$body"
}

rpc() {
  local label="$1" fn="$2" token="$3" payload="$4" expected="$5"
  local body="$tmp_dir/$1.json" status
  status="$(curl -sS -o "$body" -w '%{http_code}' -X POST "$API_URL/rest/v1/rpc/$fn" \
    -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' --data "$payload")"
  if [[ "$expected" == "success" ]]; then
    if [[ ! "$status" =~ ^2 ]]; then echo "$label expected success (HTTP $status)." >&2; cat "$body" >&2; exit 1; fi
  elif [[ "$status" =~ ^2 ]] || ! grep -Fq "$expected" "$body"; then
    echo "$label expected denial '$expected' (HTTP $status)." >&2; cat "$body" >&2; exit 1
  fi
  cp "$body" "$tmp_dir/$1-result.json"
}

email_a="happy-jwt-a-${run_suffix}@example.test"
email_b="happy-jwt-b-${run_suffix}@example.test"
email_c="happy-jwt-c-${run_suffix}@example.test"
email_d="happy-jwt-d-${run_suffix}@example.test"
user_a="$(create_user a)"
user_b="$(create_user b)"
user_c="$(create_user c)"
user_d="$(create_user d)"

# Seed only canonical identities as the disposable local DB owner.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_a="$user_a" -v user_b="$user_b" -v user_c="$user_c" \
  -v org_a="$org_a" -v workspace_a="$workspace_a" -v org_b="$org_b" -v workspace_b="$workspace_b" <<'SQL'
INSERT INTO private.organizations(organization_id,status)
VALUES (:'org_a','ACTIVE'),(:'org_b','ACTIVE');
INSERT INTO private.workspaces(workspace_id,organization_id,status)
VALUES (:'workspace_a',:'org_a','ACTIVE'),(:'workspace_b',:'org_b','ACTIVE');
INSERT INTO private.organization_memberships(organization_id,user_id,status,role)
VALUES (:'org_a',:'user_a','ACTIVE','MEMBER'),(:'org_a',:'user_b','ACTIVE','MEMBER'),
       (:'org_a',:'user_c','ACTIVE','MEMBER'),(:'org_b',:'user_b','ACTIVE','MEMBER');
INSERT INTO private.workspace_memberships(organization_id,workspace_id,user_id,status,role)
VALUES (:'org_a',:'workspace_a',:'user_a','ACTIVE','MEMBER'),
       (:'org_a',:'workspace_a',:'user_b','ACTIVE','MEMBER'),
       (:'org_a',:'workspace_a',:'user_c','ACTIVE','MEMBER'),
       (:'org_b',:'workspace_b',:'user_b','ACTIVE','MEMBER');
SQL

token_a="$(login_user a "$email_a")"
token_b="$(login_user b "$email_b")"
token_c="$(login_user c "$email_c")"
token_d="$(login_user d "$email_d")"

# Assert the password-grant tokens carry the exact Auth user subjects and role.
assert_jwt_subject() {
  local label="$1" token="$2" expected_user="$3"
  local payload subject role
  local encoded
  encoded="$(cut -d. -f2 <<<"$token" | tr '_-' '/+')"
  case $((${#encoded} % 4)) in
    2) encoded+="==" ;;
    3) encoded+="=" ;;
    1) echo "$label JWT payload has invalid base64url length." >&2; exit 1 ;;
  esac
  payload="$(printf '%s' "$encoded" | base64 -d 2>/dev/null)"
  subject="$(jq -er '.sub' <<<"$payload")"
  role="$(jq -er '.role' <<<"$payload")"
  if [[ "$subject" != "$expected_user" || "$role" != "authenticated" ]]; then
    echo "$label JWT subject/role mismatch (sub=$subject role=$role)." >&2
    exit 1
  fi
}
assert_jwt_subject a "$token_a" "$user_a"
assert_jwt_subject b "$token_b" "$user_b"
assert_jwt_subject c "$token_c" "$user_c"
assert_jwt_subject d "$token_d" "$user_d"

# Temporary local-only diagnostic RPC proves PostgREST exposes auth.uid() as
# the JWT subject for each authenticated request. It is dropped at test end.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
CREATE OR REPLACE FUNCTION public.happy_local_jwt_subject_probe()
RETURNS uuid LANGUAGE sql STABLE SET search_path=pg_catalog
AS $probe$ SELECT auth.uid(); $probe$;
GRANT EXECUTE ON FUNCTION public.happy_local_jwt_subject_probe() TO authenticated;
NOTIFY pgrst, 'reload schema';
SQL
# Give PostgREST a bounded window to refresh its schema cache after DDL.
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  if curl --silent --show-error --fail "$API_URL/rest/v1/" \
    --header "apikey: $ANON_KEY" --header "Authorization: Bearer $ANON_KEY" \
    >/dev/null; then
    break
  fi
  sleep 1
done
# PostgREST may accept the schema-reload notification before its cache is
# refreshed. Retry this exact RPC for a bounded period; fail on any non-cache
# error and never treat a missing function as a successful auth probe.
probe_status="000"
for attempt in 1 2 3 4 5 6 7 8 9 10; do
  probe_status="$(curl -sS -o "$tmp_dir/a-auth-subject-result.json" -w '%{http_code}' \
    -X POST "$API_URL/rest/v1/rpc/happy_local_jwt_subject_probe" \
    -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" \
    -H 'Content-Type: application/json' --data '{}')"
  if [[ "$probe_status" =~ ^2 ]]; then break; fi
  if grep -Fq 'PGRST202' "$tmp_dir/a-auth-subject-result.json"; then
    sleep 1
  else
    echo "JWT subject RPC failed with HTTP $probe_status." >&2
    cat "$tmp_dir/a-auth-subject-result.json" >&2
    exit 1
  fi
done
if [[ ! "$probe_status" =~ ^2 ]]; then
  echo "PostgREST did not refresh the local JWT subject RPC schema cache." >&2
  cat "$tmp_dir/a-auth-subject-result.json" >&2
  exit 1
fi
[[ "$(jq -r '.' "$tmp_dir/a-auth-subject-result.json")" == "$user_a" ]] || {
  echo "PostgREST auth.uid() did not match user A's verified JWT subject." >&2
  cat "$tmp_dir/a-auth-subject-result.json" >&2
  exit 1
}

# Revoke C after issuing the JWT; live membership must override a valid token.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v user_c="$user_c" -v org_a="$org_a" <<'SQL'
UPDATE private.organization_memberships SET status='REVOKED'
WHERE organization_id=:'org_a' AND user_id=:'user_c';
SQL

scope_a="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" '{p_organization_id:$org,p_workspace_id:$ws}')"
scope_b="$(jq -cn --arg org "$org_b" --arg ws "$workspace_b" '{p_organization_id:$org,p_workspace_id:$ws}')"

# The authenticated tenant-context RPC must derive identity from auth.uid(),
# return only the exact active org/workspace membership, and reveal no row for
# cross-tenant or revoked selectors.
rpc a-context resolve_authenticated_tenant_context "$token_a" "$scope_a" success
jq -e --arg uid "$user_a" --arg org "$org_a" --arg ws "$workspace_a" '
  length == 1 and .[0].user_id == $uid
  and .[0].organization_id == $org and .[0].workspace_id == $ws
  and .[0].organization_role == "MEMBER" and .[0].workspace_role == "MEMBER"
' "$tmp_dir/a-context-result.json" >/dev/null || {
  echo "Authenticated tenant-context RPC returned an unexpected identity/scope." >&2
  cat "$tmp_dir/a-context-result.json" >&2
  exit 1
}
rpc a-cross-context resolve_authenticated_tenant_context "$token_a" "$scope_b" success
jq -e 'length == 0' "$tmp_dir/a-cross-context-result.json" >/dev/null || {
  echo "Cross-tenant selector unexpectedly returned a tenant context." >&2
  cat "$tmp_dir/a-cross-context-result.json" >&2
  exit 1
}
rpc c-revoked-context resolve_authenticated_tenant_context "$token_c" "$scope_a" success
jq -e 'length == 0' "$tmp_dir/c-revoked-context-result.json" >/dev/null || {
  echo "Revoked membership unexpectedly returned a tenant context." >&2
  cat "$tmp_dir/c-revoked-context-result.json" >&2
  exit 1
}

tenant_context_owner_audit="$(psql "$DB_URL" -XAt -F '|' -v ON_ERROR_STOP=1 -c "
SELECT
  pg_catalog.pg_get_userbyid(p.proowner),
  p.prosecdef::text,
  (SELECT rolcanlogin::text || ':' || rolsuper::text || ':' || rolbypassrls::text
     FROM pg_catalog.pg_roles WHERE rolname='happy_tenant_scope_rpc_owner'),
  has_function_privilege('authenticated','public.resolve_authenticated_tenant_context(uuid,uuid)','EXECUTE')::text,
  has_function_privilege('anon','public.resolve_authenticated_tenant_context(uuid,uuid)','EXECUTE')::text,
  has_function_privilege('service_role','public.resolve_authenticated_tenant_context(uuid,uuid)','EXECUTE')::text
FROM pg_catalog.pg_proc p
WHERE p.oid='public.resolve_authenticated_tenant_context(uuid,uuid)'::regprocedure
")"
expected_tenant_context_owner_audit="happy_tenant_scope_rpc_owner|true|false:false:false|true|false|false"
if [[ "$tenant_context_owner_audit" != "$expected_tenant_context_owner_audit" ]]; then
  echo "Tenant-context RPC owner/grant audit mismatch." >&2
  echo "Expected: $expected_tenant_context_owner_audit" >&2
  echo "Actual:   $tenant_context_owner_audit" >&2
  exit 1
fi

rpc a-active happy_has_active_tenant_scope "$token_a" "$scope_a" success
if ! jq -e 'select(. == true)' "$tmp_dir/a-active-result.json" >/dev/null; then
  echo "User A active-scope probe returned: $(cat "$tmp_dir/a-active-result.json")" >&2
  exit 1
fi
rpc b-active-other-scope happy_has_active_tenant_scope "$token_b" "$scope_b" success
if ! jq -e 'select(. == true)' "$tmp_dir/b-active-other-scope-result.json" >/dev/null; then
  echo "User B active-scope probe returned: $(cat "$tmp_dir/b-active-other-scope-result.json")" >&2
  exit 1
fi
rpc c-revoked-scope happy_has_active_tenant_scope "$token_c" "$scope_a" success
jq -e '. == false' "$tmp_dir/c-revoked-scope-result.json" >/dev/null

create_a="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" --arg id "$record_a" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_entity_type:"PROJECT",p_record_id:$id,p_data:{id:$id,owner:"user-a"}}')"
rpc a-create happy_create_tenant_record "$token_a" "$create_a" success
jq -e --arg uid "$user_a" '(.user_id // .[0].user_id) == $uid' "$tmp_dir/a-create-result.json" >/dev/null

records_url="$API_URL/rest/v1/happy_tenant_records?select=user_id,record_id,version&organization_id=eq.$org_a&workspace_id=eq.$workspace_a&record_id=eq.$record_a"
a_rows="$(curl -fsS -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" "$records_url")"
[[ "$(jq 'length' <<<"$a_rows")" == "1" ]] || { echo "Owner JWT could not read its own record." >&2; exit 1; }
b_rows="$(curl -fsS -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_b" "$records_url")"
[[ "$(jq 'length' <<<"$b_rows")" == "0" ]] || { echo "Same-tenant user read another user's row." >&2; exit 1; }

update_b="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" --arg id "$record_a" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_entity_type:"PROJECT",p_record_id:$id,p_expected_version:1,p_data:{id:$id,owner:"user-b"}}')"
rpc b-update-a-row-denied happy_update_tenant_record "$token_b" "$update_b" RECORD_NOT_FOUND

cross_create="$(jq -cn --arg org "$org_b" --arg ws "$workspace_b" --arg id "${record_a}-cross" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_entity_type:"PROJECT",p_record_id:$id,p_data:{id:$id}}')"
rpc a-cross-tenant-denied happy_create_tenant_record "$token_a" "$cross_create" TENANT_SCOPE_DENIED

revoked_create="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" --arg id "${record_a}-revoked" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_entity_type:"PROJECT",p_record_id:$id,p_data:{id:$id}}')"
rpc c-revoked-create-denied happy_create_tenant_record "$token_c" "$revoked_create" TENANT_SCOPE_DENIED

# Direct authenticated INSERT cannot bypass the reviewed create RPC or spoof user_id.
direct_payload="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" --arg uid "$user_b" --arg id "${record_a}-spoof" \
  '{organization_id:$org,workspace_id:$ws,user_id:$uid,entity_type:"PROJECT",record_id:$id,version:1,data:{id:$id}}')"
direct_status="$(curl -sS -o "$tmp_dir/direct-write.json" -w '%{http_code}' -X POST "$API_URL/rest/v1/happy_tenant_records" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" -H 'Content-Type: application/json' --data "$direct_payload")"
if [[ "$direct_status" =~ ^2 ]]; then echo "Direct authenticated INSERT unexpectedly succeeded." >&2; exit 1; fi

# An anon-key-only request must not disclose the authenticated user's row.
anon_status="$(curl -sS -o "$tmp_dir/anon-read.json" -w '%{http_code}' \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $ANON_KEY" "$records_url")"
if grep -Fq "$record_a" "$tmp_dir/anon-read.json"; then
  echo "Anonymous request disclosed a tenant record (HTTP $anon_status)." >&2; cat "$tmp_dir/anon-read.json" >&2; exit 1
fi


# Exercise the generated founder-decision owner boundary with real Auth JWTs.
# User A is the requester; user B is elevated only within this disposable fixture.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_a="$user_a" -v user_b="$user_b" -v org_a="$org_a" -v workspace_a="$workspace_a" <<'SQL'
UPDATE private.organization_memberships
   SET role='FOUNDER'
 WHERE organization_id=:'org_a' AND user_id=:'user_b' AND status='ACTIVE';
UPDATE private.workspace_memberships
   SET role='OWNER'
 WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
   AND user_id=:'user_b' AND status='ACTIVE';

INSERT INTO public.happy_tenant_records
  (organization_id,workspace_id,user_id,entity_type,record_id,version,data)
VALUES
  (:'org_a',:'workspace_a',:'user_a','MISSION','jwt-founder-mission',1,
   '{"id":"jwt-founder-mission","status":"READY","taskIds":["jwt-founder-task"]}'::jsonb),
  (:'org_a',:'workspace_a',:'user_a','TASK','jwt-founder-task',1,
   '{"id":"jwt-founder-task","missionId":"jwt-founder-mission","status":"READY"}'::jsonb);
SQL

# Verify the exact function owners and EXECUTE surface, not just the RPC result.
decision_owner_audit="$(psql "$DB_URL" -XAt -F '|' -v ON_ERROR_STOP=1 -c "
SELECT
  (SELECT rolcanlogin::text || ':' || rolinherit::text || ':' || rolsuper::text || ':' || rolbypassrls::text
     FROM pg_catalog.pg_roles WHERE rolname='happy_execution_request_decision_rpc_owner'),
  pg_catalog.pg_get_userbyid(p.proowner),
  pg_catalog.pg_get_userbyid(h.proowner),
  has_function_privilege('authenticated','public.decide_authenticated_execution_request(text,text,text)','EXECUTE')::text,
  has_function_privilege('anon','public.decide_authenticated_execution_request(text,text,text)','EXECUTE')::text,
  has_function_privilege('service_role','public.decide_authenticated_execution_request(text,text,text)','EXECUTE')::text,
  has_function_privilege('authenticated','private.happy_is_active_founder_approval_scope(uuid,uuid)','EXECUTE')::text
FROM pg_catalog.pg_proc p
JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
JOIN pg_catalog.pg_proc h ON h.oid='private.happy_is_active_founder_approval_scope(uuid,uuid)'::regprocedure
WHERE n.nspname='public' AND p.oid='public.decide_authenticated_execution_request(text,text,text)'::regprocedure
")"
expected_owner_audit="false:false:false:false|happy_execution_request_decision_rpc_owner|happy_execution_request_decision_rpc_owner|true|false|false|false"
if [[ "$decision_owner_audit" != "$expected_owner_audit" ]]; then
  echo "Founder decision owner/grant audit mismatch." >&2
  echo "Expected: $expected_owner_audit" >&2
  echo "Actual:   $decision_owner_audit" >&2
  exit 1
fi

request_payload="$(jq -cn --arg req "jwt-founder-request-${run_suffix}" \
  --arg task "jwt-founder-task" --arg mission "jwt-founder-mission" \
  --arg org "$org_a" --arg ws "$workspace_a" --arg idem "jwt-founder-idem-${run_suffix}" \
  '{p_request_id:$req,p_task_id:$task,p_mission_id:$mission,p_organization_id:$org,p_workspace_id:$ws,p_capability:"FILE",p_action:"READ",p_input:{path:"README.md"},p_target_reference:null,p_idempotency_key:$idem}')"
request_status="$(curl -sS -o "$tmp_dir/founder-create.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/create_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" \
  -H 'Content-Type: application/json' --data "$request_payload")"
if [[ ! "$request_status" =~ ^2 ]] || ! jq -e '.[0].status == "WAITING_APPROVAL" and .[0].approval_status == "PENDING" and .[0].required_approval_role == "FOUNDER" and .[0].risk == "HIGH"' "$tmp_dir/founder-create.json" >/dev/null; then
  echo "Authenticated request did not persist as pending founder approval (HTTP $request_status)." >&2
  cat "$tmp_dir/founder-create.json" >&2
  exit 1
fi
founder_request_id="$(jq -er '.[0].request_id' "$tmp_dir/founder-create.json")"
decision_payload="$(jq -cn --arg req "$founder_request_id" '{p_request_id:$req,p_decision:"APPROVED",p_reason:"Verified local JWT founder approval"}')"

# The requester cannot approve their own request, even with a valid JWT.
self_decision_status="$(curl -sS -o "$tmp_dir/founder-self-decision.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/decide_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" \
  -H 'Content-Type: application/json' --data "$decision_payload")"
if [[ ! "$self_decision_status" =~ ^2 ]] || ! jq -e '. == false' "$tmp_dir/founder-self-decision.json" >/dev/null; then
  echo "Requester self-approval was not denied (HTTP $self_decision_status)." >&2
  cat "$tmp_dir/founder-self-decision.json" >&2
  exit 1
fi

# The active founder/owner in the same tenant can decide the exact request.
founder_decision_status="$(curl -sS -o "$tmp_dir/founder-decision.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/decide_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_b" \
  -H 'Content-Type: application/json' --data "$decision_payload")"
if [[ ! "$founder_decision_status" =~ ^2 ]] || ! jq -e '. == true' "$tmp_dir/founder-decision.json" >/dev/null; then
  echo "Active founder decision failed (HTTP $founder_decision_status)." >&2
  cat "$tmp_dir/founder-decision.json" >&2
  exit 1
fi

resolve_payload="$(jq -cn --arg req "$founder_request_id" '{p_request_id:$req}')"
resolve_status="$(curl -sS -o "$tmp_dir/founder-resolve.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/resolve_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" \
  -H 'Content-Type: application/json' --data "$resolve_payload")"
if [[ ! "$resolve_status" =~ ^2 ]] || ! jq -e '.[0].status == "READY" and .[0].approval_status == "APPROVED" and .[0].required_approval_role == "FOUNDER"' "$tmp_dir/founder-resolve.json" >/dev/null; then
  echo "Requester could not resolve the approved immutable request (HTTP $resolve_status)." >&2
  cat "$tmp_dir/founder-resolve.json" >&2
  exit 1
fi

# The decision is one-shot and its append-only evidence records the JWT actor.
replay_status="$(curl -sS -o "$tmp_dir/founder-replay.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/decide_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_b" \
  -H 'Content-Type: application/json' --data "$decision_payload")"
if [[ ! "$replay_status" =~ ^2 ]] || ! jq -e '. == false' "$tmp_dir/founder-replay.json" >/dev/null; then
  echo "Founder decision replay was not denied (HTTP $replay_status)." >&2
  cat "$tmp_dir/founder-replay.json" >&2
  exit 1
fi
event_actor="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v request_id="$founder_request_id" <<'SQL'
SELECT actor_user_id::text || ':' || decision
FROM private.execution_request_approval_events
WHERE request_id=:'request_id';
SQL
)"
[[ "$event_actor" == "$user_b:APPROVED" ]] || {
  echo "Founder approval event actor/decision mismatch: $event_actor" >&2
  exit 1
}

# Exercise the canonical FILE grant lifecycle with real, signed Supabase Auth JWTs.
# User A creates/executes; distinct active founder User B decides; every RPC is
# sent through PostgREST with that user's short-lived access token.
file_request_id="jwt-file-request-${run_suffix}"
file_request_payload="$(jq -cn --arg req "$file_request_id" --arg task "jwt-founder-task" \
  --arg mission "jwt-founder-mission" --arg org "$org_a" --arg ws "$workspace_a" \
  --arg idem "jwt-file-idem-${run_suffix}" \
  '{p_request_id:$req,p_task_id:$task,p_mission_id:$mission,p_organization_id:$org,p_workspace_id:$ws,
    p_capability:"FILE",p_action:"CREATE",
    p_input:{operation:"CREATE",path:"docs/jwt-file.txt",content:"real jwt file grant"},
    p_target_reference:{token:"docs/jwt-file.txt",entityType:"FILE",entityId:"jwt-file-entity",confidence:"HIGH",source:"ACTIVE_CONTEXT"},
    p_idempotency_key:$idem}')"
rpc file-request-create create_authenticated_execution_request "$token_a" "$file_request_payload" success
jq -e '.[0].status == "WAITING_APPROVAL" and .[0].approval_status == "PENDING"' \
  "$tmp_dir/file-request-create-result.json" >/dev/null || {
  echo "FILE execution request was not persisted as pending." >&2
  cat "$tmp_dir/file-request-create-result.json" >&2
  exit 1
}
file_request_id="$(jq -er '.[0].request_id' "$tmp_dir/file-request-create-result.json")"
file_request_decision="$(jq -cn --arg req "$file_request_id" \
  '{p_request_id:$req,p_decision:"APPROVED",p_reason:"Real JWT founder approval for FILE request"}')"
rpc file-request-founder-approve decide_authenticated_execution_request "$token_b" "$file_request_decision" success
jq -e '. == true' "$tmp_dir/file-request-founder-approve-result.json" >/dev/null

file_grant_create_payload="$(jq -cn --arg req "$file_request_id" '{p_request_id:$req,p_ttl_seconds:900}')"
rpc file-grant-create create_authenticated_file_mutation_approval_grant "$token_a" "$file_grant_create_payload" success
jq -e '.[0].status == "PENDING" and (.[0].operation_digest | test("^[0-9a-f]{64}$"))' \
  "$tmp_dir/file-grant-create-result.json" >/dev/null || {
  echo "Authenticated FILE grant was not created with a V2 operation digest." >&2
  cat "$tmp_dir/file-grant-create-result.json" >&2
  exit 1
}
file_grant_id="$(jq -er '.[0].grant_id' "$tmp_dir/file-grant-create-result.json")"
file_operation_digest="$(jq -er '.[0].operation_digest' "$tmp_dir/file-grant-create-result.json")"
rpc file-grant-create-retry create_authenticated_file_mutation_approval_grant "$token_a" "$file_grant_create_payload" success
jq -e --arg id "$file_grant_id" --arg digest "$file_operation_digest" \
  '.[0].grant_id == $id and .[0].operation_digest == $digest and .[0].status == "PENDING"' \
  "$tmp_dir/file-grant-create-retry-result.json" >/dev/null || {
  echo "FILE grant creation retry did not return the same persisted grant." >&2
  cat "$tmp_dir/file-grant-create-retry-result.json" >&2
  exit 1
}
file_grant_decision="$(jq -cn --arg id "$file_grant_id" \
  '{p_grant_id:$id,p_decision:"APPROVED",p_reason:"Real JWT founder approval for exact FILE operation"}')"

rpc file-grant-self-approval decide_authenticated_file_mutation_approval_grant "$token_a" "$file_grant_decision" success
jq -e '. == false' "$tmp_dir/file-grant-self-approval-result.json" >/dev/null || {
  echo "FILE grant requester self-approval was not denied." >&2
  cat "$tmp_dir/file-grant-self-approval-result.json" >&2
  exit 1
}
rpc file-grant-founder-approve decide_authenticated_file_mutation_approval_grant "$token_b" "$file_grant_decision" success
jq -e '. == true' "$tmp_dir/file-grant-founder-approve-result.json" >/dev/null || {
  echo "Distinct founder could not approve FILE grant." >&2
  cat "$tmp_dir/file-grant-founder-approve-result.json" >&2
  exit 1
}

file_lookup_payload="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" \
  --arg req "$file_request_id" --arg task "jwt-founder-task" --arg mission "jwt-founder-mission" \
  --arg requester "$user_a" --arg target "jwt-file-entity" --arg digest "$file_operation_digest" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_request_id:$req,p_task_id:$task,p_mission_id:$mission,
    p_requester_user_id:$requester,p_target_entity_id:$target,p_operation:"CREATE",
    p_source_path:"docs/jwt-file.txt",p_destination_path:null,p_operation_digest:$digest}')"
rpc file-grant-lookup resolve_authenticated_file_mutation_approval_grant "$token_a" "$file_lookup_payload" success
jq -e --arg gid "$file_grant_id" --arg approver "$user_b" --arg digest "$file_operation_digest" \
  'length == 1 and .[0].grant_id == $gid and .[0].approver_user_id == $approver
   and .[0].operation_digest == $digest and .[0].status == "APPROVED"' \
  "$tmp_dir/file-grant-lookup-result.json" >/dev/null || {
  echo "Executor-bound FILE grant lookup returned an unexpected row." >&2
  cat "$tmp_dir/file-grant-lookup-result.json" >&2
  exit 1
}
file_approver_payload="$(jq -cn --arg id "$file_grant_id" --arg org "$org_a" --arg ws "$workspace_a" \
  '{p_grant_id:$id,p_organization_id:$org,p_workspace_id:$ws}')"
rpc file-grant-approver-membership resolve_authenticated_file_mutation_approver_membership "$token_a" "$file_approver_payload" success
jq -e --arg approver "$user_b" \
  'length == 1 and .[0].approver_user_id == $approver and .[0].organization_role == "FOUNDER"' \
  "$tmp_dir/file-grant-approver-membership-result.json" >/dev/null || {
  echo "Persisted FILE approver membership was not independently verified." >&2
  cat "$tmp_dir/file-grant-approver-membership-result.json" >&2
  exit 1
}

file_consume_payload="$(jq -cn --arg id "$file_grant_id" --arg org "$org_a" --arg ws "$workspace_a" \
  --arg req "$file_request_id" --arg task "jwt-founder-task" --arg mission "jwt-founder-mission" \
  --arg target "jwt-file-entity" --arg digest "$file_operation_digest" \
  '{p_grant_id:$id,p_organization_id:$org,p_workspace_id:$ws,p_request_id:$req,
    p_task_id:$task,p_mission_id:$mission,p_target_entity_id:$target,p_operation:"CREATE",
    p_source_path:"docs/jwt-file.txt",p_destination_path:null,p_operation_digest:$digest}')"
rpc file-grant-consume consume_file_mutation_approval_grant "$token_a" "$file_consume_payload" success
jq -e '. == true' "$tmp_dir/file-grant-consume-result.json" >/dev/null || {
  echo "Exact authenticated FILE grant consumption failed." >&2
  cat "$tmp_dir/file-grant-consume-result.json" >&2
  exit 1
}
rpc file-grant-consume-replay consume_file_mutation_approval_grant "$token_a" "$file_consume_payload" success
jq -e '. == false' "$tmp_dir/file-grant-consume-replay-result.json" >/dev/null || {
  echo "Consumed FILE grant replay was not denied." >&2
  cat "$tmp_dir/file-grant-consume-replay-result.json" >&2
  exit 1
}

# A pending grant can be revoked by its persisted executor, but not by an anon
# or unrelated authenticated principal.
file_revoke_request_id="jwt-file-revoke-request-${run_suffix}"
file_revoke_request_payload="$(jq -cn --arg req "$file_revoke_request_id" --arg task "jwt-founder-task" \
  --arg mission "jwt-founder-mission" --arg org "$org_a" --arg ws "$workspace_a" \
  --arg idem "jwt-file-revoke-idem-${run_suffix}" \
  '{p_request_id:$req,p_task_id:$task,p_mission_id:$mission,p_organization_id:$org,p_workspace_id:$ws,
    p_capability:"FILE",p_action:"DELETE",p_input:{operation:"DELETE",path:"docs/jwt-old.txt"},
    p_target_reference:{token:"docs/jwt-old.txt",entityType:"FILE",entityId:"jwt-file-entity-revoke",confidence:"HIGH",source:"ACTIVE_CONTEXT"},
    p_idempotency_key:$idem}')"
rpc file-revoke-request-create create_authenticated_execution_request "$token_a" "$file_revoke_request_payload" success
file_revoke_request_id="$(jq -er '.[0].request_id' "$tmp_dir/file-revoke-request-create-result.json")"
file_revoke_decision="$(jq -cn --arg req "$file_revoke_request_id" \
  '{p_request_id:$req,p_decision:"APPROVED",p_reason:"Approve revoke test execution request"}')"
rpc file-revoke-request-approve decide_authenticated_execution_request "$token_b" "$file_revoke_decision" success
file_revoke_grant_payload="$(jq -cn --arg req "$file_revoke_request_id" '{p_request_id:$req,p_ttl_seconds:900}')"
rpc file-revoke-grant-create create_authenticated_file_mutation_approval_grant "$token_a" "$file_revoke_grant_payload" success
file_revoke_grant_id="$(jq -er '.[0].grant_id' "$tmp_dir/file-revoke-grant-create-result.json")"
file_revoke_payload="$(jq -cn --arg id "$file_revoke_grant_id" \
  '{p_grant_id:$id,p_reason:"Executor revoked pending grant"}')"
rpc file-grant-revoke revoke_authenticated_file_mutation_approval_grant "$token_a" "$file_revoke_payload" success
jq -e '. == true' "$tmp_dir/file-grant-revoke-result.json" >/dev/null || {
  echo "Executor could not revoke its pending FILE grant." >&2
  cat "$tmp_dir/file-grant-revoke-result.json" >&2
  exit 1
}

# Keep a separately approved, unconsumed grant to prove a still-valid founder
# JWT loses approver authority immediately after membership revocation.
file_revoked_approver_request_id="jwt-file-revoked-approver-${run_suffix}"
file_revoked_approver_request_payload="$(jq -cn --arg req "$file_revoked_approver_request_id" --arg task "jwt-founder-task" \
  --arg mission "jwt-founder-mission" --arg org "$org_a" --arg ws "$workspace_a" \
  --arg idem "jwt-file-revoked-approver-idem-${run_suffix}" \
  '{p_request_id:$req,p_task_id:$task,p_mission_id:$mission,p_organization_id:$org,p_workspace_id:$ws,
    p_capability:"FILE",p_action:"MODIFY",p_input:{operation:"MODIFY",path:"docs/jwt-existing.txt",content:"updated"},
    p_target_reference:{token:"docs/jwt-existing.txt",entityType:"FILE",entityId:"jwt-file-entity-revoked-approver",confidence:"HIGH",source:"ACTIVE_CONTEXT"},
    p_idempotency_key:$idem}')"
rpc file-revoked-approver-request-create create_authenticated_execution_request "$token_a" "$file_revoked_approver_request_payload" success
file_revoked_approver_request_id="$(jq -er '.[0].request_id' "$tmp_dir/file-revoked-approver-request-create-result.json")"
file_revoked_approver_decision="$(jq -cn --arg req "$file_revoked_approver_request_id" \
  '{p_request_id:$req,p_decision:"APPROVED",p_reason:"Approve revoked-approver test request"}')"
rpc file-revoked-approver-request-approve decide_authenticated_execution_request "$token_b" "$file_revoked_approver_decision" success
file_revoked_approver_grant_payload="$(jq -cn --arg req "$file_revoked_approver_request_id" '{p_request_id:$req,p_ttl_seconds:900}')"
rpc file-revoked-approver-grant-create create_authenticated_file_mutation_approval_grant "$token_a" "$file_revoked_approver_grant_payload" success
file_revoked_approver_grant_id="$(jq -er '.[0].grant_id' "$tmp_dir/file-revoked-approver-grant-create-result.json")"
file_revoked_approver_digest="$(jq -er '.[0].operation_digest' "$tmp_dir/file-revoked-approver-grant-create-result.json")"
file_revoked_approver_grant_decision="$(jq -cn --arg id "$file_revoked_approver_grant_id" \
  '{p_grant_id:$id,p_decision:"APPROVED",p_reason:"Founder approves before membership revocation"}')"
rpc file-revoked-approver-grant-approve decide_authenticated_file_mutation_approval_grant "$token_b" "$file_revoked_approver_grant_decision" success
jq -e '. == true' "$tmp_dir/file-revoked-approver-grant-approve-result.json" >/dev/null

# A still-valid JWT loses founder authority immediately after membership revocation.
revoked_request_payload="$(jq -cn --arg req "jwt-founder-revoked-${run_suffix}" \
  --arg task "jwt-founder-task" --arg mission "jwt-founder-mission" \
  --arg org "$org_a" --arg ws "$workspace_a" --arg idem "jwt-founder-revoked-idem-${run_suffix}" \
  '{p_request_id:$req,p_task_id:$task,p_mission_id:$mission,p_organization_id:$org,p_workspace_id:$ws,p_capability:"FILE",p_action:"READ",p_input:{path:"README.md"},p_target_reference:null,p_idempotency_key:$idem}')"
revoked_create_status="$(curl -sS -o "$tmp_dir/founder-revoked-create.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/create_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_a" \
  -H 'Content-Type: application/json' --data "$revoked_request_payload")"
if [[ ! "$revoked_create_status" =~ ^2 ]] || ! jq -e '.[0].status == "WAITING_APPROVAL"' "$tmp_dir/founder-revoked-create.json" >/dev/null; then
  echo "Second founder request could not be created for revocation test." >&2
  cat "$tmp_dir/founder-revoked-create.json" >&2
  exit 1
fi
revoked_request_id="$(jq -er '.[0].request_id' "$tmp_dir/founder-revoked-create.json")"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v user_b="$user_b" -v org_a="$org_a" -v workspace_a="$workspace_a" -v org_b="$org_b" -v workspace_b="$workspace_b" <<'SQL'
UPDATE private.organization_memberships SET status='REVOKED'
 WHERE user_id=:'user_b' AND organization_id IN (:'org_a', :'org_b');
UPDATE private.workspace_memberships SET status='REVOKED'
 WHERE user_id=:'user_b'
   AND (organization_id,workspace_id) IN ((:'org_a', :'workspace_a'), (:'org_b', :'workspace_b'));
SQL
file_revoked_approver_membership_payload="$(jq -cn --arg id "$file_revoked_approver_grant_id" \
  --arg org "$org_a" --arg ws "$workspace_a" \
  '{p_grant_id:$id,p_organization_id:$org,p_workspace_id:$ws}')"
rpc file-revoked-approver-membership resolve_authenticated_file_mutation_approver_membership "$token_a" "$file_revoked_approver_membership_payload" success
jq -e 'length == 0' "$tmp_dir/file-revoked-approver-membership-result.json" >/dev/null || {
  echo "Revoked founder membership remained visible to FILE grant authorizer." >&2
  cat "$tmp_dir/file-revoked-approver-membership-result.json" >&2
  exit 1
}
file_revoked_approver_consume_payload="$(jq -cn --arg id "$file_revoked_approver_grant_id" \
  --arg req "$file_revoked_approver_request_id" --arg digest "$file_revoked_approver_digest" \
  --arg org "$org_a" --arg ws "$workspace_a" \
  '{p_grant_id:$id,p_organization_id:$org,p_workspace_id:$ws,p_request_id:$req,
    p_task_id:"jwt-founder-task",p_mission_id:"jwt-founder-mission",
    p_target_entity_id:"jwt-file-entity-revoked-approver",p_operation:"MODIFY",
    p_source_path:"docs/jwt-existing.txt",p_destination_path:null,p_operation_digest:$digest}')"
rpc file-revoked-approver-consume-denied consume_file_mutation_approval_grant "$token_a" "$file_revoked_approver_consume_payload" success
jq -e '. == false' "$tmp_dir/file-revoked-approver-consume-denied-result.json" >/dev/null || {
  echo "FILE grant remained consumable after approver membership revocation." >&2
  cat "$tmp_dir/file-revoked-approver-consume-denied-result.json" >&2
  exit 1
}

revoked_decision_payload="$(jq -cn --arg req "$revoked_request_id" '{p_request_id:$req,p_decision:"APPROVED",p_reason:"This JWT must not survive membership revocation"}')"
revoked_decision_status="$(curl -sS -o "$tmp_dir/founder-revoked-decision.json" -w '%{http_code}' \
  -X POST "$API_URL/rest/v1/rpc/decide_authenticated_execution_request" \
  -H "apikey: $ANON_KEY" -H "Authorization: Bearer $token_b" \
  -H 'Content-Type: application/json' --data "$revoked_decision_payload")"
if [[ ! "$revoked_decision_status" =~ ^2 ]] || ! jq -e '. == false' "$tmp_dir/founder-revoked-decision.json" >/dev/null; then
  echo "Revoked founder retained decision authority (HTTP $revoked_decision_status)." >&2
  cat "$tmp_dir/founder-revoked-decision.json" >&2
  exit 1
fi

echo "PASS: founder decision RPC uses a NOLOGIN/NOBYPASSRLS owner and authenticated-only EXECUTE."
echo "PASS: real requester/founder JWTs enforce execution approval and the canonical FILE grant create/approve/lookup/consume/revoke lifecycle, including live approver-membership revocation."

psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
DROP FUNCTION public.happy_local_jwt_subject_probe();
SQL

echo "PASS: real local Supabase Auth JWTs enforced subject, tenant, workspace, row-owner, and live-membership boundaries."
# A user whose memberships were revoked cannot evade that decision by
# creating a fresh organization through the first-tenant bootstrap RPC.
revoked_bootstrap_payload="$(jq -cn --arg org "Attempted bypass organization" --arg ws "Attempted bypass workspace" \
  '{p_organization_name:$org,p_workspace_name:$ws}')"
rpc "bootstrap-b-revoked" "happy_bootstrap_first_tenant" "$token_b" "$revoked_bootstrap_payload" "TENANT_BOOTSTRAP_NOT_ALLOWED"
echo "PASS: revoked memberships cannot be bypassed by creating a new tenant."

# An existing active member can open their current scope without supplying
# tenant IDs or display names; the RPC returns the active membership unchanged.
rpc "bootstrap-a-open" "happy_bootstrap_first_tenant" "$token_a" '{"p_organization_name":null,"p_workspace_name":null}' success
jq -e '.[0].created == false and .[0].organization_role == "MEMBER"' "$tmp_dir/bootstrap-a-open-result.json" >/dev/null || {
  echo "Existing active member could not open the current workspace." >&2
  cat "$tmp_dir/bootstrap-a-open-result.json" >&2
  exit 1
}
echo "PASS: existing active members can open their scope without tenant IDs or renaming."


# A brand-new authenticated user can create exactly one canonical first tenant.
# The RPC derives auth.uid(); the client supplies names only, never user/tenant IDs.
bootstrap_payload="$(jq -cn --arg org "HAPPY JWT Bootstrap ${run_suffix}" --arg ws "Founder Workspace" \
  '{p_organization_name:$org,p_workspace_name:$ws}')"
rpc "bootstrap-d" "happy_bootstrap_first_tenant" "$token_d" "$bootstrap_payload" success
jq -e --arg expected_org "HAPPY JWT Bootstrap ${run_suffix}" '.[0].created == true and .[0].organization_role == "FOUNDER" and .[0].workspace_role == "OWNER" and .[0].organization_name == $expected_org and .[0].workspace_name == "Founder Workspace"' \
  "$tmp_dir/bootstrap-d-result.json" >/dev/null || {
  echo "First-tenant bootstrap did not create a founder-owned workspace." >&2
  cat "$tmp_dir/bootstrap-d-result.json" >&2
  exit 1
}
bootstrap_org="$(jq -er '.[0].organization_id' "$tmp_dir/bootstrap-d-result.json")"
bootstrap_workspace="$(jq -er '.[0].workspace_id' "$tmp_dir/bootstrap-d-result.json")"

# Repeated invocation is idempotent: it returns the existing active scope and
# cannot create another organization or replace the original display names.
repeat_payload="$(jq -cn --arg org "Ignored replacement name" --arg ws "Ignored replacement workspace" \
  '{p_organization_name:$org,p_workspace_name:$ws}')"
rpc "bootstrap-d-repeat" "happy_bootstrap_first_tenant" "$token_d" "$repeat_payload" success
jq -e --arg org "$bootstrap_org" --arg ws "$bootstrap_workspace" \
  --arg expected_org "HAPPY JWT Bootstrap ${run_suffix}" '.[0].created == false and .[0].organization_id == $org and .[0].workspace_id == $ws and .[0].organization_name == $expected_org and .[0].workspace_name == "Founder Workspace"' \
  "$tmp_dir/bootstrap-d-repeat-result.json" >/dev/null || {
  echo "First-tenant bootstrap was not idempotent." >&2
  cat "$tmp_dir/bootstrap-d-repeat-result.json" >&2
  exit 1
}

# Founder discovery is auth.uid-bound and returns display names only for the
# caller's active FOUNDER memberships. Existing MEMBERs see an empty list.
rpc "founder-list-d" "list_authenticated_founder_tenants" "$token_d" '{}' success
jq -e --arg org "$bootstrap_org" --arg ws "$bootstrap_workspace" \
  --arg expected_org "HAPPY JWT Bootstrap ${run_suffix}" 'length == 1 and .[0].organization_id == $org and .[0].workspace_id == $ws and .[0].organization_role == "FOUNDER" and .[0].workspace_role == "OWNER" and .[0].organization_name == $expected_org and .[0].workspace_name == "Founder Workspace"' \
  "$tmp_dir/founder-list-d-result.json" >/dev/null || {
  echo "Founder scope discovery returned an invalid scope." >&2
  cat "$tmp_dir/founder-list-d-result.json" >&2
  exit 1
}
rpc "founder-list-a" "list_authenticated_founder_tenants" "$token_a" '{}' success
jq -e 'length == 0' "$tmp_dir/founder-list-a-result.json" >/dev/null || {
  echo "Non-founder MEMBER received founder scope discovery." >&2
  cat "$tmp_dir/founder-list-a-result.json" >&2
  exit 1
}

bootstrap_counts="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v user_d="$user_d" <<'SQL'
SELECT
  (SELECT count(*) FROM private.organization_memberships WHERE user_id=:'user_d')
  || ':' ||
  (SELECT count(*) FROM private.workspace_memberships WHERE user_id=:'user_d');
SQL
)"
[[ "$bootstrap_counts" == "1:1" ]] || {
  echo "Bootstrap created unexpected membership counts: $bootstrap_counts" >&2
  exit 1
}
echo "PASS: auth.uid-bound first-tenant bootstrap is idempotent and creates only FOUNDER/OWNER memberships."
echo "PASS: founder tenant discovery returns only active FOUNDER scopes for the current JWT."

echo "PASS: cross-tenant create, cross-user read/update, revoked membership, direct INSERT, and anonymous read probes denied."
