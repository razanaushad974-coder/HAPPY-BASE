import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261218_atomic_mission_graph_rpc_candidate.sql",
  "utf8",
);
const acl = readFileSync(
  "supabase/drafts/20261219_atomic_mission_graph_rpc_owner_privileges_candidate.sql",
  "utf8",
);
const genericGuard = readFileSync(
  "supabase/drafts/20261220_generic_tenant_record_mission_guard_candidate.sql",
  "utf8",
);

// Design-only contract checks; these tests do not imply SQL deployment.
assert.match(sql, /STATUS: DESIGN ONLY[\s\S]*DO NOT APPLY TO HOSTED\/SHARED\/PRODUCTION/i);
assert.match(sql, /create or replace function public\.happy_create_mission_graph/i);
assert.match(sql, /create or replace function public\.happy_transition_mission_task_atomic/i);
assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(p_organization_id, p_workspace_id\)/i);
assert.match(sql, /entity_type, record_id, version, data[\s\S]*'MISSION'[\s\S]*'TASK'/i);
assert.match(sql, /jsonb_array_elements\(p_tasks\)/i);
assert.match(sql, /MISSION_TASK_GRAPH_MISMATCH/i);
assert.match(sql, /MISSION_DEPENDENCY_OUTSIDE_GRAPH/i);
assert.match(sql, /MISSION_DEPENDENCY_CYCLE/i);
assert.match(sql, /MISSION_APPROVAL_REQUIRED/i);
assert.match(sql, /'WAITING_APPROVAL','READY'/i);
assert.match(sql, /task->>'status' is distinct from 'PENDING'/i);
assert.match(sql, /task->>'action' not in[\s\S]*'DB_TRANSACTION'/i);
assert.match(sql, /nullif\(btrim\(p_mission->>'goal'\), ''\) is null/i);
assert.match(sql, /nullif\(btrim\(task->>'action'\), ''\) is null/i);
assert.match(sql, /requiresApproval[\s\S]*DB_INSERT[\s\S]*is not true/i);
assert.match(sql, /dependentTaskIds[\s\S]*dependencyIds/i);
assert.match(sql, /count\(distinct \(task->>'order'\)::integer\)/i);
assert.match(sql, /completedTaskIds[\s\S]*jsonb_array_length\(p_mission->'completedTaskIds'\) <> 0/i);
assert.match(sql, /rootTaskIds[\s\S]*MISSION_TASK_GRAPH_MISMATCH/i);
assert.match(sql, /with recursive edges\(task_id, dependency_id\)/i);
assert.match(sql, /for v_graph_task in/i);
assert.match(sql, /MISSION_TASK_IMMUTABLE_FIELDS_CHANGED/i);
assert.match(sql, /MISSION_IMMUTABLE_FIELDS_CHANGED/i);
assert.match(sql, /MISSION_NOT_EXECUTABLE/i);
assert.match(sql, /MISSION_DEPENDENCIES_NOT_COMPLETED/i);
assert.match(sql, /MISSION_AGGREGATE_MISMATCH/i);
assert.match(sql, /p_expected_mission_version is null or p_expected_task_version is null/i);
assert.ok(sql.includes("v_mission.data->>'status' = 'BLOCKED'"));
assert.ok(sql.includes("v_expected_mission_status := 'READY'"));
assert.ok(sql.includes("jsonb_agg(record_id"));
assert.ok(sql.includes("v_current_task_status = 'PENDING' and v_next_task_status in ('READY','RUNNING','BLOCKED','CANCELLED')"));
assert.match(sql, /for update/i);
assert.match(sql, /p_expected_mission_version/i);
assert.match(sql, /p_expected_task_version/i);
assert.match(sql, /VERSION_CONFLICT/i);
assert.match(sql, /verificationRequired[\s\S]*PASSED_VERIFICATION_REQUIRED/i);
assert.match(sql, /UNEXPECTED_VERIFICATION_REQUEST_BINDING/i);
assert.match(sql, /VERIFICATION_EVIDENCE_BINDING_MISMATCH/i);
assert.match(sql, /v_request\.data->>'id' is distinct from p_verification_request_id/i);
assert.match(sql, /criteria\.value->>'description'[\s\S]*criteria\.value->>'expected'[\s\S]*criteria\.value->'required'/i);
assert.match(sql, /not exists \([\s\S]*criteria\.value->'required' = 'true'::jsonb/i);
assert.match(sql, /data->>'requestId' = p_verification_request_id[\s\S]*record_id = data->>'id'/i);
assert.match(sql, /pg_input_is_valid\(data->>'verifiedAt', 'timestamptz'\)/i);
assert.match(sql, /v_verification\.data->>'confidence' is distinct from 'HIGH'/i);
assert.match(sql, /passedCriteria[\s\S]*failedCriteria[\s\S]*partialCriteria[\s\S]*jsonb_array_length\(v_request\.data->'criteria'\)/i);
assert.match(sql, /v_evidence\.data->>'id' is distinct from v_evidence_id/i);
assert.match(sql, /v_evidence\.data->>'executionRequestId'[\s\S]*v_request\.data->>'executionRequestId'/i);
assert.match(sql, /entity_type = 'VERIFICATION'[\\s\\S]*data->>'requestId' = p_verification_request_id[\\s\\S]*record_id = data->>'id'/i);
assert.match(sql, /order by \(record_id = p_verification_request_id\) desc[\\s\\S]*verifiedAt/i);
assert.match(sql, /pg_input_is_valid\(data->>'verifiedAt', 'timestamptz'\)/i);
assert.match(sql, /v_request\.data->'criteria'[\\s\\S]*criteria\.value->'required' = 'true'::jsonb/i);
assert.match(sql, /v_verification\.data->>'confidence' is distinct from 'HIGH'/i);
assert.match(sql, /passedCriteria[\\s\\S]*failedCriteria[\\s\\S]*partialCriteria[\\s\\S]*jsonb_array_length\(v_request\.data->'criteria'\)/i);
assert.match(sql, /v_evidence\.data->>'id' is distinct from v_evidence_id/i);
assert.match(sql, /v_evidence\.data->>'executionRequestId'[\\s\\S]*v_request\.data->>'executionRequestId'/i);
assert.match(sql, /update public\.happy_tenant_records[\s\S]*set data = p_next_task,[\s\S]*version = version \+ 1[\s\S]*entity_type = 'TASK'/i);
assert.match(sql, /update public\.happy_tenant_records[\s\S]*set data = p_next_mission,[\s\S]*version = version \+ 1[\s\S]*entity_type = 'MISSION'/i);
assert.match(sql, /revoke all on function public\.happy_create_mission_graph[\s\S]*from public, anon, authenticated, service_role/i);
assert.match(sql, /create table if not exists private\.mission_task_transition_events/i);
assert.match(sql, /before update or delete on private\.mission_task_transition_events/i);
assert.match(sql, /before truncate on private\.mission_task_transition_events[\s\S]*for each statement/i);
assert.match(sql, /MISSION_TASK_TRANSITION_EVIDENCE_IS_APPEND_ONLY/i);
assert.match(sql, /revoke all on function private\.reject_mission_task_transition_event_mutation\(\)[\s\S]*from public, anon, authenticated, service_role/i);
assert.match(sql, /insert into private\.mission_task_transition_events[\s\S]*p_expected_mission_version \+ 1[\s\S]*p_expected_task_version \+ 1/i);
assert.match(sql, /Append immutable audit evidence in this same PostgreSQL transaction/i);
assert.match(sql, /mission_version_after = mission_version_before \+ 1/i);
assert.match(sql, /task_version_after = task_version_before \+ 1/i);
assert.match(sql, /create unique index if not exists mission_task_transition_events_version_uidx[\\s\\S]*task_version_after/i);
assert.match(sql, /revoke all on function public\.happy_transition_mission_task_atomic[\s\S]*from public, anon, authenticated, service_role/i);
assert.doesNotMatch(sql, /grant execute on function public\.happy_(?:create_mission_graph|transition_mission_task_atomic)/i);
assert.doesNotMatch(sql, /grant .* to service_role/i);

assert.match(acl, /STATUS: DESIGN ONLY[\s\S]*DO NOT APPLY TO HOSTED\/SHARED\/PRODUCTION/i);
assert.match(acl, /happy_mission_graph_rpc_owner/i);
assert.match(acl, /NOLOGIN[\s\S]*NOINHERIT[\s\S]*NOSUPERUSER/i);
assert.match(acl, /alter function public\.happy_create_mission_graph[\s\S]*owner to happy_mission_graph_rpc_owner/i);
assert.match(acl, /alter function public\.happy_transition_mission_task_atomic[\s\S]*owner to happy_mission_graph_rpc_owner/i);
assert.match(acl, /grant execute on function public\.happy_create_mission_graph[\s\S]*to authenticated/i);
assert.match(acl, /grant execute on function public\.happy_transition_mission_task_atomic[\s\S]*to authenticated/i);
assert.match(acl, /from public, anon, authenticated, service_role/i);
assert.match(acl, /has_function_privilege\('service_role'/i);
assert.match(acl, /has_table_privilege\('authenticated',[\s\S]*'INSERT'/i);
assert.match(acl, /revoke create on schema public from happy_mission_graph_rpc_owner/i);
assert.match(acl, /grant insert \([\s\S]*actor_user_id[\s\S]*\) on private\.mission_task_transition_events to happy_mission_graph_rpc_owner/i);
assert.match(acl, /create policy happy_mission_task_transition_event_insert[\s\S]*actor_user_id = private\.happy_current_authenticated_user_id\(\)/i);
assert.match(acl, /MISSION_TASK_TRANSITION_EVIDENCE_IS_APPEND_ONLY/i);
assert.match(acl, /Mission task transition audit is not append-only for RPC owner/i);
assert.match(acl, /grant update \(data, version, updated_at\)/i);
assert.match(acl, /entity_type in \('MISSION','TASK','VERIFICATION_REQUEST','VERIFICATION','EVIDENCE'\)/i);
assert.match(acl, /entity_type in \('MISSION','TASK'\)/i);
assert.match(acl, /has_table_privilege\('happy_mission_graph_rpc_owner',[\s\S]*'DELETE'/i);
assert.match(acl, /has_table_privilege\('happy_mission_graph_rpc_owner',[\s\S]*'private\.organizations',[\s\S]*'SELECT'/i);

assert.match(genericGuard, /STATUS: DESIGN ONLY[\s\S]*DO NOT APPLY TO HOSTED\/SHARED\/PRODUCTION/i);
assert.match(genericGuard, /create or replace function public\.happy_create_tenant_record/i);
assert.match(genericGuard, /create or replace function public\.happy_update_tenant_record/i);
assert.match(genericGuard, /create or replace function public\.happy_delete_tenant_record/i);
assert.equal((genericGuard.match(/MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC/g) || []).length, 3);

const approvalHarness = readFileSync(
  "scripts/security/supabase-local-mission-approval-integration.sh",
  "utf8",
);
assert.match(approvalHarness, /REVOKE INSERT \([\s\S]*mission_task_transition_events FROM happy_mission_graph_rpc_owner/i);
assert.match(approvalHarness, /verification_required=\"\$\{4:-false\}\"/i);
assert.match(approvalHarness, /verification-result-generated-\$suffix/i);
assert.match(approvalHarness, /record_id,version,data[\\s\\S]*'VERIFICATION'[\\s\\S]*:'result_id'/i);
assert.match(approvalHarness, /data->>'requestId'[\\s\\S]*COMPLETED\|6\|COMPLETED\|5\|1/i);
assert.match(approvalHarness, /Generated verification-result ID must resolve through requestId/i);

assert.match(approvalHarness, /Mission transition unexpectedly succeeded without audit INSERT privilege/i);
assert.match(approvalHarness, /Audit failure did not roll back mission\/task versions/i);
assert.match(approvalHarness, /Stale mission transition replay unexpectedly succeeded/i);
assert.match(approvalHarness, /Stale transition replay changed durable state\/evidence/i);
assert.match(approvalHarness, /VERSION_CONFLICT/i);
assert.match(approvalHarness, /\[\[ "\$rollback_state" == "3\|2\|1" \]\]/i);
assert.match(approvalHarness, /GRANT INSERT \([\s\S]*mission_task_transition_events TO happy_mission_graph_rpc_owner/i);

console.log("Atomic mission graph RPC SQL + owner/ACL contract: PASS");