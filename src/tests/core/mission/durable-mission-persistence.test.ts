import { ReasoningOrchestrator } from "../../../core/reasoning/orchestrator";
import { MissionOrchestrator } from "../../../core/mission/orchestrator";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import type { AtomicMissionGraphPersistence } from "../../../core/mission/atomic-mission-graph-persistence";
import type { Mission, MissionTask } from "../../../core/mission/types";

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
  const reasoning = new ReasoningOrchestrator();
  const orchestrator = new MissionOrchestrator();
  const persistence = new InMemoryTenantPersistenceAdapter();
  const scope = { organizationId: "org-durable", workspaceId: "ws-durable", userId: "user-durable" };
  const otherUser = { ...scope, userId: "user-other" };

  const plan = reasoning.createExecutionPlan({ goal: "Create a durable mission record." });
  if (plan.status !== "READY") throw new Error("Expected a READY plan for durable creation.");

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
      await tx.create(scope, "VERIFICATION", verificationRequestId, {
        id: `verification-result-${verificationRequestId}`,
        requestId: verificationRequestId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: [],
        failedCriteria: ["criterion-1"],
        partialCriteria: [],
        evidenceIds: [evidenceId],
        summary: "Forged PASSED status with a failed required criterion.",
        verifiedAt: new Date().toISOString(),
      });
    });
  }

  let incompleteVerificationDenied = false;
  try {
    await orchestrator.transitionTaskDurable({
      scope, persistence, missionId: snapshot.mission.id,
      taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
    });
  } catch {
    incompleteVerificationDenied = true;
  }
  if (rootTask.verificationRequired && !incompleteVerificationDenied) {
    throw new Error("Durable mission accepted PASSED status despite a failed required criterion.");
  }

  if (rootTask.verificationRequired) {
    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "VERIFICATION", verificationRequestId, 1, {
        id: `verification-result-${verificationRequestId}`,
        requestId: verificationRequestId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: ["criterion-1"],
        failedCriteria: [],
        partialCriteria: [],
        evidenceIds: [evidenceId],
        summary: "All required criteria passed.",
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

  const atomicRoot = atomicSnapshot.graph.tasks.find((task) => task.id === atomicRootTaskId);
  if (atomicRoot?.verificationRequired) {
    await orchestrator.transitionTaskDurable({
      scope, persistence: atomicPersistence, missionId: atomicSnapshot.mission.id,
      taskId: atomicRootTaskId, status: "VERIFYING",
    });
    const atomicVerificationId = `atomic-verification-${atomicRootTaskId}`;
    const atomicEvidenceId = `atomic-evidence-${atomicRootTaskId}`;
    await atomicPersistence.transaction(scope, async (tx) => {
      await tx.create(scope, "VERIFICATION_REQUEST", atomicVerificationId, {
        id: atomicVerificationId,
        missionId: atomicSnapshot.mission.id,
        taskId: atomicRootTaskId,
        description: "Verify atomic mission task.",
        criteria: [{ id: "atomic-required", description: "Result verified", expected: "PASS", required: true }],
        preferredMethods: ["TEST"],
        requiresEvidence: true,
        createdAt: new Date().toISOString(),
      });
      await tx.create(scope, "EVIDENCE", atomicEvidenceId, {
        id: atomicEvidenceId,
        verificationRequestId: atomicVerificationId,
        missionId: atomicSnapshot.mission.id,
        taskId: atomicRootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Atomic task evidence",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      });
      await tx.create(scope, "VERIFICATION", atomicVerificationId, {
        id: `atomic-result-${atomicVerificationId}`,
        requestId: atomicVerificationId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: [],
        failedCriteria: ["atomic-required"],
        partialCriteria: [],
        evidenceIds: [atomicEvidenceId],
        summary: "Forged atomic PASSED result.",
        verifiedAt: new Date().toISOString(),
      });
    });
    let atomicIncompleteDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence: atomicPersistence, missionId: atomicSnapshot.mission.id,
        taskId: atomicRootTaskId, status: "COMPLETED",
        verificationRequestId: atomicVerificationId,
      });
    } catch {
      atomicIncompleteDenied = true;
    }
    if (!atomicIncompleteDenied) {
      throw new Error("Atomic persistence path accepted a PASSED result with a failed required criterion.");
    }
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