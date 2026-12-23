import assert from "node:assert/strict";

import { MissionOrchestrator } from "../../../core/mission/orchestrator";
import type { ExecutionPlan } from "../../../core/reasoning/types";

const plan: ExecutionPlan = {
  id: "plan-dag-regression",
  reasoningRequestId: "request-dag-regression",
  goal: "Build a dependency-aware mission",
  status: "READY",
  risk: "LOW",
  resolvedReferences: [],
  assumptions: [],
  unresolvedQuestions: [],
  requiredCapabilities: [],
  steps: [
    {
      id: "step-a",
      order: 1,
      action: "RESEARCH",
      title: "Research",
      description: "Gather source facts.",
      dependencies: [],
      requiresApproval: false,
      risk: "LOW",
      verificationRequired: true,
    },
    {
      id: "step-b",
      order: 2,
      action: "BUILD",
      title: "Build",
      description: "Build after research.",
      dependencies: ["step-a"],
      requiresApproval: false,
      risk: "LOW",
      verificationRequired: true,
    },
    {
      id: "step-c",
      order: 3,
      action: "TEST",
      title: "Test",
      description: "Test after research, independently of build.",
      dependencies: ["step-a"],
      requiresApproval: false,
      risk: "LOW",
      verificationRequired: true,
    },
  ],
  expectedOutputs: [],
  failureConditions: [],
  verificationRequirements: [],
  createdAt: new Date().toISOString(),
};

const snapshot = new MissionOrchestrator().create(plan);
const [researchId, buildId, testId] = snapshot.mission.taskIds;
const byId = new Map(snapshot.graph.tasks.map((task) => [task.id, task]));

assert.deepEqual(byId.get(researchId)?.dependencyIds, []);
assert.deepEqual(byId.get(buildId)?.dependencyIds, [researchId]);
assert.deepEqual(byId.get(testId)?.dependencyIds, [researchId]);
assert.deepEqual(new Set(snapshot.graph.roots), new Set([researchId]));
assert.deepEqual(new Set(snapshot.mission.rootTaskIds), new Set([researchId]));
assert.equal(byId.get(testId)?.dependencyIds.includes(buildId), false);

console.log("Mission planner DAG preservation: PASS");
