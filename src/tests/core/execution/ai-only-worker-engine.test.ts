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

  // The durable worker is intentionally AI-only. In particular, FILE must
  // not become executable merely because its request/grant APIs exist: the
  // isolated persistent workspace provider and FILE worker capability gate
  // have not been accepted or connected yet.
  const nonAiCapabilities: ExecutionRequest["capability"][] = [
    "CODE",
    "FILE",
    "API",
    "BROWSER",
    "SHELL",
    "DATABASE",
    "DEPLOYMENT",
    "PUBLISH",
    "AUTOMATION",
  ];
  for (const capability of nonAiCapabilities) {
    const result = await engine.execute(request(capability));
    assert.equal(result.status, "NOT_YET_CONNECTED", capability);
    assert.match(
      result.error ?? "",
      new RegExp(`No execution adapter registered for ${capability}`),
      capability,
    );
  }

  // AI remains registered, but this test deliberately supplies no provider
  // secret and therefore verifies fail-closed behavior rather than a live call.
  const ai = await engine.execute(request("AI"));
  assert.equal(ai.status, "NOT_YET_CONNECTED");
  assert.match(ai.error ?? "", /AI adapter is NOT_YET_CONNECTED/);

  console.log("AI-only worker execution engine: PASS");
}

void main();
