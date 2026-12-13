import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261218_atomic_mission_graph_rpc_candidate.sql",
  "utf8",
);

// This is a design-only candidate. The test protects its security and atomicity
// contract without implying that the SQL has been deployed or activated.
assert.match(sql, /STATUS: DESIGN ONLY[\s\S]*DO NOT APPLY TO HOSTED\/SHARED\/PRODUCTION/i);
assert.match(sql, /create or replace function public\.happy_create_mission_graph/i);
assert.match(sql, /create or replace function public\.happy_transition_mission_task_atomic/i);
assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(p_organization_id, p_workspace_id\)/i);
assert.match(sql, /entity_type, record_id, version, data[\s\S]*'MISSION'[\s\S]*'TASK'/i);
assert.match(sql, /jsonb_array_elements\(p_tasks\)/i);
assert.match(sql, /MISSION_TASK_GRAPH_MISMATCH/i);
assert.match(sql, /MISSION_DEPENDENCY_OUTSIDE_GRAPH/i);
assert.match(sql, /for update/i);
assert.match(sql, /p_expected_mission_version/i);
assert.match(sql, /p_expected_task_version/i);
assert.match(sql, /VERSION_CONFLICT/i);
assert.match(sql, /verificationRequired[\s\S]*PASSED_VERIFICATION_REQUIRED/i);
assert.match(sql, /VERIFICATION_EVIDENCE_BINDING_MISMATCH/i);
assert.match(sql, /update public\.happy_tenant_records[\s\S]*set data = p_next_task,[\s\S]*version = version \+ 1[\s\S]*entity_type = 'TASK'/i);
assert.match(sql, /update public\.happy_tenant_records[\s\S]*set data = p_next_mission,[\s\S]*version = version \+ 1[\s\S]*entity_type = 'MISSION'/i);
assert.match(sql, /revoke all on function public\.happy_create_mission_graph[\s\S]*from public, anon, authenticated, service_role/i);
assert.match(sql, /revoke all on function public\.happy_transition_mission_task_atomic[\s\S]*from public, anon, authenticated, service_role/i);
assert.doesNotMatch(sql, /grant execute on function public\.happy_(?:create_mission_graph|transition_mission_task_atomic)/i);
assert.doesNotMatch(sql, /grant .* to service_role/i);

console.log("Atomic mission graph RPC SQL contract: PASS");
