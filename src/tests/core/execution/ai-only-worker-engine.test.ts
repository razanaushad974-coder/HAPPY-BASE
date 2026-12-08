import assert from "node:assert/strict";
import { createAiOnlyExecutionEngine } from "../../../core/execution/ai-only-worker-engine";
import type { ExecutionRequest } from "../../../core/execution/types";

function request(capability: ExecutionRequest["capability"]): ExecutionRequest {
  return {
    id: "request-1",
    missionId: "mission-1",
    taskId: "task-1",
    capability,
    action: capability === "AI" ? "UNDERSTAND" : "EXECUTE",
    input: { command: "Summarize the supplied text." },
    requiresApproval: true,
    approved: true,
    risk: "HIGH",
    createdAt: new Date(0).toISOString(),
  };
}

async function main(): Promise<void> {
  const engine = createAiOnlyExecutionEngine();

  const nonAi = await engine.execute(request("CODE"));
  assert.equal(nonAi.status, "NOT_YET_CONNECTED");
  assert.match(nonAi.error ?? "", /No execution adapter registered for CODE/);

  // AI remains registered, but this test deliberately supplies no provider
  // secret and therefore verifies fail-closed behavior rather than a live call.
  const ai = await engine.execute(request("AI"));
  assert.equal(ai.status, "NOT_YET_CONNECTED");
  assert.match(ai.error ?? "", /AI adapter is NOT_YET_CONNECTED/);

  console.log("AI-only worker execution engine: PASS");
}

void main();
