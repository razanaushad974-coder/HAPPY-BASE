import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/workspace/commands/route.ts", "utf8");
const ui = readFileSync("src/app/workspace/workspace-command-center.tsx", "utf8");
const runtime = readFileSync("src/app/workspace/workspace-runtime-client.tsx", "utf8");
const missionBoard = readFileSync("src/app/workspace/workspace-mission-board.tsx", "utf8");
const missionsRoute = readFileSync("src/app/api/workspace/missions/route.ts", "utf8");
const executionRequestDecision = readFileSync("src/app/api/execution/requests/[requestId]/decision/route.ts", "utf8");
const fileGrantCreate = readFileSync("src/app/api/execution/requests/[requestId]/file-grant/route.ts", "utf8");

assert.match(route, /export async function POST\(request: NextRequest\)/);
assert.match(route, /readBoundedJsonRequest\(request, MAX_BODY_BYTES\)/);
assert.match(route, /request\.headers\.get\("origin"\)/);
assert.match(route, /resolveSupabaseRequestTenantContext/);
assert.match(route, /auth\.getUser\(\)/);
assert.match(route, /tenant\.context\.actor\.userId !== authData\.user\.id/);
assert.match(route, /new AsyncPersistentMemoryService\(scope, persistence\)/);
assert.match(route, /memory\.search\(\{ text: commandResult\.command\.normalizedInput, limit: 20 \}\)/);
assert.match(route, /sensitiveMemory\.test\(item\.key\)/);
assert.match(route, /opaqueCredential\.test\(item\.value\)/);
assert.match(route, /new ReasoningOrchestrator\(\)\.createAIExecutionPlan/);
assert.match(route, /resolveContext\(/);
assert.match(route, /activeMissionId/);
assert.match(route, /activeTaskId/);
assert.ok(route.includes('persistence.get<Mission>(scope, "MISSION"'));
assert.ok(route.includes('persistence.get<MissionTask>(scope, "TASK"'));
assert.ok(route.includes("parent.data.taskIds.includes(activeTaskId)"));
assert.ok(ui.includes("...(activeMissionId ? { activeMissionId } : {})"));
assert.ok(ui.includes("...(activeTaskId ? { activeTaskId } : {})"));
assert.match(runtime, /setActiveMissionId/);
assert.match(runtime, /setActiveTaskId/);
assert.ok(missionBoard.includes("onSelectActiveContext(mission.id, task.id)"));
assert.ok(missionBoard.includes("onSelectActiveContext(mission.id, null)"));
assert.ok(missionBoard.includes("onSelectActiveContext(null, null)"));
assert.ok(missionBoard.includes("Clear active context"));
assert.match(route, /resolvedReferences: contextResolution\.resolvedReferences/);
assert.match(route, /contextResolution\.requiresClarification/);
assert.match(route, /status: "NEEDS_CLARIFICATION" as const/);
assert.match(route, /nextAction: requiresClarification \? "CLARIFY_REFERENCE"/);
assert.match(route, /executionStarted: false/);
assert.doesNotMatch(route, /createDurable|decide_authenticated_mission_approval|runDurableWorkerLoop/);

// Mission creation must reject unresolved plans, malformed references, duplicate
// step identities/orders and dependency references outside the submitted plan.
assert.match(missionsRoute, /plan\.unresolvedQuestions\.length !== 0/);
assert.match(missionsRoute, /!plan\.resolvedReferences\.every\(isResolvedReference\)/);
assert.match(missionsRoute, /step\.targetReference !== undefined && !isResolvedReference\(step\.targetReference\)/);
assert.match(missionsRoute, /new Set\(steps\.map\(\(step\) => step\.id\)\)\.size !== steps\.length/);
assert.match(missionsRoute, /new Set\(steps\.map\(\(step\) => step\.order\)\)\.size !== steps\.length/);
assert.match(missionsRoute, /step\.dependencies\.some\(\(dependencyId\) => dependencyId === step\.id \|\| !stepIds\.has\(dependencyId\)\)/);
assert.match(missionsRoute, /function hasPlanDependencyCycle\(steps: readonly PlanStep\[\]\): boolean/);
assert.match(missionsRoute, /if \(hasPlanDependencyCycle\(steps\)\) return null/);
assert.match(missionsRoute, /new Set\(parsed\.resolvedReferences\.map\(\(reference\) => reference\.token\)\)\.size !== parsed\.resolvedReferences\.length/);
assert.match(missionsRoute, /requiresMissionApproval\(plan\)/);
assert.match(missionsRoute, /status: requiresApproval \? "WAITING_APPROVAL" : plan\.status/);
assert.match(missionsRoute, /approvalWorkflow: requiresApproval \? "FOUNDER_DECISION_REQUIRED" : "NOT_REQUIRED"/);
assert.match(missionsRoute, /decide_authenticated_mission_approval/);
assert.match(missionsRoute, /export async function PATCH\(request: NextRequest\)/);
assert.match(missionsRoute, /MISSION_APPROVAL_RECORDED/);
// Mission-level approval and FILE execution-request approval are distinct
// workflows. Mission creation/approval must not silently mint FILE grants.
assert.doesNotMatch(missionsRoute, /create_authenticated_file_mutation_approval_grant|file-grant/);
assert.match(executionRequestDecision, /decide_authenticated_execution_request/);
assert.match(executionRequestDecision, /dispatch: "NOT_DISPATCHED"/);
assert.match(fileGrantCreate, /createOrGetGrant\(requestId, ttlSeconds\)/);
assert.match(fileGrantCreate, /dispatch: "NOT_DISPATCHED"/);

assert.match(ui, /fetch\("\/api\/workspace\/commands"/);
assert.match(ui, /Understand & plan/);
assert.match(ui, /PLAN PREVIEW/);
assert.match(ui, /Review complete — create mission/);
assert.match(ui, /planActiveContextKey !== activeContextKey/);
assert.match(ui, /previousActiveContextKey/);
assert.match(ui, /fetch\("\/api\/workspace\/missions"/);
assert.match(ui, /plan: planResult\.plan/);
assert.match(ui, /No task was executed/);
assert.match(ui, /planResult\.plan\.status !== "READY" && planResult\.plan\.status !== "WAITING_APPROVAL"/);
assert.doesNotMatch(ui, /\/api\/execution|approveMission|executeTask|runWorker/i);
assert.match(runtime, /<WorkspaceCommandCenter key=\{tenantKey\} tenant=\{tenant\} activeMissionId=\{activeMissionId\} activeTaskId=\{activeTaskId\} onMissionCreated=\{onMissionChanged\}\/>/);
assert.ok(runtime.includes("<WorkspaceMissionBoard key={tenantKey} tenant={tenant} activeMissionId={activeMissionId} activeTaskId={activeTaskId} onSelectActiveContext={selectActiveContext} refreshKey={missionRefreshKey} onMissionChanged={onMissionChanged}/>"));
assert.match(missionBoard, /\/api\/workspace\/missions/);
assert.match(missionBoard, /method: "GET"/);
assert.match(missionBoard, /mission\.progressPercent/);
assert.match(missionBoard, /task\.status/);
assert.doesNotMatch(missionBoard, /method: "PATCH"|approveMission|executeTask|runWorker/i);
assert.match(missionBoard, /method: "POST"/);
assert.match(missionBoard, /fetch\("\/api\/execution\/requests"/, "The board may create an immutable execution request, but must not approve or dispatch it.");
assert.match(missionBoard, /payload\.dispatch \?\? "NOT_DISPATCHED"/);
assert.doesNotMatch(missionBoard, /\/api\/execution\/requests\/[^"]+\/decision|\/api\/execution\/dispatch|runDurableWorkerLoop/);
assert.ok(runtime.includes("<MemoryPanel key={tenantKey} tenant={tenant}/>"));

console.log("Workspace command understanding and review contract: PASS");
