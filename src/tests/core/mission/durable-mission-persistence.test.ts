import { ReasoningOrchestrator } from "../../../core/reasoning/orchestrator";
import { MissionOrchestrator } from "../../../core/mission/orchestrator";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";

async function main(): Promise<void> {
  const reasoning = new ReasoningOrchestrator();
  const orchestrator = new MissionOrchestrator();
  const persistence = new InMemoryTenantPersistenceAdapter();
  const scope = { organizationId: "org-durable", workspaceId: "ws-durable", userId: "user-durable" };
  const otherUser = { ...scope, userId: "user-other" };

  const plan = reasoning.createExecutionPlan({ goal: "Create a durable mission record." });
  if (plan.status !== "READY") throw new Error("Expected a READY plan for durable creation.");

  const snapshot = await orchestrator.createDurable(plan, scope, persistence);

  let atomicGraphWrites = 0;
  const atomicOnlyPersistence = {
    async createMissionGraph(receivedScope: typeof scope, receivedMission: typeof snapshot.mission, receivedTasks: typeof snapshot.graph.tasks) {
      if (receivedScope.userId !== scope.userId ||
          receivedMission.id.length === 0 ||
          receivedTasks.length !== snapshot.graph.tasks.length) {
        throw new Error("Atomic mission graph received an unexpected tenant or graph.");
      }
      atomicGraphWrites += 1;
    },
    async transaction() {
      throw new Error("Supabase-style persistence must not use independent PostgREST transactions.");
    },
  } as unknown as typeof persistence;
  await orchestrator.createDurable(plan, scope, atomicOnlyPersistence);
  if (atomicGraphWrites !== 1) {
    throw new Error("Durable mission creation did not use the atomic graph persistence capability.");
  }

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

  // The storage key and immutable task identity must agree before any transition.
  const originalRootTask = await persistence.get<Record<string, unknown>>(scope, "TASK", rootTaskId);
  if (!originalRootTask) throw new Error("Durable root task record is missing.");
  await persistence.transaction(scope, async (tx) => {
    await tx.update(scope, "TASK", rootTaskId, originalRootTask.version, {
      ...originalRootTask.data,
      id: "tampered-task-identity",
    });
  });
  let mismatchedTaskIdentityDenied = false;
  try {
    await orchestrator.transitionTaskDurable({
      scope, persistence, missionId: snapshot.mission.id, taskId: rootTaskId, status: "RUNNING",
    });
  } catch {
    mismatchedTaskIdentityDenied = true;
  }
  if (!mismatchedTaskIdentityDenied) {
    throw new Error("Durable mission accepted a task whose stored identity did not match its storage key.");
  }
  const tamperedRootTask = await persistence.get<Record<string, unknown>>(scope, "TASK", rootTaskId);
  if (!tamperedRootTask) throw new Error("Tampered root task record disappeared.");
  await persistence.transaction(scope, async (tx) => {
    await tx.update(scope, "TASK", rootTaskId, tamperedRootTask.version, originalRootTask.data);
  });

  const running = await orchestrator.transitionTaskDurable({
    scope, persistence, missionId: snapshot.mission.id, taskId: rootTaskId, status: "RUNNING",
  });
  const persistedRunningTask = await persistence.get<{ status: string }>(scope, "TASK", rootTaskId);
  const persistedRunningMission = await persistence.get<{ status: string }>(scope, "MISSION", snapshot.mission.id);
  if (running.mission.status !== "RUNNING" || persistedRunningTask?.data.status !== "RUNNING" ||
      persistedRunningTask.version !== 4 || persistedRunningMission?.data.status !== "RUNNING") {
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
  const executionRequestId = `execution-${rootTaskId}`;
  const evidenceId = `evidence-${rootTaskId}`;
  if (rootTask.verificationRequired) {
    await persistence.transaction(scope, async (tx) => {
      await tx.create(scope, "VERIFICATION_REQUEST", verificationRequestId, {
        id: verificationRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        executionRequestId,
        description: "Verify the durable root task.",
        criteria: [{ id: "criterion-1", description: "Result verified", expected: "PASS", required: true }],
        preferredMethods: ["TEST"],
        requiresEvidence: true,
        createdAt: new Date().toISOString(),
      });
      await tx.create(scope, "EVIDENCE", evidenceId, {
        id: evidenceId,
        verificationRequestId,
        executionRequestId,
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

    let incompleteVerificationDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      incompleteVerificationDenied = true;
    }
    if (!incompleteVerificationDenied) {
      throw new Error("Durable mission accepted PASSED status despite a failed required criterion.");
    }

    // A PASSED result with a mismatched persisted result ID must not authorize completion.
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
        summary: "Forged result ID despite passed criteria.",
        verifiedAt: new Date().toISOString(),
      });
    });
    let mismatchedVerificationIdDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      mismatchedVerificationIdDenied = true;
    }
    if (!mismatchedVerificationIdDenied) {
      throw new Error("Durable mission accepted a verification result whose persisted ID did not match its request.");
    }

    // A result with otherwise valid criteria but an invalid timestamp is not
    // acceptable as durable verification evidence.
    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "VERIFICATION", verificationRequestId, 2, {
        id: verificationRequestId,
        requestId: verificationRequestId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: ["criterion-1"],
        failedCriteria: [],
        partialCriteria: [],
        evidenceIds: [evidenceId],
        summary: "Malformed verification timestamp.",
        verifiedAt: "not-a-timestamp",
      });
    });
    let malformedVerificationTimestampDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      malformedVerificationTimestampDenied = true;
    }
    if (!malformedVerificationTimestampDenied) {
      throw new Error("Durable mission accepted a verification result with an invalid timestamp.");
    }

    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "VERIFICATION", verificationRequestId, 3, {
        id: verificationRequestId,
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
      await tx.update(scope, "EVIDENCE", evidenceId, 1, {
        id: `mismatched-${evidenceId}`,
        verificationRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Mismatched evidence identity",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      });
    });

    let mismatchedEvidenceIdDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      mismatchedEvidenceIdDenied = true;
    }
    if (!mismatchedEvidenceIdDenied) {
      throw new Error("Durable mission accepted evidence whose persisted ID did not match the referenced evidence ID.");
    }

    // Evidence from another execution request must not authorize this task's completion.
    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "EVIDENCE", evidenceId, 2, {
        id: evidenceId,
        verificationRequestId,
        executionRequestId: "different-execution-request",
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Evidence bound to a different execution request",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      });
    });
    let mismatchedExecutionEvidenceDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      mismatchedExecutionEvidenceDenied = true;
    }
    if (!mismatchedExecutionEvidenceDenied) {
      throw new Error("Durable mission accepted evidence bound to a different execution request.");
    }

    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "EVIDENCE", evidenceId, 3, {
        id: evidenceId,
        verificationRequestId,
        executionRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Durable task verification evidence",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      });
      // AsyncVerificationService uses immutable result IDs distinct from request IDs.
      // The durable completion gate must resolve the result by requestId.
      const immutableResultId = "verification-result-immutable-" + verificationRequestId;
      await tx.create(scope, "VERIFICATION", immutableResultId, {
        id: immutableResultId,
        requestId: verificationRequestId,
        status: "PASSED",
        confidence: "HIGH",
        passedCriteria: ["criterion-1"],
        failedCriteria: [],
        partialCriteria: [],
        evidenceIds: [evidenceId],
        summary: "All required criteria passed with immutable result identity.",
        verifiedAt: new Date(Date.now() + 1000).toISOString(),
      });
    });

    // Corrupt persisted evidence must not authorize task completion even when
    // the verification result itself is otherwise valid and HIGH confidence.
    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "EVIDENCE", evidenceId, 4, {
        id: evidenceId,
        verificationRequestId,
        executionRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Malformed persisted evidence",
        content: 42,
        capturedAt: new Date().toISOString(),
        isPrimary: true,
      } as never);
    });
    let malformedEvidenceDenied = false;
    try {
      await orchestrator.transitionTaskDurable({
        scope, persistence, missionId: snapshot.mission.id,
        taskId: rootTaskId, status: "COMPLETED", verificationRequestId,
      });
    } catch {
      malformedEvidenceDenied = true;
    }
    if (!malformedEvidenceDenied) {
      throw new Error("Durable mission accepted malformed persisted evidence as completion proof.");
    }
    await persistence.transaction(scope, async (tx) => {
      await tx.update(scope, "EVIDENCE", evidenceId, 5, {
        id: evidenceId,
        verificationRequestId,
        executionRequestId,
        missionId: snapshot.mission.id,
        taskId: rootTaskId,
        type: "TEST_RESULT",
        source: "TEST",
        title: "Durable task verification evidence",
        content: "PASS",
        capturedAt: new Date().toISOString(),
        isPrimary: true,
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
  const completionMemoryId = "mission_task_completion_" + rootTaskId;
  const completionMemory = await persistence.get<{
    id: string; type: string; scope: string; missionId: string; taskId: string;
    confidence: string; source: string; value: string;
  }>(scope, "MEMORY", completionMemoryId);
  if (!completionMemory ||
      completionMemory.data.id !== completionMemoryId ||
      completionMemory.data.type !== "TASK" ||
      completionMemory.data.scope !== "TASK" ||
      completionMemory.data.missionId !== snapshot.mission.id ||
      completionMemory.data.taskId !== rootTaskId ||
      completionMemory.data.confidence !== (rootTask.verificationRequired ? "HIGH" : "MEDIUM") ||
      !completionMemory.data.value.includes('"status":"COMPLETED"') ||
      (rootTask.verificationRequired &&
        (completionMemory.data.source !== "MISSION_ORCHESTRATOR_VERIFIED_COMPLETION" ||
         !completionMemory.data.value.includes(verificationRequestId)))) {
    throw new Error("Durable task completion did not atomically persist its tenant-scoped outcome memory.");
  }
  const memoryCountBeforeRepeat = (await persistence.list(scope, { entityType: "MEMORY" })).length;
  await orchestrator.transitionTaskDurable({
    scope, persistence, missionId: snapshot.mission.id,
    taskId: rootTaskId, status: "COMPLETED",
    ...(rootTask.verificationRequired ? { verificationRequestId } : {}),
  });
  const memoryCountAfterRepeat = (await persistence.list(scope, { entityType: "MEMORY" })).length;
  if (memoryCountAfterRepeat !== memoryCountBeforeRepeat) {
    throw new Error("Repeated completion transition created duplicate task outcome memory.");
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
