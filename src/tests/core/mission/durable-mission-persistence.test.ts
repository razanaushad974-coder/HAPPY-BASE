import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ReasoningOrchestrator } from "../../../core/reasoning/orchestrator";
import { isMissionSchedulable, MAX_SCHEDULER_TASKS_PER_TENANT_SCAN, MissionOrchestrator, schedulerScanReachedCapacity } from "../../../core/mission/orchestrator";
import { MissionEngine } from "../../../core/mission/mission-engine";
import { hasCompletePassedVerification } from "../../../core/mission/orchestrator";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import type { AtomicMissionGraphPersistence } from "../../../core/mission/atomic-mission-graph-persistence";
import type { Mission, MissionTask } from "../../../core/mission/types";
import type { VerificationRequest, VerificationResult } from "../../../core/verification/types";

class AtomicTestPersistenceAdapter extends InMemoryTenantPersistenceAdapter implements AtomicMissionGraphPersistence {
  createGraphCalls = 0;
  transitionCalls = 0;

  async createMissionGraph(
    scope: { organizationId: string; workspaceId: string; userId: string },
    mission: Mission,
    tasks: readonly MissionTask[],
  ): Promise<void> {
    this.createGraphCalls += 1;
    await this.transaction(scope, async (tx) => {
      await tx.create(scope, "MISSION", mission.id, mission);
      for (const task of tasks) await tx.create(scope, "TASK", task.id, task);
    });
  }

  async transitionMissionTask(
    scope: { organizationId: string; workspaceId: string; userId: string },
    input: {
      missionId: string; taskId: string;
      expectedMissionVersion: number; expectedTaskVersion: number;
      nextMission: Mission; nextTask: MissionTask;
      verificationRequestId?: string;
    },
  ): Promise<void> {
    this.transitionCalls += 1;
    await this.transaction(scope, async (tx) => {
      await tx.update(scope, "TASK", input.taskId, input.expectedTaskVersion, input.nextTask);
      await tx.update(scope, "MISSION", input.missionId, input.expectedMissionVersion, input.nextMission);
    });
  }
}

async function main(): Promise<void> {
  // The worker-backed tenant persistence RPC accepts at most 500 rows per
  // list call. A larger scheduler limit caused the live worker scan to fail
  // before it could claim any ready task.
  if (MAX_SCHEDULER_TASKS_PER_TENANT_SCAN !== 500 ||
      !schedulerScanReachedCapacity(0, 500) ||
      schedulerScanReachedCapacity(0, 499)) {
    throw new Error("Mission scheduler scan limit must match the worker tenant persistence RPC capacity.");
  }
  const missionSource = readFileSync(
    join(process.cwd(), "src/core/mission/orchestrator.ts"),
    "utf8",
  );
  const schedulerMigration = readFileSync(
    join(process.cwd(), "supabase/migrations/20261221180000_0033_partial_blocked_mission_scheduler.sql"),
    "utf8",
  );
  if (!schedulerMigration.includes("case when v_mission->>'status' = 'BLOCKED' then 'BLOCKED' else 'RUNNING' end")) {
    throw new Error("Claiming an independent task must preserve a partially BLOCKED mission status.");
  }
  for (const contract of [
    'verificationRequest.id !== verificationRequestId',
    'verificationRequest.entityType !== "VERIFICATION_REQUEST"',
    'verification.entityType !== "VERIFICATION"',
    'record.entityType !== "EVIDENCE"',
    'record.data.id !== verification.data.evidenceIds[index]',
    'new Set(verification.data.evidenceIds).size !== verification.data.evidenceIds.length',
    'verification.data.evidenceIds.some((id) => typeof id !== "string" || !id.trim())',
  ]) {
    if (!missionSource.includes(contract)) {
      throw new Error(`Durable verification integrity guard missing: ${contract}`);
    }
  }

  const verificationRequest: VerificationRequest = {
    id: "verification-request-contract",
    missionId: "mission-contract",
    taskId: "task-contract",
    description: "Verify required and optional criteria.",
    criteria: [
      { id: "required", description: "Required criterion", expected: "PASS", required: true },
      { id: "optional", description: "Optional criterion", expected: "PASS", required: false },
    ],
    preferredMethods: ["TEST"],
    requiresEvidence: true,
    createdAt: new Date().toISOString(),
  };
  const passedVerification: VerificationResult = {
    id: "verification-result-contract",
    requestId: verificationRequest.id,
    status: "PASSED",
    confidence: "HIGH",
    passedCriteria: ["required", "optional"],
    failedCriteria: [],
    partialCriteria: [],
    evidenceIds: ["evidence-contract"],
    summary: "All required criteria passed.",
    verifiedAt: new Date().toISOString(),
  };
  if (!hasCompletePassedVerification(verificationRequest, passedVerification)) {
    throw new Error("Complete high-confidence verification was rejected.");
  }
  if (hasCompletePassedVerification(verificationRequest, { ...passedVerification, confidence: "LOW" })) {
    throw new Error("Low-confidence persisted verification was accepted.");
  }
  if (hasCompletePassedVerification(verificationRequest, {
    ...passedVerification, passedCriteria: ["optional"], partialCriteria: ["required"],
  })) {
    throw new Error("Required partial criterion was accepted as PASSED.");
  }
  if (hasCompletePassedVerification(verificationRequest, {
    ...passedVerification, passedCriteria: ["required"], failedCriteria: ["optional"],
  })) {
    throw new Error("Incomplete outcome partition was accepted.");
  }
  if (hasCompletePassedVerification(verificationRequest, {
    ...passedVerification, passedCriteria: ["required"], partialCriteria: ["optional"],
  })) {
    throw new Error("Optional partial criterion was accepted as complete verification.");
  }
  if (hasCompletePassedVerification(verificationRequest, {
    ...passedVerification, passedCriteria: ["required", "foreign"],
  })) {
    throw new Error("Foreign verification criterion was accepted.");
  }
  if (hasCompletePassedVerification({
    ...verificationRequest,
    criteria: verificationRequest.criteria.map((criterion) => ({ ...criterion, required: false })),
  }, passedVerification)) {
    throw new Error("Verification with no required criteria was accepted.");
  }

  const reasoning = new ReasoningOrchestrator();
  const orchestrator = new MissionOrchestrator();
  const persistence = new InMemoryTenantPersistenceAdapter();
  const scope = { organizationId: "org-durable", workspaceId: "ws-durable", userId: "user-durable" };
  const otherUser = { ...scope, userId: "user-other" };

  const plan = reasoning.createExecutionPlan({ goal: "Create a durable mission record." });
  if (plan.status !== "READY") throw new Error("Expected a READY plan for durable creation.");

  const baseStep = plan.steps[0];
  if (!baseStep) throw new Error("Reasoning plan did not contain a seed step.");
  const branchingPlan = {
    ...plan,
    id: "branching-plan-contract",
    steps: [
      { ...baseStep, id: "step-a", order: 1, dependencies: [] },
      { ...baseStep, id: "step-b", order: 2, dependencies: [] },
      { ...baseStep, id: "step-c", order: 3, dependencies: ["step-a"] },
    ],
  };
  const branching = orchestrator.create(branchingPlan);
  if (!isMissionSchedulable("BLOCKED") ||
      !isMissionSchedulable("READY") ||
      !isMissionSchedulable("RUNNING") ||
      isMissionSchedulable("WAITING_APPROVAL") ||
      isMissionSchedulable("FAILED") ||
      isMissionSchedulable("CANCELLED") ||
      isMissionSchedulable("COMPLETED")) {
    throw new Error("Scheduler mission-status gate must allow partial BLOCKED work only, never approval or terminal missions.");
  }
  const missionEngine = new MissionEngine();
  const firstIndependentTask = branching.graph.roots[0];
  const secondIndependentTask = branching.graph.roots[1];
  if (!firstIndependentTask || !secondIndependentTask) {
    throw new Error("Branching mission did not create two independent root tasks.");
  }
  const blockedTasks = branching.graph.tasks.map((task) =>
    task.id === firstIndependentTask ? { ...task, status: "BLOCKED" as const } : task,
  );
  const blockedMission = {
    ...branching.mission,
    status: "BLOCKED" as const,
    blockedTaskIds: [firstIndependentTask],
  };
  const secondRunning = missionEngine.updateTaskStatus(
    blockedMission,
    blockedTasks,
    secondIndependentTask,
    "RUNNING",
  );
  if (secondRunning.mission.status !== "BLOCKED" ||
      secondRunning.tasks.find((task) => task.id === secondIndependentTask)?.status !== "RUNNING") {
    throw new Error("A blocked root task prevented an independent dependency-ready root from running.");
  }
  const [stepA, stepB, stepC] = branching.graph.tasks;
  if (!stepA || !stepB || !stepC ||
      stepA.dependencyIds.length !== 0 || stepB.dependencyIds.length !== 0 ||
      stepC.dependencyIds.length !== 1 || stepC.dependencyIds[0] !== stepA.id ||
      stepB.dependentTaskIds.length !== 0 || stepA.dependentTaskIds[0] !== stepC.id ||
      branching.graph.roots.length !== 2 || !branching.graph.roots.includes(stepA.id) ||
      !branching.graph.roots.includes(stepB.id)) {
    throw new Error("Mission creation did not preserve the execution plan's parallel dependency graph.");
  }

  const snapshot = await orchestrator.createDurable(plan, scope, persistence);
  const mission = await persistence.get<{ id: string }>(scope, "MISSION", snapshot.mission.id);
  const tasks = await persistence.list(otherUser, { entityType: "TASK" });
  const ownTasks = await persistence.list(scope, { entityType: "TASK" });

  if (!mission || mission.version !== 1 || mission.data.id !== snapshot.mission.id) {
    throw new Error("Durable mission record was not created at version 1.");
  }
  if (ownTasks.length !== snapshot.graph.tasks.length) {
    throw new Error("The complete mission task graph was not persisted.");
  }
  if (tasks.length !== 0) {
    throw new Error("A different user principal must not list durable mission tasks.");
  }

  let missingPrincipalDenied = false;
  try {
    await orchestrator.createDurable(plan, {
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
    }, persistence);
  } catch {
    missingPrincipalDenied = true;
  }
  if (!missingPrincipalDenied) throw new Error("Durable mission creation accepted a missing user principal.");

  const scheduled = await orchestrator.runNextReadyMissionTaskDispatch({
    persistence,
    scope,
    tenantScope: {
      workerPrincipalId: "worker-principal-not-connected",
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      userId: scope.userId,
    },
    ownerId: "worker-instance-not-connected",
    leaseMilliseconds: 30_000,
    provider: {
      providerId: "must-not-run-without-worker-identity",
      supportsIdempotencyKeys: true,
      async dispatch() {
        throw new Error("provider must not run before trusted worker identity is connected");
      },
    },
  });
  if (scheduled.status !== "NOT_CONNECTED" || scheduled.missing !== "IDENTITY_PROVIDER") {
    throw new Error("Durable scheduler did not select a dependency-ready task and fail closed at the trusted worker gate.");
  }

  const rootTaskId = snapshot.graph.roots[0];
  if (!rootTaskId) throw new Error("Durable mission did not persist a root task.");
  const running = await orchestrator.transitionTaskDurable({
    scope, persistence, missionId: snapshot.mission.id, taskId: rootTaskId, status: "RUNNING",
  });
  const persistedRunningTask = await persistence.get<{ status: string }>(scope, "TASK", rootTaskId);
  const persistedRunningMission = await persistence.get<{ status: string }>(scope, "MISSION", snapshot.mission.id);
  if (running.mission.status !== "RUNNING" || persistedRunningTask?.data.status !== "RUNNING" ||
      persistedRunningTask.version !== 2 || persistedRunningMission?.data.status !== "RUNNING") {
    throw new Error("Durable task transition did not atomically persist task and mission state.");
  }

  const dependentTask = snapshot.graph.tasks.find((task) => task.dependencyIds.length > 0);
  if (dependentTask) {
    let prematureStartDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: dependentTask.id, status: "RUNNING",
      });
    } catch {
      prematureStartDenied = true;
    }
    if (!prematureStartDenied) throw new Error("Durable transition allowed a dependent task to start early.");
  }

  const verifying = await orchestrator.transitionTaskDurable({
    scope, persistence, missionId: snapshot.mission.id, taskId: rootTaskId, status: "VERIFYING",
  });
  if (verifying.graph.tasks.find((task) => task.id === rootTaskId)?.status !== "VERIFYING") {
    throw new Error("Durable task transition to VERIFYING failed.");
  }
  const rootTask = snapshot.graph.tasks.find((task) => task.id === rootTaskId);
  if (!rootTask) throw new Error("Persisted root task disappeared from the graph.");

  let unverifiedCompletionDenied = false;
  try {
    await orchestrator.transitionTaskDurable({
      scope, persistence, missionId: snapshot.mission.id, taskId: rootTaskId, status: "COMPLETED",
    });
  } catch {
    unverifiedCompletionDenied = true;
  }
  if (rootTask.verificationRequired && !unverifiedCompletionDenied) {
    throw new Error("A verification-required task completed without persisted PASSED verification evidence.");
  }

  const verificationRequestId = `verification-${rootTaskId}`;
  const verificationResultId = `verification-result-${verificationRequestId}`;
  const evidenceId = `evidence-${rootTaskId}`;
  if (rootTask.verificationRequired) {
    await persistence.transaction(scope, async (tx) => {
      await tx.create(scope, "VERIFICATION_REQUEST", verificationRequestId, {
        id: verificationRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        description: "Verify the durable root task.",
        criteria: [{ id: "criterion-1", description: "Result verified", expected: "PASS", required: true }],
        preferredMethods: ["TEST"],
        requiresEvidence: true,
        createdAt: new Date().toISOString(),
      });
      await tx.create(scope, "EVIDENCE", evidenceId, {
        id: evidenceId,
        verificationRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Durable task verification evidence",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      });
      // AsyncVerificationService stores result rows by their generated result ID,
      // not by the request ID. Mission completion must resolve the request binding.
      await tx.create(scope, "VERIFICATION", verificationResultId, {
        id: verificationResultId,
        requestId: verificationRequestId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: ["criterion-1"],
        failedCriteria: [],
        partialCriteria: [],
        evidenceIds: [evidenceId],
        summary: "Persisted verification passed.",
        verifiedAt: new Date().toISOString(),
      });
    });
  }

  await orchestrator.transitionTaskDurable({
    scope,
    persistence,
    missionId: snapshot.mission.id,
    taskId: rootTaskId,
    status: "COMPLETED",
    ...(rootTask.verificationRequired ? { verificationRequestId } : {}),
  });
  const persistedCompletedTask = await persistence.get<{ status: string }>(scope, "TASK", rootTaskId);
  if (persistedCompletedTask?.data.status !== "COMPLETED") {
    throw new Error("Durable task completion was not persisted.");
  }

  let rollbackVerified = false;
  const rollbackId = "rollback-probe";
  try {
    await persistence.transaction(scope, async (tx) => {
      await tx.create(scope, "MISSION", rollbackId, { id: rollbackId });
      throw new Error("force rollback");
    });
  } catch {
    rollbackVerified = !(await persistence.get(scope, "MISSION", rollbackId));
  }
  if (!rollbackVerified) throw new Error("Transaction rollback left a partial mission record.");

  const atomicPersistence = new AtomicTestPersistenceAdapter();
  const atomicSnapshot = await orchestrator.createDurable(plan, scope, atomicPersistence);
  if (atomicPersistence.createGraphCalls !== 1) {
    throw new Error("Durable mission creation did not select the atomic graph persistence port.");
  }
  const atomicRootTaskId = atomicSnapshot.graph.roots[0];
  if (!atomicRootTaskId) throw new Error("Atomic mission graph has no root task.");
  await orchestrator.transitionTaskDurable({
    scope, persistence: atomicPersistence, missionId: atomicSnapshot.mission.id,
    taskId: atomicRootTaskId, status: "RUNNING",
  });
  if (atomicPersistence.transitionCalls !== 1) {
    throw new Error("Durable task transition did not select the atomic mission transition port.");
  }
  const atomicTask = await atomicPersistence.get<{ status: string }>(scope, "TASK", atomicRootTaskId);
  if (atomicTask?.data.status !== "RUNNING" || atomicTask.version !== 2) {
    throw new Error("Atomic mission transition did not persist the expected task state.");
  }

  console.log("Durable mission creation contract: PASS");
  console.log({
    missionPersisted: true,
    completeTaskGraphPersisted: true,
    tenantScopedReadyTaskScheduler: true,
    schedulerFailsClosedWithoutTrustedWorkerIdentity: true,
    versionedTaskAndMissionTransitions: true,
    dependencyGatePreserved: true,
    persistedVerificationRequiredBeforeCompletion: true,
    tenantPrincipalIsolation: true,
    missingPrincipalDenied: true,
    transactionRollback: true,
    adapterDurability: "IN_MEMORY_TEST_ONLY",
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});