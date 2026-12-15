import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/workspace/commands/route.ts", "utf8");
const ui = readFileSync("src/app/workspace/workspace-command-center.tsx", "utf8");
const runtime = readFileSync("src/app/workspace/workspace-runtime-client.tsx", "utf8");
const missionBoard = readFileSync("src/app/workspace/workspace-mission-board.tsx", "utf8");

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
assert.match(route, /resolveContext\(/);\nassert.match(route, /resolvedReferences: contextResolution\.resolvedReferences/);\nassert.match(route, /contextResolution\.requiresClarification/);\nassert.match(route, /status: "NEEDS_CLARIFICATION" as const/);\nassert.match(route, /nextAction: requiresClarification \? "CLARIFY_REFERENCE"/);
assert.match(route, /executionStarted: false/);
assert.doesNotMatch(route, /createDurable|decide_authenticated_mission_approval|runDurableWorkerLoop/);

assert.match(ui, /fetch\("\/api\/workspace\/commands"/);
assert.match(ui, /Understand & plan/);
assert.match(ui, /PLAN PREVIEW/);
assert.match(ui, /Review complete — create mission/);
assert.match(ui, /fetch\("\/api\/workspace\/missions"/);
assert.match(ui, /plan: planResult\.plan/);
assert.match(ui, /No task was executed/);
assert.match(ui, /planResult\.plan\.status !== "READY" && planResult\.plan\.status !== "WAITING_APPROVAL"/);
assert.doesNotMatch(ui, /\/api\/execution|approveMission|executeTask|runWorker/i);
assert.match(runtime, /<WorkspaceCommandCenter key=\{tenant \? `\$\{tenant\.organizationId\}:\$\{tenant\.workspaceId\}` : "locked"\} tenant=\{tenant\}\/>/);
assert.match(runtime, /<WorkspaceMissionBoard key=\{tenant \? `\$\{tenant\.organizationId\}:\$\{tenant\.workspaceId\}` : "locked"\} tenant=\{tenant\}\/>/);
assert.match(missionBoard, /\/api\/workspace\/missions/);
assert.match(missionBoard, /method: "GET"/);
assert.match(missionBoard, /mission\.progressPercent/);
assert.match(missionBoard, /task\.status/);
assert.doesNotMatch(missionBoard, /method: "PATCH"|method: "POST"|approveMission|executeTask|runWorker/i);
assert.match(runtime, /<MemoryPanel key=\{tenant \? `\$\{tenant\.organizationId\}:\$\{tenant\.workspaceId\}` : "locked"\} tenant=\{tenant\}\/>/);

console.log("Workspace command understanding and review contract: PASS");
