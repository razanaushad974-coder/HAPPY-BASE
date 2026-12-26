#!/usr/bin/env bash
set -euo pipefail

: "${DATABASE_URL:?DATABASE_URL must point to the same disposable PostgreSQL database used by the approval harness}"

ORG='00000000-0000-4000-8000-000000000001'
WS='00000000-0000-4000-8000-000000000011'
REQUESTER='00000000-0000-4000-8000-000000000101'
FOUNDER='00000000-0000-4000-8000-000000000102'
REQUEST='req-file-grant-flow-1'
TASK="task-$REQUEST"
MISSION="mission-$REQUEST"
TARGET="file-$REQUEST"

expect() {
  local expected="$1" actual="$2" message="$3"
  if [[ "$actual" != "$expected" ]]; then
    echo "FAIL: $message (expected='$expected' actual='$actual')" >&2
    exit 1
  fi
}

# The previous approval harness intentionally revoked the founder membership
# as its final negative test. Restore the dedicated fixture before this flow.
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  UPDATE private.organization_memberships SET status='ACTIVE'
   WHERE organization_id='$ORG' AND user_id='$FOUNDER';
  UPDATE private.workspace_memberships SET status='ACTIVE'
   WHERE organization_id='$ORG' AND workspace_id='$WS' AND user_id IN ('$FOUNDER','$REQUESTER');"

create_file_request() {
  local request="$1" idem="$2" source_path="$3"
  local task="task-$request" mission="mission-$request"
  psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
    INSERT INTO public.happy_tenant_records
      (organization_id,workspace_id,user_id,entity_type,record_id,version,data)
    VALUES
      ('$ORG','$WS','$REQUESTER','MISSION','$mission',1,
        jsonb_build_object('id','$mission','status','READY','taskIds',jsonb_build_array('$task'))),
      ('$ORG','$WS','$REQUESTER','TASK','$task',1,
        jsonb_build_object('id','$task','missionId','$mission','status','READY','action','MODIFY',
          'executionCapability','FILE','executionInput',jsonb_build_object('operation','MODIFY','path','$source_path','content','approved'),
          'targetReference',jsonb_build_object('token','file-token','entityType','FILE','entityId','file-$request','confidence','HIGH','source','ACTIVE_CONTEXT')))
    ON CONFLICT (organization_id,workspace_id,user_id,entity_type,record_id) DO NOTHING;"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$REQUESTER';
    SELECT status || ':' || risk || ':' || approval_status || ':' ||
           required_approval_role || ':' || requires_approval::text
      FROM public.create_authenticated_execution_request(
        '$request','$task','$mission','$ORG','$WS',
        'FILE','MODIFY',
        jsonb_build_object('operation','MODIFY','path','$source_path','content','approved'),
        jsonb_build_object('token','file-token','entityType','FILE',
          'entityId','file-$request','confidence','HIGH','source','ACTIVE_CONTEXT'),
        '$idem'
      );
    COMMIT;" | grep -E '^(WAITING_APPROVAL|READY|CANCELLED):' | tail -n 1
}

decide_file_request() {
  local user="$1" request="$2" decision="$3"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$user';
    SELECT public.decide_authenticated_execution_request(
      '$request','$decision','founder file mutation decision'
    );
    COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

lookup_file_grant() {
  local user="$1" request="$2" digest="$3"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$user';
    SELECT count(*)::text || ':' || coalesce(max(grant_id::text),'')
      FROM public.resolve_authenticated_file_mutation_approval_grant(
        '$ORG','$WS','$request','task-$request','mission-$request','$REQUESTER',
        'file-$request','MODIFY','docs/plan.md',NULL,'$digest'
      );
    COMMIT;" | grep -E '^[0-9]+:' | tail -n 1
}

lookup_file_approver() {
  local user="$1" grant="$2"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$user';
    SELECT coalesce(max(approver_user_id::text),'') || ':' ||
           coalesce(max(organization_role),'') || ':' ||
           coalesce(max(workspace_role),'')
      FROM public.resolve_authenticated_file_mutation_approver_membership('$grant','$ORG','$WS');
    COMMIT;" | tail -n 1
}

consume_file_grant() {
  local user="$1" grant="$2" request="$3" digest="$4"
  psql "$DATABASE_URL" -XqAt -v ON_ERROR_STOP=1 -c "
    BEGIN;
    SET LOCAL ROLE authenticated;
    SET LOCAL request.jwt.claim.sub = '$user';
    SELECT public.consume_file_mutation_approval_grant(
      '$grant','$ORG','$WS','$request','task-$request','mission-$request',
      'file-$request','MODIFY','docs/plan.md',NULL,'$digest'
    );
    COMMIT;" | grep -E '^(t|f)$' | tail -n 1
}

actual="$(create_file_request "$REQUEST" 'idem-file-grant-flow-1' 'docs/plan.md')"
expect 'WAITING_APPROVAL:HIGH:PENDING:FOUNDER:true' "$actual" 'FILE mutation request requires founder approval'

actual="$(decide_file_request "$FOUNDER" "$REQUEST" 'APPROVED')"
expect t "$actual" 'founder approval and FILE grant issuance commit atomically'

digest="$(psql "$DATABASE_URL" -XqAt -c "SELECT input_digest FROM private.execution_requests WHERE request_id='$REQUEST';")"
grant_record="$(psql "$DATABASE_URL" -XqAt -F ':' -c "
  SELECT count(*)::text || ':' || coalesce(max(status),'') || ':' ||
         coalesce(max(approver_user_id::text),'') || ':' || coalesce(max(input_digest),'')
    FROM private.file_mutation_approval_grants WHERE request_id='$REQUEST';")"
expect "1:APPROVED:$FOUNDER:$digest" "$grant_record" 'grant is exact-digest-bound to persisted request and founder'

grant_id="$(psql "$DATABASE_URL" -XqAt -c "SELECT grant_id::text FROM private.file_mutation_approval_grants WHERE request_id='$REQUEST';")"
actual="$(lookup_file_grant "$REQUESTER" "$REQUEST" "$digest")"
expect "1:$grant_id" "$actual" 'only the named executor can discover the approved grant'

psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  UPDATE private.workspace_memberships SET status='REVOKED'
   WHERE organization_id='$ORG' AND workspace_id='$WS' AND user_id='$REQUESTER';"
actual="$(lookup_file_grant "$REQUESTER" "$REQUEST" "$digest")"
expect '0:' "$actual" 'revoked executor workspace membership hides the grant'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  UPDATE private.workspace_memberships SET status='ACTIVE'
   WHERE organization_id='$ORG' AND workspace_id='$WS' AND user_id='$REQUESTER';"

actual="$(lookup_file_approver "$REQUESTER" "$grant_id")"
expect "$FOUNDER:FOUNDER:OWNER" "$actual" 'executor resolves persisted active founder approver'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  UPDATE private.workspace_memberships SET status='REVOKED'
   WHERE organization_id='$ORG' AND workspace_id='$WS' AND user_id='$FOUNDER';"
actual="$(lookup_file_approver "$REQUESTER" "$grant_id")"
expect '::' "$actual" 'revoked approver workspace membership invalidates grant'
actual="$(consume_file_grant "$REQUESTER" "$grant_id" "$REQUEST" "$digest")"
expect f "$actual" 'consume denies revoked approver membership'
psql "$DATABASE_URL" -Xq -v ON_ERROR_STOP=1 -c "
  UPDATE private.workspace_memberships SET status='ACTIVE'
   WHERE organization_id='$ORG' AND workspace_id='$WS' AND user_id='$FOUNDER';"

actual="$(consume_file_grant "$REQUESTER" "$grant_id" "$REQUEST" "$digest")"
expect t "$actual" 'approved FILE grant is atomically consumed once'
actual="$(lookup_file_grant "$REQUESTER" "$REQUEST" "$digest")"
expect '0:' "$actual" 'consumed grant is no longer discoverable'
actual="$(consume_file_grant "$REQUESTER" "$grant_id" "$REQUEST" "$digest")"
expect f "$actual" 'consumed grant replay is denied'

actual="$(create_file_request 'req-file-grant-rejected-1' 'idem-file-grant-rejected-1' 'docs/rejected.md')"
expect 'WAITING_APPROVAL:HIGH:PENDING:FOUNDER:true' "$actual" 'second FILE request awaits founder decision'
actual="$(decide_file_request "$FOUNDER" 'req-file-grant-rejected-1' 'REJECTED')"
expect t "$actual" 'founder rejection is recorded'
rejected_count="$(psql "$DATABASE_URL" -XqAt -c "SELECT count(*) FROM private.file_mutation_approval_grants WHERE request_id='req-file-grant-rejected-1';")"
expect 0 "$rejected_count" 'rejected FILE request creates no grant'

actual="$(create_file_request 'req-file-grant-unsafe-1' 'idem-file-grant-unsafe-1' '../secrets.txt')"
expect 'WAITING_APPROVAL:HIGH:PENDING:FOUNDER:true' "$actual" 'unsafe path request awaits approval'
actual="$(decide_file_request "$FOUNDER" 'req-file-grant-unsafe-1' 'APPROVED')"
expect f "$actual" 'path traversal is rejected before approval state changes'
unsafe_state="$(psql "$DATABASE_URL" -XqAt -c "SELECT status || ':' || approval_status FROM private.execution_requests WHERE request_id='req-file-grant-unsafe-1';")"
expect 'WAITING_APPROVAL:PENDING' "$unsafe_state" 'unsafe path leaves execution request pending'
unsafe_count="$(psql "$DATABASE_URL" -XqAt -c "SELECT count(*) FROM private.file_mutation_approval_grants WHERE request_id='req-file-grant-unsafe-1';")"
expect 0 "$unsafe_count" 'unsafe path creates no FILE grant'

echo "PostgreSQL FILE grant approval issuance, lookup, approver, consume and replay: PASS"
