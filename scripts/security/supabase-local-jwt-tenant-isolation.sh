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
   '{"id":"jwt-founder-task","missionId":"jwt-founder-mission","status":"READY","action":"READ"}'::jsonb);
SQL

# Mission-level approval is tenant-wide: a FOUNDER/OWNER can approve a
# mission created by another active workspace member. A member cannot list or
# decide approvals, and cross-tenant selectors never disclose another inbox.
# Promote the separate test principal to the exact founder/owner role
# required by the approval RPC. Earlier tenant-context tests intentionally
# exercised this principal as a regular member.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v user_b="$user_b" -v org_a="$org_a" -v workspace_a="$workspace_a" <<'SQL'
UPDATE private.organization_memberships
   SET role='FOUNDER'
 WHERE organization_id=:'org_a' AND user_id=:'user_b' AND status='ACTIVE';
UPDATE private.workspace_memberships
   SET role='OWNER'
 WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
   AND user_id=:'user_b' AND status='ACTIVE';
SQL

mission_id="jwt-member-mission-${run_suffix}"
task_id="jwt-member-task-${run_suffix}"
execution_mission_id="jwt-execution-mission-${run_suffix}"
execution_task_id="jwt-execution-task-${run_suffix}"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_a="$user_a" -v org_a="$org_a" -v workspace_a="$workspace_a" \
  -v mission_id="$mission_id" -v task_id="$task_id" <<'SQL'
INSERT INTO public.happy_tenant_records
  (organization_id,workspace_id,user_id,entity_type,record_id,version,data)
VALUES
  (:'org_a',:'workspace_a',:'user_a','MISSION',:'mission_id',1,
   jsonb_build_object('id',:'mission_id','goal','Member-created task','status','WAITING_APPROVAL',
     'taskIds',jsonb_build_array(:'task_id'),'completedTaskIds','[]'::jsonb,
     'failedTaskIds','[]'::jsonb,'blockedTaskIds','[]'::jsonb,'progressPercent',0,
     'approvalReason','Risky action requires founder approval')),
  (:'org_a',:'workspace_a',:'user_a','TASK',:'task_id',1,
   jsonb_build_object('id',:'task_id','missionId',:'mission_id','status','PENDING',
     'executionCapability','FILE','executionInput',jsonb_build_object('path','README.md'),
     'dependencyIds','[]'::jsonb,'dependentTaskIds','[]'::jsonb));
SQL
# A separate READY mission/task pair backs the execution-request RPC tests.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v user_a="$user_a" -v org_a="$org_a" -v workspace_a="$workspace_a" \
  -v mission_id="$execution_mission_id" -v task_id="$execution_task_id" <<'SQL'
INSERT INTO public.happy_tenant_records
  (organization_id,workspace_id,user_id,entity_type,record_id,version,data)
VALUES
  (:'org_a',:'workspace_a',:'user_a','MISSION',:'mission_id',1,
    jsonb_build_object('id',:'mission_id','goal','Execution request fixture','status','READY',
      'taskIds',jsonb_build_array(:'task_id'))),
  (:'org_a',:'workspace_a',:'user_a','TASK',:'task_id',1,
    jsonb_build_object('id',:'task_id','missionId',:'mission_id','status','READY','action','READ',
      'executionCapability','FILE','executionInput',jsonb_build_object('path','README.md')));
SQL
list_payload="$scope_a"
# User C remains a distinct active MEMBER throughout the founder approval
# fixture. User A is reused by earlier tenant/ownership probes and must not be
# used as the negative approval principal after those fixtures mutate roles.
rpc "mission-member-list-denied" list_authenticated_mission_approvals "$token_c" "$list_payload" MISSION_APPROVAL_NOT_AUTHORIZED
rpc "mission-cross-tenant-list-denied" list_authenticated_mission_approvals "$token_b" "$scope_b" MISSION_APPROVAL_NOT_AUTHORIZED
rpc "mission-founder-list" list_authenticated_mission_approvals "$token_b" "$scope_a" success
jq -e --arg mission "$mission_id" '(.approvals // .missions) as $items | ($items | length) == 1 and $items[0].missionId == $mission and ($items[0].missionVersion // $items[0].version) == 1 and ($items[0].status // $items[0].mission.status) == "WAITING_APPROVAL"' \
  "$tmp_dir/mission-founder-list-result.json" >/dev/null || {
  echo "Founder inbox did not include a different member's pending mission." >&2
  cat "$tmp_dir/mission-founder-list-result.json" >&2
  exit 1
}
approval_status_before_decision="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v org_a="$org_a" -v workspace_a="$workspace_a" -v mission_id="$mission_id" <<'SQL'
SELECT data->>'status' || ':' || version::text
FROM public.happy_tenant_records
WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
  AND entity_type='MISSION' AND record_id=:'mission_id';
SQL
)"
[[ "$approval_status_before_decision" == "WAITING_APPROVAL:1" ]] || {
  echo "Mission approval fixture changed before founder decision: $approval_status_before_decision" >&2
  exit 1
}
decision_payload="$(jq -cn --arg org "$org_a" --arg ws "$workspace_a" --arg mission "$mission_id" \
  '{p_organization_id:$org,p_workspace_id:$ws,p_mission_id:$mission,p_expected_mission_version:1,p_decision:"APPROVED",p_reason:"Verified founder approval integration test"}')"
rpc "mission-member-decision-denied" decide_authenticated_mission_approval "$token_c" "$decision_payload" MISSION_APPROVAL_NOT_AUTHORIZED
approval_status_after_member_denial="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v org_a="$org_a" -v workspace_a="$workspace_a" -v mission_id="$mission_id" <<'SQL'
SELECT data->>'status' || ':' || version::text
FROM public.happy_tenant_records
WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
  AND entity_type='MISSION' AND record_id=:'mission_id';
SQL
)"
[[ "$approval_status_after_member_denial" == "WAITING_APPROVAL:1" ]] || {
  echo "A regular MEMBER altered the pending mission during a denied approval attempt: $approval_status_after_member_denial" >&2
  exit 1
}
rpc "mission-founder-decision" decide_authenticated_mission_approval "$token_b" "$decision_payload" success
jq -e --arg mission "$mission_id" '.missionId == $mission and .status == "READY" and .version == 2 and .decision == "APPROVED"' \
  "$tmp_dir/mission-founder-decision-result.json" >/dev/null || {
  echo "Founder approval did not atomically advance the mission." >&2
  cat "$tmp_dir/mission-founder-decision-result.json" >&2
  exit 1
}
rpc "mission-founder-stale-replay" decide_authenticated_mission_approval "$token_b" "$decision_payload" MISSION_APPROVAL_VERSION_CONFLICT
# The approval RPC writes immutable evidence to the dedicated mission
# approval event ledger. Assert requester, authenticated founder approver,
# decision, version transition, and resulting mission/task state.
approval_evidence="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v org_a="$org_a" \
  -v workspace_a="$workspace_a" -v mission_id="$mission_id" \
  -v user_a="$user_a" -v user_b="$user_b" <<'SQL'
SELECT e.requester_user_id::text || ':' || e.approver_user_id::text || ':'
       || e.decision || ':' || (m.data->>'status') || ':' || (t.data->>'status')
FROM private.mission_approval_events e
JOIN public.happy_tenant_records m
  ON m.organization_id=e.organization_id AND m.workspace_id=e.workspace_id
 AND m.entity_type='MISSION' AND m.record_id=e.mission_id
JOIN public.happy_tenant_records t
  ON t.organization_id=m.organization_id AND t.workspace_id=m.workspace_id
 AND t.entity_type='TASK' AND t.record_id=(m.data->'taskIds'->>0)
WHERE e.organization_id=:'org_a' AND e.workspace_id=:'workspace_a'
  AND e.mission_id=:'mission_id'
  AND e.requester_user_id=:'user_a'::uuid
  AND e.approver_user_id=:'user_b'::uuid
  AND e.decision='APPROVED'
  AND e.mission_version_before=1
  AND e.mission_version_after=2;
SQL
)"
[[ "$approval_evidence" == "$user_a:$user_b:APPROVED:READY:PENDING" ]] || {
  echo "Approval evidence/mission/task state mismatch: $approval_evidence" >&2
  psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_a="$org_a" -v workspace_a="$workspace_a" -v mission_id="$mission_id" <<'DIAGNOSTIC_SQL' >&2
SELECT entity_type, record_id, user_id, version, data
FROM public.happy_tenant_records
WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
  AND ((entity_type='MISSION' AND record_id=:'mission_id')
    OR (entity_type='TASK' AND record_id IN (
      SELECT jsonb_array_elements_text(data->'taskIds')
      FROM public.happy_tenant_records
      WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
        AND entity_type='MISSION' AND record_id=:'mission_id')));
SELECT organization_id, workspace_id, mission_id, requester_user_id,
       approver_user_id, decision, mission_version_before,
       mission_version_after, occurred_at
FROM private.mission_approval_events
WHERE organization_id=:'org_a' AND workspace_id=:'workspace_a'
  AND mission_id=:'mission_id';
DIAGNOSTIC_SQL
  exit 1
}
echo "PASS: real JWT mission approvals enforce founder role, tenant-wide inbox, cross-tenant denial, atomic decision, actor evidence and stale-version replay denial."

approval_owner_audit="$(psql "$DB_URL" -XAt -F '|' -v ON_ERROR_STOP=1 <<'SQL'
SELECT
  (SELECT rolcanlogin::text || ':' || rolsuper::text || ':' || rolbypassrls::text
     FROM pg_catalog.pg_roles WHERE rolname='happy_mission_approval_rpc_owner_v2'),
  pg_catalog.pg_get_userbyid((SELECT proowner FROM pg_catalog.pg_proc
    WHERE oid='public.list_authenticated_mission_approvals(uuid,uuid,integer)'::regprocedure)),
  pg_catalog.pg_get_userbyid((SELECT proowner FROM pg_catalog.pg_proc
    WHERE oid='public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)'::regprocedure)),
  has_function_privilege('authenticated','public.list_authenticated_mission_approvals(uuid,uuid,integer)','EXECUTE')::text,
  has_function_privilege('anon','public.list_authenticated_mission_approvals(uuid,uuid,integer)','EXECUTE')::text,
  has_function_privilege('service_role','public.decide_authenticated_mission_approval(uuid,uuid,text,bigint,text,text)','EXECUTE')::text,
  has_table_privilege('authenticated','public.happy_tenant_records','INSERT')::text,
  has_table_privilege('authenticated','public.happy_tenant_records','UPDATE')::text,
  has_column_privilege('happy_mission_approval_rpc_owner_v2','public.happy_tenant_records','user_id','UPDATE')::text,
  has_column_privilege('happy_mission_approval_rpc_owner_v2','public.happy_tenant_records','organization_id','UPDATE')::text;
SQL
)"
expected_approval_owner_audit="false:false:false|happy_mission_approval_rpc_owner_v2|happy_mission_approval_rpc_owner_v2|true|false|false|false|false|false|false"
if [[ "$approval_owner_audit" != "$expected_approval_owner_audit" ]]; then
  echo "Mission approval RPC owner/grant/column boundary mismatch." >&2
  echo "Expected: $expected_approval_owner_audit" >&2
  echo "Actual:   $approval_owner_audit" >&2
  exit 1
fi
echo "PASS: mission approval RPCs use a dedicated NOLOGIN/NOBYPASSRLS owner with tenant-scoped RLS and immutable tenant/user identity columns."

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

request_payload="$(jq -cn --arg req "jwt-founder-request-\${run_suffix}" \
  --arg task "$execution_task_id" --arg mission "$execution_mission_id" \
  --arg org "$org_a" --arg ws "$workspace_a" --arg idem "jwt-founder-idem-\${run_suffix}" \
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

# A still-valid JWT loses founder authority immediately after membership revocation.
revoked_request_payload="$(jq -cn --arg req "jwt-founder-revoked-\${run_suffix}" \
  --arg task "$execution_task_id" --arg mission "$execution_mission_id" \
  --arg org "$org_a" --arg ws "$workspace_a" --arg idem "jwt-founder-revoked-idem-\${run_suffix}" \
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
echo "PASS: real requester/founder JWTs enforce pending approval, no self-approval, one-shot decision, append-only actor evidence, and live membership revocation."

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
