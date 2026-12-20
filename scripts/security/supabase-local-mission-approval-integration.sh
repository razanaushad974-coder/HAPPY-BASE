#!/usr/bin/env bash
set -euo pipefail
trap 'rc=$?; printf "ERROR: mission approval integration line %s failed (exit %s): %s\n" "$LINENO" "$rc" "$BASH_COMMAND" >&2; exit "$rc"' ERR

# Disposable local Supabase only. Never point this harness at a hosted project.
ROOT_DIR="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT_DIR"
for command in supabase curl jq psql openssl python3; do
  command -v "$command" >/dev/null 2>&1 || { echo "Required command not found: $command" >&2; exit 1; }
done
eval "$(supabase status --output env)"
[[ -n "$API_URL" && -n "$DB_URL" && -n "$SERVICE_ROLE_KEY" ]] || {
  echo "Local Supabase status is missing required connection values." >&2; exit 1;
}

tmp_dir="$(mktemp -d)"
trap 'rm -rf "$tmp_dir"' EXIT
suffix="${GITHUB_RUN_ID:-local}-$$"
password="$(openssl rand -hex 24)"
read -r org_id workspace_id < <(python3 - <<'PY'
import uuid
print(uuid.uuid4(), uuid.uuid4())
PY
)

create_auth_user() {
  local email="$1" output="$2" payload status
  payload="$(jq -cn --arg email "$email" --arg password "$password" '{email:$email,password:$password,email_confirm:true}')"
  status="$(curl -sS -o "$output" -w '%{http_code}' \
    -X POST "$API_URL/auth/v1/admin/users" \
    -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
    -H 'Content-Type: application/json' --data "$payload")"
  if [[ ! "$status" =~ ^2 ]]; then
    echo "Local Auth user creation failed (HTTP $status)." >&2
    cat "$output" >&2
    exit 1
  fi
  jq -er '.id' "$output"
}

requester_id="$(create_auth_user "mission-requester-$suffix@example.test" "$tmp_dir/requester.json")"
founder_id="$(create_auth_user "mission-founder-$suffix@example.test" "$tmp_dir/founder.json")"
member_id="$(create_auth_user "mission-member-$suffix@example.test" "$tmp_dir/member.json")"

approved_mission="approval-approved-$suffix"
approved_task="approval-approved-task-$suffix"
verification_mission="approval-verification-$suffix"
verification_task="approval-verification-task-$suffix"
verification_request="verification-request-$suffix"
verification_result="verification-result-generated-$suffix"
verification_evidence="verification-evidence-$suffix"
rejected_mission="approval-rejected-$suffix"
rejected_task="approval-rejected-task-$suffix"
self_mission="approval-self-$suffix"
self_task="approval-self-task-$suffix"
stale_mission="approval-stale-$suffix"
stale_task="approval-stale-task-$suffix"
member_mission="approval-member-$suffix"
member_task="approval-member-task-$suffix"
created_at="2026-12-14T00:00:00Z"

cleanup() {
  psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" <<'SQL'
DELETE FROM private.mission_approval_events WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM private.mission_task_transition_events WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM private.workspace_memberships WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM private.organization_memberships WHERE organization_id=:'org_id';
DELETE FROM private.workspaces WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id';
DELETE FROM private.organizations WHERE organization_id=:'org_id';
SQL
  for id in "$requester_id" "$founder_id" "$member_id"; do
    curl -sS -X DELETE "$API_URL/auth/v1/admin/users/$id" \
      -H "apikey: $SERVICE_ROLE_KEY" -H "Authorization: Bearer $SERVICE_ROLE_KEY" \
      >/dev/null || true
  done
}
trap 'rc=$?; cleanup || true; rm -rf "$tmp_dir"; if [[ "$rc" -ne 0 ]]; then printf "ERROR: mission approval integration failed (exit %s)\n" "$rc" >&2; fi; exit "$rc"' EXIT

# Seed three distinct principals: mission requester, founder approver, and
# ordinary member. The test uses real local Supabase Auth user IDs.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v founder_id="$founder_id" -v member_id="$member_id" <<'SQL'
INSERT INTO private.organizations(organization_id,status) VALUES (:'org_id','ACTIVE');
INSERT INTO private.workspaces(workspace_id,organization_id,status) VALUES (:'workspace_id',:'org_id','ACTIVE');
INSERT INTO private.organization_memberships(organization_id,user_id,status,role) VALUES
  (:'org_id',:'requester_id','ACTIVE','MEMBER'),
  (:'org_id',:'founder_id','ACTIVE','FOUNDER'),
  (:'org_id',:'member_id','ACTIVE','MEMBER');
INSERT INTO private.workspace_memberships(organization_id,workspace_id,user_id,status,role) VALUES
  (:'org_id',:'workspace_id',:'requester_id','ACTIVE','MEMBER'),
  (:'org_id',:'workspace_id',:'founder_id','ACTIVE','OWNER'),
  (:'org_id',:'workspace_id',:'member_id','ACTIVE','MEMBER');
SQL

# Replay the mission graph candidates and the separate approval candidate only
# inside this disposable local database.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261218_atomic_mission_graph_rpc_candidate.sql
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261219_atomic_mission_graph_rpc_owner_privileges_candidate.sql
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261220_generic_tenant_record_mission_guard_candidate.sql
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -f supabase/drafts/20261221_atomic_mission_approval_rpc_candidate.sql

create_waiting_mission() {
  local actor_id="$1" mission_id="$2" task_id="$3" verification_required="${4:-false}"
  psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
    -v org_id="$org_id" -v workspace_id="$workspace_id" -v actor_id="$actor_id" \
    -v mission_id="$mission_id" -v task_id="$task_id" -v created_at="$created_at" \
    -v verification_required="$verification_required" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'actor_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_create_mission_graph(
  :'org_id'::uuid, :'workspace_id'::uuid,
  jsonb_build_object(
    'id',:'mission_id','goal','Mission approval integration test',
    'planId','approval-plan','status','WAITING_APPROVAL',
    'taskIds',jsonb_build_array(:'task_id'),
    'rootTaskIds',jsonb_build_array(:'task_id'),
    'completedTaskIds','[]'::jsonb,'failedTaskIds','[]'::jsonb,
    'blockedTaskIds','[]'::jsonb,'progressPercent',0,
    'createdAt',:'created_at','updatedAt',:'created_at'
  ),
  jsonb_build_array(jsonb_build_object(
    'id',:'task_id','missionId',:'mission_id','action','POST',
    'title','Approval-gated task','description','Disposable local test',
    'status','PENDING','dependencyIds','[]'::jsonb,'dependentTaskIds','[]'::jsonb,
    'order',1,'retryCount',0,'maxRetries',3,'requiresApproval',true,
    'verificationRequired',:'verification_required'::boolean,'createdAt',:'created_at','updatedAt',:'created_at'
  ))
);
COMMIT;
SQL
}

expect_denied() {
  local actor_id="$1" mission_id="$2" expected="$3" label="$4"
  if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
    -v org_id="$org_id" -v workspace_id="$workspace_id" -v actor_id="$actor_id" \
    -v mission_id="$mission_id" -v expected="$expected" <<'SQL' \
    >"$tmp_dir/denied.out" 2>"$tmp_dir/denied.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'actor_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.decide_authenticated_mission_approval(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',:'expected'::bigint,
  'APPROVED','This should be denied'
);
COMMIT;
SQL
    echo "$label unexpectedly succeeded." >&2
    exit 1
  fi
  grep -q "$expected" "$tmp_dir/denied.err" || {
    echo "$label returned an unexpected denial." >&2
    cat "$tmp_dir/denied.err" >&2
    exit 1
  }
}

# Authorized founder approval: mission becomes READY, task remains PENDING,
# version advances once, and one immutable decision event is recorded.
create_waiting_mission "$requester_id" "$approved_mission" "$approved_task"
# Founder inbox returns only another member's pending mission and its complete
# graph. A non-founder cannot use the same read RPC.
inbox="$(psql "$DB_URL" -XAtq -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v founder_id="$founder_id" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'founder_id', true) \gset
SELECT set_config('request.jwt.claim.role', 'authenticated', true) \gset
SET LOCAL ROLE authenticated;
SELECT public.list_authenticated_mission_approvals(:'org_id'::uuid,:'workspace_id'::uuid,50);
COMMIT;
SQL
)"
jq -e --arg mission "$approved_mission" --arg task "$approved_task" \
  '.count == 1 and (.missions | any(.missionId == $mission and (.tasks | any(.id == $task))))' \
  <<<"$inbox" >/dev/null || {
    echo "Founder approval inbox omitted the pending mission graph." >&2
    echo "$inbox" >&2
    exit 1
  }
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v member_id="$member_id" <<'SQL' \
  >"$tmp_dir/inbox-denied.out" 2>"$tmp_dir/inbox-denied.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'member_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.list_authenticated_mission_approvals(:'org_id'::uuid,:'workspace_id'::uuid,50);
COMMIT;
SQL
  echo "Non-founder unexpectedly read the mission approval inbox." >&2
  exit 1
fi
grep -q "MISSION_APPROVAL_NOT_AUTHORIZED" "$tmp_dir/inbox-denied.err" || {
  echo "Non-founder inbox denial returned an unexpected error." >&2
  cat "$tmp_dir/inbox-denied.err" >&2
  exit 1
}
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v founder_id="$founder_id" \
  -v mission_id="$approved_mission" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'founder_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.decide_authenticated_mission_approval(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',1,'APPROVED','Reviewed and approved'
);
COMMIT;
SQL
approved_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v mission_id="$approved_mission" -v task_id="$approved_task" <<'SQL'
SELECT (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_approval_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND mission_id=:'mission_id' AND decision='APPROVED');
SQL
)"
[[ "$approved_state" == "READY|2|PENDING|1" ]] || {
  echo "Approved mission state mismatch: $approved_state" >&2; exit 1;
}

# A subsequent task transition and its immutable audit row commit together.
transition_time="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" \
  -v mission_id="$approved_mission" -v task_id="$approved_task" -v transition_time="$transition_time" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id',
  2, 1,
  (SELECT jsonb_set(data, '{updatedAt}', to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data, '{status}', '"READY"'::jsonb),
                    '{updatedAt}', to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),
  NULL
);
COMMIT;
SQL
transition_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v mission_id="$approved_mission" -v task_id="$approved_task" <<'SQL'
SELECT (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_task_transition_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND mission_id=:'mission_id'
           AND task_id=:'task_id' AND from_status='PENDING' AND to_status='READY'
           AND mission_version_before=2 AND mission_version_after=3
           AND task_version_before=1 AND task_version_after=2);
SQL
)"
[[ "$transition_state" == "3|2|1" ]] || {
  echo "Task transition/audit atomicity mismatch: $transition_state" >&2; exit 1;
}


# Generated verification-result ID must resolve through requestId and preserve
# the exact evidence + execution binding before task completion.
create_waiting_mission "$requester_id" "$verification_mission" "$verification_task" true
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v founder_id="$founder_id" -v mission_id="$verification_mission" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'founder_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.decide_authenticated_mission_approval(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',1,'APPROVED','Approve verification fixture'
);
COMMIT;
SQL
verification_time="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" -v mission_id="$verification_mission" -v task_id="$verification_task" -v transition_time="$verification_time" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',:'task_id',2,1,
  (SELECT jsonb_set(jsonb_set(data,'{status}','"READY"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data,'{status}','"READY"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),NULL
);
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',:'task_id',3,2,
  (SELECT jsonb_set(jsonb_set(data,'{status}','"RUNNING"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data,'{status}','"RUNNING"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),NULL
);
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',:'task_id',4,3,
  (SELECT jsonb_set(jsonb_set(data,'{status}','"VERIFYING"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data,'{status}','"VERIFYING"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),NULL
);
COMMIT;
SQL
# Inspect the exact verification request through the mission RPC owner's RLS
# context before the completion call. This makes request visibility/binding
# failures diagnosable without weakening the SECURITY DEFINER boundary.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" \
  -v mission_id="$verification_mission" -v task_id="$verification_task" \
  -v request_id="$verification_request" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE happy_mission_graph_rpc_owner;
SELECT current_user AS rpc_owner,
  (SELECT count(*) FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS visible_request_rows,
  (SELECT data->>'id' FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS payload_request_id,
  (SELECT data->>'missionId' FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS payload_mission_id,
  (SELECT data->>'taskId' FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS payload_task_id,
  (SELECT jsonb_typeof(data->'criteria') FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS criteria_type,
  (SELECT jsonb_array_length(data->'criteria') FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='VERIFICATION_REQUEST'
      AND record_id=:'request_id') AS criteria_count;
COMMIT;
SQL

# Seed through the disposable local database owner. The result record ID is
# intentionally different from the verification request ID.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" -v mission_id="$verification_mission" -v task_id="$verification_task" -v request_id="$verification_request" -v result_id="$verification_result" -v evidence_id="$verification_evidence" -v verified_at="$verification_time" <<'SQL'
INSERT INTO public.happy_tenant_records
  (organization_id,workspace_id,user_id,entity_type,record_id,version,data)
VALUES
  (:'org_id',:'workspace_id',:'requester_id','VERIFICATION_REQUEST',:'request_id',1,
   jsonb_build_object('id',:'request_id','missionId',:'mission_id','taskId',:'task_id',
     'description','Verify generated result lookup','requiresEvidence',true,'executionRequestId',null,
     'criteria',jsonb_build_array(jsonb_build_object('id','criterion-1','description','Result is correct','expected','PASS','required',true)))),
  (:'org_id',:'workspace_id',:'requester_id','EVIDENCE',:'evidence_id',1,
   jsonb_build_object('id',:'evidence_id','verificationRequestId',:'request_id',
     'missionId',:'mission_id','taskId',:'task_id','executionRequestId',null,
     'type','TEST_RESULT','source','TEST','title','Generated result binding fixture',
     'content','PASS','capturedAt',:'verified_at')),
  (:'org_id',:'workspace_id',:'requester_id','VERIFICATION',:'result_id',1,
   jsonb_build_object('id',:'result_id','requestId',:'request_id','status','PASSED','confidence','HIGH',
     'passedCriteria',jsonb_build_array('criterion-1'),'failedCriteria','[]'::jsonb,
     'partialCriteria','[]'::jsonb,'evidenceIds',jsonb_build_array(:'evidence_id'),
     'summary','Generated result ID resolves to its request.','verifiedAt',:'verified_at'));
SQL
psql "$DB_URL" -X -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" -v mission_id="$verification_mission" -v task_id="$verification_task" -v request_id="$verification_request" -v transition_time="$verification_time" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',:'task_id',5,4,
  (SELECT jsonb_set(jsonb_set(data,'{status}','"COMPLETED"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data,'{status}','"COMPLETED"'::jsonb),'{updatedAt}',to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),
  :'request_id'
);
COMMIT;
SQL
verification_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" -v mission_id="$verification_mission" -v task_id="$verification_task" -v request_id="$verification_request" <<'SQL'
SELECT (SELECT data->>'status' || '|' || version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'requester_id'
           AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT data->>'status' || '|' || version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'requester_id'
           AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_task_transition_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id' AND user_id=:'requester_id'
           AND mission_id=:'mission_id' AND task_id=:'task_id'
           AND verification_request_id=:'request_id' AND to_status='COMPLETED');
SQL
)"
[[ "$verification_state" == "COMPLETED|6|COMPLETED|5|1" ]] || {
  echo "Generated verification result was not accepted/bound atomically: $verification_state" >&2; exit 1;
}

# Replaying the stale pre-transition versions cannot append a second event.
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" \
  -v mission_id="$approved_mission" -v task_id="$approved_task" -v transition_time="$transition_time" <<'SQL' \
  >"$tmp_dir/stale-transition.out" 2>"$tmp_dir/stale-transition.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id',
  2, 1,
  (SELECT data FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT data FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),
  NULL
);
COMMIT;
SQL
  echo "Stale mission transition replay unexpectedly succeeded." >&2
  exit 1
fi
grep -q "VERSION_CONFLICT" "$tmp_dir/stale-transition.err" || {
  echo "Stale transition replay returned an unexpected error." >&2
  cat "$tmp_dir/stale-transition.err" >&2
  exit 1
}
stale_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v mission_id="$approved_mission" -v task_id="$approved_task" <<'SQL'
SELECT (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_task_transition_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND mission_id=:'mission_id'
           AND task_id=:'task_id');
SQL
)"
[[ "$stale_state" == "3|2|1" ]] || {
  echo "Stale transition replay changed durable state/evidence: $stale_state" >&2; exit 1;
}
# Force audit insertion to fail. The same RPC must roll back both aggregate
# writes, proving the audit row is transactionally coupled to task state.
psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
REVOKE INSERT (
  organization_id, workspace_id, user_id, actor_user_id,
  mission_id, task_id, from_status, to_status,
  mission_version_before, mission_version_after,
  task_version_before, task_version_after,
  verification_request_id, occurred_at
) ON private.mission_task_transition_events FROM happy_mission_graph_rpc_owner;
SQL
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v requester_id="$requester_id" \
  -v mission_id="$approved_mission" -v task_id="$approved_task" -v transition_time="$transition_time" <<'SQL' \
  >"$tmp_dir/audit-insert-denied.out" 2>"$tmp_dir/audit-insert-denied.err"; then
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'requester_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.happy_transition_mission_task_atomic(
  :'org_id'::uuid, :'workspace_id'::uuid, :'mission_id', :'task_id',
  3, 2,
  (SELECT jsonb_set(jsonb_set(data, '{status}', '"RUNNING"'::jsonb),
                    '{updatedAt}', to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id'),
  (SELECT jsonb_set(jsonb_set(data, '{status}', '"RUNNING"'::jsonb),
                    '{updatedAt}', to_jsonb(:'transition_time'::text))
     FROM public.happy_tenant_records
    WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
      AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id'),
  NULL
);
COMMIT;
SQL
  echo "Mission transition unexpectedly succeeded without audit INSERT privilege." >&2
  exit 1
fi
grep -qi "permission denied" "$tmp_dir/audit-insert-denied.err" || {
  echo "Audit INSERT denial returned an unexpected error." >&2
  cat "$tmp_dir/audit-insert-denied.err" >&2
  exit 1
}
psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL'
GRANT INSERT (
  organization_id, workspace_id, user_id, actor_user_id,
  mission_id, task_id, from_status, to_status,
  mission_version_before, mission_version_after,
  task_version_before, task_version_after,
  verification_request_id, occurred_at
) ON private.mission_task_transition_events TO happy_mission_graph_rpc_owner;
SQL
rollback_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v mission_id="$approved_mission" -v task_id="$approved_task" <<'SQL'
SELECT (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT version::text FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_task_transition_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND mission_id=:'mission_id'
           AND task_id=:'task_id');
SQL
)"
[[ "$rollback_state" == "3|2|1" ]] || {
  echo "Audit failure did not roll back mission/task versions: $rollback_state" >&2; exit 1;
}

if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v mission_id="$approved_mission" \
  -v task_id="$approved_task" <<'SQL' >"$tmp_dir/task-audit-immutable.out" 2>"$tmp_dir/task-audit-immutable.err"; then
UPDATE private.mission_task_transition_events
   SET to_status='COMPLETED'
 WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
   AND mission_id=:'mission_id' AND task_id=:'task_id';
SQL
  echo "Mission task transition evidence unexpectedly allowed mutation." >&2
  exit 1
fi
grep -q "MISSION_TASK_TRANSITION_EVIDENCE_IS_APPEND_ONLY" "$tmp_dir/task-audit-immutable.err" || {
  echo "Task transition evidence mutation was rejected for an unexpected reason." >&2
  cat "$tmp_dir/task-audit-immutable.err" >&2
  exit 1
}
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 <<'SQL' >"$tmp_dir/task-audit-truncate.out" 2>"$tmp_dir/task-audit-truncate.err"; then
TRUNCATE private.mission_task_transition_events;
SQL
  echo "Mission task transition evidence unexpectedly allowed TRUNCATE." >&2
  exit 1
fi
grep -q "MISSION_TASK_TRANSITION_EVIDENCE_IS_APPEND_ONLY" "$tmp_dir/task-audit-truncate.err" || {
  echo "Task transition evidence TRUNCATE was rejected for an unexpected reason." >&2
  cat "$tmp_dir/task-audit-truncate.err" >&2
  exit 1
}

# Rejection is atomic: mission and all still-pending tasks become CANCELLED.
create_waiting_mission "$requester_id" "$rejected_mission" "$rejected_task"
psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v founder_id="$founder_id" \
  -v mission_id="$rejected_mission" <<'SQL'
BEGIN;
SELECT set_config('request.jwt.claim.sub', :'founder_id', true);
SELECT set_config('request.jwt.claim.role', 'authenticated', true);
SET LOCAL ROLE authenticated;
SELECT public.decide_authenticated_mission_approval(
  :'org_id'::uuid,:'workspace_id'::uuid,:'mission_id',1,'REJECTED','Rejected by founder'
);
COMMIT;
SQL
rejected_state="$(psql "$DB_URL" -XAt -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" \
  -v requester_id="$requester_id" -v mission_id="$rejected_mission" -v task_id="$rejected_task" <<'SQL'
SELECT (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='MISSION' AND record_id=:'mission_id')
       || '|' ||
       (SELECT data->>'status' FROM public.happy_tenant_records
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND user_id=:'requester_id' AND entity_type='TASK' AND record_id=:'task_id')
       || '|' ||
       (SELECT count(*)::text FROM private.mission_approval_events
         WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
           AND mission_id=:'mission_id' AND decision='REJECTED');
SQL
)"
[[ "$rejected_state" == "CANCELLED|CANCELLED|1" ]] || {
  echo "Rejected mission state mismatch: $rejected_state" >&2; exit 1;
}

# A creator cannot approve their own mission; an ordinary workspace member
# cannot approve another user's mission; stale mission versions are rejected.
create_waiting_mission "$founder_id" "$self_mission" "$self_task"
expect_denied "$founder_id" "$self_mission" "MISSION_APPROVAL_NOT_AUTHORIZED" "Self-approval"
create_waiting_mission "$requester_id" "$member_mission" "$member_task"
expect_denied "$member_id" "$member_mission" "MISSION_APPROVAL_NOT_AUTHORIZED" "Non-founder approval"
create_waiting_mission "$requester_id" "$stale_mission" "$stale_task"
expect_denied "$founder_id" "$stale_mission" "MISSION_APPROVAL_VERSION_CONFLICT" "Stale mission version"

# Approval evidence is append-only even for a privileged database session.
if psql "$DB_URL" -X -v ON_ERROR_STOP=1 \
  -v org_id="$org_id" -v workspace_id="$workspace_id" -v mission_id="$approved_mission" <<'SQL' \
  >"$tmp_dir/immutable.out" 2>"$tmp_dir/immutable.err"; then
UPDATE private.mission_approval_events
   SET reason='tampered'
 WHERE organization_id=:'org_id' AND workspace_id=:'workspace_id'
   AND mission_id=:'mission_id';
SQL
  echo "Mission approval evidence unexpectedly allowed mutation." >&2
  exit 1
fi
grep -q "MISSION_APPROVAL_EVIDENCE_IS_APPEND_ONLY" "$tmp_dir/immutable.err" || {
  echo "Approval evidence mutation was rejected for an unexpected reason." >&2
  cat "$tmp_dir/immutable.err" >&2
  exit 1
}

echo "Atomic mission approval PostgreSQL + authenticated founder JWT integration: PASS"
