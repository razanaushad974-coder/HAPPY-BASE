import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/workspace/missions/route.ts", "utf8");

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
assert.match(route, /APPROVAL_REQUIRED_ACTIONS/);
assert.match(route, /plan\.risk !== "LOW"/);
assert.match(route, /status: requiresApproval \? "WAITING_APPROVAL" : plan\.status/);
assert.match(route, /MISSION_CREATED_WAITING_APPROVAL/);
assert.match(route, /NOT_YET_CONNECTED_FAIL_CLOSED/);
assert.match(route, /ATOMIC_MISSION_PERSISTENCE_NOT_DEPLOYED/);
assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);
assert.doesNotMatch(route, /\.from\(["']happy_tenant_records/);


assert.match(route, /view !== "approvals" && view !== "recovery"/);
assert.match(route, /view === "recovery" && !UUID_PATTERN\.test/);
assert.match(route, /view !== "recovery" && request\.nextUrl\.searchParams\.has\("missionId"\)/);
assert.match(route, /assessPersistedMissionRecovery\(scope, missionId, persistence\)/);
assert.match(route, /status: "MISSION_RECOVERY_ASSESSED"/);
assert.match(route, /MISSION_RECOVERY_ASSESSMENT_FAILED/);
assert.match(route, /MISSION_RECOVERY_MISSION_NOT_FOUND/);
const recoveryView = route.match(/if \(view === "recovery"\) \{([\s\S]*?)\n    \}/);
assert.ok(recoveryView, "Recovery view must have a bounded route branch.");
assert.doesNotMatch(recoveryView[1], /\.create\(|\.update\(|\.delete\(|runOneRecoveredDispatch|runOnePendingDispatch/);

assert.doesNotMatch(route, /service_role/i);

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


assert.match(route, /function hasExactKeys\(/);
assert.match(route, /function isResolvedReference\(/);
assert.match(route, /function hasValidPlanStepGraph\(/);
assert.match(route, /function hasBoundPlanReferences\(/);
assert.match(route, /byToken\.has\(reference\.token\)/);
assert.match(route, /declared\.entityType === target\.entityType/);
assert.match(route, /declared\.entityId === target\.entityId/);
assert.match(route, /!hasBoundPlanReferences\(/);
assert.match(route, /!isStringArray\(plan\.unresolvedQuestions\) \|\| plan\.unresolvedQuestions\.length > 0/);

assert.match(route, /plan\.resolvedReferences\.every\(isResolvedReference\)/);
assert.match(route, /step\.targetReference !== undefined && !isResolvedReference\(step\.targetReference\)/);
assert.match(route, /if \(!hasValidPlanStepGraph\(steps\)\) return null/);
assert.match(route, /dependency === step\.id/);
assert.match(route, /!byId\.has\(dependency\)/);

console.log("Authenticated workspace mission route contract: PASS");
