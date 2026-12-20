#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; printf "ERROR: atomic mission graph integration line %s failed (exit %s): %s\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2; exit "$rc"' ERR

# Disposable local Supabase only. Never point this harness at a hosted project.
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"
for command in supabase curl jq psql python3 openssl; do
  command -v "$command" >/dev/null 2>&1 || { echo "Required command not found: $command" >&2; exit 1; }
done
eval "$(supabase status --output env)"
[[ -n "$API_URL" && -n "$DB_URL" && -n "$SERVICE_ROLE_KEY" ]] || {
  echo "Local Supabase status is missing required connection values." >&2; exit 1;
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
suffix="${GITHUB_RUN_ID:-local}-$$"
email="happy-mission-graph-$suffix@example.test"
password="$(openssl rand -hex 24)"
read -r org_id workspace_id < <(python3 - <<'PY'
import uuid
print(uuid.uuid4(), uuid.uuid4())
PY
)

payload="$(jq -cn --arg email "$email" --arg password "$password" '{email:$email,password:$password,email_confirm:true}')"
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

mission_id="atomic-mission-$suffix"
task_id="atomic-task-$suffix"
verification_request_id="atomic-verification-request-$suffix"
evidence_id="atomic-evidence-$suffix"
created_at="2026-12-13T00:00:00Z"
updated_at="2026-12-13T00:00:00Z"

# Seed only a disposable local tenant. Authenticated calls below use auth.uid()
# via the real local Supabase JWT claim setting and the authenticated DB role.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" <<'SQL'
INSERT INTO private.organizations(organization_id,status)
VALUES (:'org_id','ACTIVE');
INSERT INTO private.workspaces(workspace_id,organization_id,status)
VALUES (:'workspace_id',:'org_id','ACTIVE');
INSERT INTO private.organization_memberships(organization_id,user_id,status,role)
VALUES (:'org_id',:'user_id','ACTIVE','MEMBER');
INSERT INTO private.workspace_memberships(organization_id,workspace_id,user_id,status,role)
VALUES (:'org_id',:'workspace_id',:'user_id','ACTIVE','MEMBER');
SQL

# Apply the two design-only candidates to the disposable local Supabase database.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/drafts/20261218_atomic_mission_graph_rpc_candidate.sql
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/drafts/20261219_atomic_mission_graph_rpc_owner_privileges_candidate.sql
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -f supabase/drafts/20261220_generic_tenant_record_mission_guard_candidate.sql

# The authenticated graph RPC must reject a cyclic dependency graph before inserting any rows.
cycle_mission_id="atomic-cycle-mission-$suffix"
cycle_task_a="atomic-cycle-a-$suffix"
cycle_task_b="atomic-cycle-b-$suffix"
cycle_task_c="atomic-cycle-c-$suffix"
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$cycle_mission_id" -v task_a="$cycle_task_a" \
  -v task_b="$cycle_task_b" -v task_c="$cycle_task_c" \
  -v created_at="$created_at" <<'SQL' \
  >"$tmp_dir/cycle.out" 2>"$tmp_dir/cycle.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_create_mission_graph(
  :'org_id'::uuid, :'workspace_id'::uuid,
  jsonb_build_object(
    'id', :'mission_id', 'goal', 'Cycle rejection integration test',
    'planId', 'atomic-cycle-plan', 'status', 'READY',
    'taskIds', jsonb_build_array(:'task_a',:'task_b',:'task_c'),
    'rootTaskIds', jsonb_build_array(:'task_c'),
    'completedTaskIds', '[]'::jsonb, 'failedTaskIds', '[]'::jsonb,
    'blockedTaskIds', '[]'::jsonb, 'progressPercent', 0,
    'createdAt', :'created_at', 'updatedAt', :'created_at'
  ),
  jsonb_build_array(
    jsonb_build_object(
      'id',:'task_a','missionId',:'mission_id','action','CREATE',
      'title','Cycle A','description','Cycle A','status','PENDING',
      'dependencyIds',jsonb_build_array(:'task_b'),
      'dependentTaskIds',jsonb_build_array(:'task_b'),'order',1,
      'retryCount',0,'maxRetries',3,'requiresApproval',false,
      'verificationRequired',false,'createdAt',:'created_at','updatedAt',:'created_at'
    ),
    jsonb_build_object(
      'id',:'task_b','missionId',:'mission_id','action','CREATE',
      'title','Cycle B','description','Cycle B','status','PENDING',
      'dependencyIds',jsonb_build_array(:'task_a'),
      'dependentTaskIds',jsonb_build_array(:'task_a'),'order',2,
      'retryCount',0,'maxRetries',3,'requiresApproval',false,
      'verificationRequired',false,'createdAt',:'created_at','updatedAt',:'created_at'
    ),
    jsonb_build_object(
      'id',:'task_c','missionId',:'mission_id','action','CREATE',
      'title','Independent root','description','Independent root','status','PENDING',
      'dependencyIds','[]'::jsonb,'dependentTaskIds','[]'::jsonb,'order',3,
      'retryCount',0,'maxRetries',3,'requiresApproval',false,
      'verificationRequired',false,'createdAt',:'created_at','updatedAt',:'created_at'
    )
  )
);
COMMIT;
SQL
  echo "Cyclic mission graph unexpectedly persisted." >&2
  exit 1
fi
grep -q "MISSION_DEPENDENCY_CYCLE" "$tmp_dir/cycle.err" || {
  echo "Mission DAG cycle was not rejected by the PostgreSQL RPC." >&2
  cat "$tmp_dir/cycle.err" >&2
  exit 1
}

# One-transaction graph creation through the authenticated RPC.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" \
  -v created_at="$created_at" -v updated_at="$updated_at" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_create_mission_graph(
  :'org_id'::uuid,
  :'workspace_id'::uuid,
  jsonb_build_object(
    'id', :'mission_id', 'goal', 'Atomic mission integration test',
    'planId', 'atomic-plan-test', 'status', 'READY',
    'taskIds', jsonb_build_array(:'task_id'),
    'rootTaskIds', jsonb_build_array(:'task_id'),
    'completedTaskIds', '[]'::jsonb,
    'failedTaskIds', '[]'::jsonb,
    'blockedTaskIds', '[]'::jsonb,
    'progressPercent', 0, 'createdAt', :'created_at', 'updatedAt', :'updated_at'
  ),
  jsonb_build_array(jsonb_build_object(
    'id', :'task_id', 'missionId', :'mission_id', 'action', 'CREATE',
    'title', 'Atomic task', 'description', 'Disposable local integration test',
    'status', 'PENDING', 'dependencyIds', '[]'::jsonb,
    'dependentTaskIds', '[]'::jsonb, 'order', 1,
    'retryCount', 0, 'maxRetries', 3,
    'requiresApproval', false, 'verificationRequired', true,
    'createdAt', :'created_at', 'updatedAt', :'updated_at'
  ))
);
COMMIT;
SQL


expect_generic_guard() {
  local label="$1" statement="$2"
  if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
    -c "BEGIN; SELECT set_config('request.jwt.claim.sub','$user_id',true); SET LOCAL ROLE authenticated; $statement; COMMIT;" \
    >"$tmp_dir/generic-$label.out" 2>"$tmp_dir/generic-$label.err"; then
    echo "Generic tenant CRUD unexpectedly mutated a mission/task row ($label)." >&2
    exit 1
  fi
  grep -q "MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC" "$tmp_dir/generic-$label.err" || {
    echo "Generic tenant CRUD did not return the atomic mission graph guard ($label)." >&2
    cat "$tmp_dir/generic-$label.err" >&2
    exit 1
  }
}
expect_generic_guard "create" "SELECT public.happy_create_tenant_record('$org_id'::uuid,'$workspace_id'::uuid,'MISSION','generic-mission-$suffix','{}'::jsonb)"
expect_generic_guard "update" "SELECT public.happy_update_tenant_record('$org_id'::uuid,'$workspace_id'::uuid,'TASK','$task_id',1,'{}'::jsonb)"
expect_generic_guard "delete" "SELECT public.happy_delete_tenant_record('$org_id'::uuid,'$workspace_id'::uuid,'TASK','$task_id',1)"


transition_task() {
  local from_status="$1" to_status="$2" mission_status="$3" progress="$4" completed_json="$5" verification_id="${6:-}"
  local expected_mission_version="$7" expected_task_version="$8"
  psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
    -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
    -v mission_id="$mission_id" -v task_id="$task_id" \
    -v verification_id="$verification_id" \
    -v created_at="$created_at" -v from_status="$from_status" -v to_status="$to_status" \
    -v mission_status="$mission_status" -v progress="$progress" -v completed_json="$completed_json" \
    -v expected_mission_version="$expected_mission_version" -v expected_task_version="$expected_task_version" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id',
  :'expected_mission_version'::bigint, :'expected_task_version'::bigint,
  jsonb_build_object(
    'id', :'mission_id', 'goal', 'Atomic mission integration test',
    'planId', 'atomic-plan-test', 'status', :'mission_status',
    'taskIds', jsonb_build_array(:'task_id'), 'rootTaskIds', jsonb_build_array(:'task_id'),
    'completedTaskIds', :'completed_json'::jsonb, 'failedTaskIds', '[]'::jsonb,
    'blockedTaskIds', '[]'::jsonb, 'progressPercent', :'progress'::integer,
    'createdAt', :'created_at', 'updatedAt', clock_timestamp()::text
  ),
  jsonb_build_object(
    'id', :'task_id', 'missionId', :'mission_id', 'action', 'CREATE',
    'title', 'Atomic task', 'description', 'Disposable local integration test',
    'status', :'to_status', 'dependencyIds', '[]'::jsonb,
    'dependentTaskIds', '[]'::jsonb, 'order', 1,
    'retryCount', 0, 'maxRetries', 3,
    'requiresApproval', false, 'verificationRequired', true,
    'createdAt', :'created_at', 'updatedAt', clock_timestamp()::text
  ),
  NULLIF(:'verification_id','')
);
COMMIT;
SQL
}

transition_task "PENDING" "RUNNING" "RUNNING" "0" "[]" "" 1 1
transition_task "RUNNING" "VERIFYING" "VERIFYING" "0" "[]" "" 2 2
# A verification-gated task cannot complete until a PASSED result and evidence exist.
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" -v created_at="$created_at" <<'SQL' \
  >"$tmp_dir/verification-denied.out" 2>"$tmp_dir/verification-denied.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id', 3, 3,
  jsonb_build_object(
    'id', :'mission_id', 'goal', 'Atomic mission integration test',
    'planId', 'atomic-plan-test', 'status', 'COMPLETED',
    'taskIds', jsonb_build_array(:'task_id'), 'rootTaskIds', jsonb_build_array(:'task_id'),
    'completedTaskIds', jsonb_build_array(:'task_id'), 'failedTaskIds', '[]'::jsonb,
    'blockedTaskIds', '[]'::jsonb, 'progressPercent', 100,
    'createdAt', :'created_at', 'updatedAt', clock_timestamp()::text
  ),
  jsonb_build_object(
    'id', :'task_id', 'missionId', :'mission_id', 'action', 'CREATE',
    'title', 'Atomic task', 'description', 'Disposable local integration test',
    'status', 'COMPLETED', 'dependencyIds', '[]'::jsonb,
    'dependentTaskIds', '[]'::jsonb, 'order', 1,
    'retryCount', 0, 'maxRetries', 3,
    'requiresApproval', false, 'verificationRequired', true,
    'createdAt', :'created_at', 'updatedAt', clock_timestamp()::text
  ),
  NULL
);
COMMIT;
SQL
  echo "Verification-required task unexpectedly completed without persisted verification." >&2
  exit 1
fi
grep -q "PASSED_VERIFICATION_REQUIRED" "$tmp_dir/verification-denied.err" || {
  echo "Missing PASSED verification was not rejected." >&2
  cat "$tmp_dir/verification-denied.err" >&2
  exit 1
}

# Move through the legal state machine, then create persisted PASSED verification
# and bound evidence before completing the task.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" \
  -v verification_request_id="$verification_request_id" -v evidence_id="$evidence_id" \
  -v created_at="$created_at" <<'SQL'
BEGIN;
INSERT INTO public.happy_tenant_records(
  organization_id,workspace_id,user_id,entity_type,record_id,version,data
) VALUES
  (:'org_id',:'workspace_id',:'user_id','VERIFICATION_REQUEST',:'verification_request_id',1,
   jsonb_build_object(
     'id',:'verification_request_id',
     'missionId',:'mission_id',
     'taskId',:'task_id',
     'criteria',jsonb_build_array(jsonb_build_object(
       'id','required-check',
       'description','Verify the task output',
       'expected','A persisted output is available',
       'required',true
     ))
   )),
  (:'org_id',:'workspace_id',:'user_id','VERIFICATION',:'verification_request_id',1,
   jsonb_build_object(
     'id',:'verification_request_id',
     'requestId',:'verification_request_id',
     'verifiedAt',:'created_at',
     'status','PASSED',
     'confidence','HIGH',
     'passedCriteria',jsonb_build_array('required-check'),
     'failedCriteria','[]'::jsonb,
     'partialCriteria','[]'::jsonb,
     'evidenceIds',jsonb_build_array(:'evidence_id')
   )),
  (:'org_id',:'workspace_id',:'user_id','EVIDENCE',:'evidence_id',1,
   jsonb_build_object(
     'id',:'evidence_id',
     'verificationRequestId',:'verification_request_id',
     'missionId',:'mission_id',
     'taskId',:'task_id'
   ));
COMMIT;
SQL

request_binding="$(psql "$DB_URL" -XAtq -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v verification_request_id="$verification_request_id" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true) \gset
SELECT set_config('request.jwt.claim.role', 'authenticated', true) \gset
SET LOCAL ROLE happy_mission_graph_rpc_owner;
SELECT count(*)::text || '|' ||
       coalesce(max(data->>'missionId'),'') || '|' ||
       coalesce(max(data->>'taskId'),'')
  FROM public.happy_tenant_records
 WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
   AND user_id=:'user_id' AND entity_type='VERIFICATION_REQUEST'
   AND record_id=:'verification_request_id';
COMMIT;
SQL
)"
expected_request_binding="1|$mission_id|$task_id"
[[ "$request_binding" == "$expected_request_binding" ]] || {
  echo "Mission RPC owner cannot see the exact verification request binding: $request_binding" >&2
  exit 1
}

transition_task "VERIFYING" "COMPLETED" "COMPLETED" "100" "[\"$task_id\"]" "$verification_request_id" 3 3

final_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" <<'SQL'
SELECT (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'user_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'user_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'user_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'user_id' AND entity_type='TASK' AND record_id=:'task_id');
SQL
)"
[[ "$final_state" == "COMPLETED|COMPLETED|4|4" ]] || {
  echo "Atomic mission lifecycle state mismatch: $final_state" >&2
  exit 1
}

# Stale CAS versions must be rejected after the three successful transitions.
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" \
  -v mission_id="$mission_id" -v task_id="$task_id" -v created_at="$created_at" <<'SQL' \
  >"$tmp_dir/stale-cas.out" 2>"$tmp_dir/stale-cas.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'user_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id', 3, 3,
  jsonb_build_object('id', :'mission_id'),
  jsonb_build_object('id', :'task_id', 'missionId', :'mission_id'),
  NULL
);
COMMIT;
SQL
  echo "Stale mission/task versions unexpectedly succeeded." >&2
  exit 1
fi
grep -q "VERSION_CONFLICT" "$tmp_dir/stale-cas.err" || {
  echo "Stale CAS was not rejected by the version guard." >&2
  cat "$tmp_dir/stale-cas.err" >&2
  exit 1
}

# Assert no direct table DML was granted to authenticated and owner ACL stayed narrow.
acl_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 <<'SQL'
SELECT has_function_privilege('authenticated',
  'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)','EXECUTE')
  || '|' ||
  has_function_privilege('anon',
  'public.happy_create_mission_graph(uuid,uuid,jsonb,jsonb)','EXECUTE')
  || '|' ||
  has_table_privilege('authenticated','public.happy_tenant_records','INSERT')
  || '|' ||
  has_table_privilege('happy_mission_graph_rpc_owner','public.happy_tenant_records','DELETE');
SQL
)"
[[ "$acl_state" == "true|false|false|false" ]] || {
  echo "Mission graph RPC ACL contract mismatch: $acl_state" >&2
  exit 1
}

# Remove the disposable Auth user and tenant fixtures from this local stack.
curl -sS -X DELETE "$API_URL/auth/v1/admin/users/$user_id" \
  -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
  >/dev/null || true
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v user_id="$user_id" <<'SQL'
DELETE FROM public.happy_tenant_records
 WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'user_id';
DELETE FROM private.workspace_memberships WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'user_id';
DELETE FROM private.organization_memberships WHERE organization_id=:'org_id' AND user_id=:'user_id';
DELETE FROM private.workspaces WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM private.organizations WHERE organization_id=:'org_id';
SQL

echo "Atomic mission graph PostgreSQL 17 + authenticated Supabase RPC integration: PASS"
