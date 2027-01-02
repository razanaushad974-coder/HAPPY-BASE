import assert from "node:assert/strict";
import { requiresMissionApproval } from "../../../core/mission/approval-policy";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/workspace/missions/route.ts", "utf8");
const approvalPolicy = readFileSync("src/core/mission/approval-policy.ts", "utf8");
const missionOrchestrator = readFileSync("src/core/mission/orchestrator.ts", "utf8");
const supabaseAdapter = readFileSync("src/core/persistence/adapters/supabase-tenant-adapter.ts", "utf8");
const atomicMissionMigration = readFileSync("supabase/migrations/20261223100000_0032_atomic_mission_graph_create.sql", "utf8");

// A browser can tamper with the submitted plan. Only a small allowlist of
// non-mutating steps may use the no-approval path, regardless of client flags.
const safeStep = (action: "UNDERSTAND" | "RESEARCH" | "TEST" | "VERIFY") => ({
  id: action,
  order: 1,
  action,
  title: action,
  description: "safe test step",
  dependencies: [],
  requiresApproval: false,
  risk: "LOW" as const,
  verificationRequired: true,
});
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [safeStep("RESEARCH")] }), false);
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [safeStep("VERIFY")] }), false);
// TEST may invoke arbitrary code or external tooling; require explicit approval.
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [safeStep("TEST")] }), true);
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [{ ...safeStep("RESEARCH"), action: "DELETE" }] }), true);
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [{ ...safeStep("RESEARCH"), action: "DB_SELECT" }] }), true);
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [{ ...safeStep("RESEARCH"), requiresApproval: true }] }), true);
assert.equal(requiresMissionApproval({ risk: "LOW", steps: [{ ...safeStep("RESEARCH"), risk: "HIGH" }] }), true);
assert.equal(requiresMissionApproval({ risk: "HIGH", steps: [safeStep("RESEARCH")] }), true);

// Contract-level checks complement the TypeScript build. The route must bind
// every read/write to the request JWT and independently verified membership.
assert.match(route, /resolveSupabaseRequestTenantContext/);
assert.match(route, /createClient\(\)/);
assert.match(route, /tenant\.context\.actor\.userId/);
assert.match(route, /SupabaseTenantPersistenceAdapter/);
assert.match(route, /const MAX_TASKS = 500/);
assert.match(route, /new MissionOrchestrator\(\)\.createDurable/);
assert.match(route, /readBoundedJsonRequest/);
assert.match(route, /MAX_CREATE_BODY_BYTES/);
assert.match(route, /ORIGIN_NOT_ALLOWED/);
assert.match(route, /UNSUPPORTED_MEDIA_TYPE/);
assert.match(route, /INVALID_EXECUTION_PLAN/);
assert.match(route, /ALLOWED_EXECUTION_CAPABILITIES/);
assert.match(route, /step\.executionCapability as PlanStep\["executionCapability"\]/);
assert.match(route, /step\.executionInput as Record<string, unknown>/);
assert.match(route, /step\.executionInput !== undefined && step\.executionCapability === undefined/);
assert.match(route, /requiresMissionApproval\(plan\)/);
assert.match(route, /approval-policy/);
assert.match(approvalPolicy, /plan\.risk !== "LOW"/);
assert.match(approvalPolicy, /AUTO_EXECUTION_SAFE_ACTIONS/);
assert.match(approvalPolicy, /!AUTO_EXECUTION_SAFE_ACTIONS\.has\(step\.action\)/);
assert.match(route, /status: requiresApproval \? "WAITING_APPROVAL" : plan\.status/);
assert.match(route, /MISSION_CREATED_WAITING_APPROVAL/);
assert.match(route, /FOUNDER_DECISION_REQUIRED/);
assert.match(route, /MISSION_CREATED_WAITING_APPROVAL/);
assert.match(route, /approvalWorkflow: requiresApproval \? "FOUNDER_DECISION_REQUIRED" : "NOT_REQUIRED"/);
assert.match(route, /ATOMIC_MISSION_PERSISTENCE_NOT_DEPLOYED/);
assert.match(missionOrchestrator, /createMissionGraph/);
// An acknowledged durable worker outcome may complete only tasks that do not
// require a separate persisted verification/evidence decision.
assert.match(missionOrchestrator, /result\.result\.outcome === "ACKNOWLEDGED"/);
assert.match(missionOrchestrator, /!candidate\.task\.verificationRequired/);
assert.match(missionOrchestrator, /status: "VERIFYING"/);
// ACKNOWLEDGED must move verification-gated tasks into VERIFYING, but only
// non-gated tasks may then move directly to COMPLETED.
assert.match(missionOrchestrator, /if \(result\.status === "PROCESSED"[\s\S]*?if \(!candidate\.task\.verificationRequired\)/);
assert.match(missionOrchestrator, /persistedTask\.data\.status === "RUNNING"[\s\S]*?status: "VERIFYING"/);
assert.match(missionOrchestrator, /status: "COMPLETED"/);
assert.match(missionOrchestrator, /verificationRequired/);

assert.match(supabaseAdapter, /happy_create_mission_graph/);
assert.match(atomicMissionMigration, /happy_create_mission_graph/);
assert.match(atomicMissionMigration, /happy_lock_active_tenant_scope/);
assert.match(atomicMissionMigration, /MISSION_GRAPH_CYCLE/);
assert.match(atomicMissionMigration, /happy_tenant_scope_rpc_owner/);
assert.match(atomicMissionMigration, /grant execute on function public\.happy_create_mission_graph/);

assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);
assert.doesNotMatch(route, /\.from\(["']happy_tenant_records/);


assert.match(route, /view !== "approvals"/);
assert.match(route, /list_authenticated_mission_approvals/);
assert.match(route, /MISSION_APPROVAL_INBOX_READ/);
assert.match(route, /export async function PATCH\(request: NextRequest\)/);
assert.match(route, /MAX_APPROVAL_BODY_BYTES/);
assert.match(route, /decide_authenticated_mission_approval/);
assert.match(route, /p_organization_id: tenant\.context\.organizationId/);
assert.match(route, /p_workspace_id: tenant\.context\.workspaceId/);
assert.match(route, /p_expected_mission_version: Number\(expectedMissionVersion\)/);
assert.match(route, /p_decision: decision/);
assert.match(route, /MISSION_APPROVAL_VERSION_CONFLICT/);
assert.match(route, /MISSION_APPROVAL_NOT_AUTHORIZED/);
assert.match(route, /MISSION_APPROVAL_NOT_DEPLOYED/);
assert.match(route, /INVALID_MISSION_APPROVAL/);
assert.match(route, /expectedMissionVersion/);
assert.doesNotMatch(route, /body\.role|body\.userId|body\.approverId|service_role/i);


const approvalUi = readFileSync("src/app/workspace/workspace-mission-approvals.tsx", "utf8");
const missionBoard = readFileSync("src/app/workspace/workspace-mission-board.tsx", "utf8");
assert.match(missionBoard, /WorkspaceMissionApprovals tenant=\{tenant\}/);
assert.match(approvalUi, /view: "approvals"/);
assert.match(approvalUi, /expectedMissionVersion: item\.missionVersion/);
assert.match(approvalUi, /decision === "APPROVED"/);
assert.match(approvalUi, /MISSION_APPROVAL_INBOX_FAILED/);
assert.match(approvalUi, /MISSION_APPROVAL_DECISION_FAILED/);
assert.match(approvalUi, /const refreshed = await refresh\(\)/);
assert.match(approvalUi, /was recorded, but the inbox could not refresh/);
assert.match(approvalUi, /Decisions are submitted to the authenticated server route/);
assert.doesNotMatch(approvalUi, /SUPABASE_SERVICE_ROLE_KEY|service_role|localStorage/);

console.log("Authenticated workspace mission route contract: PASS");
