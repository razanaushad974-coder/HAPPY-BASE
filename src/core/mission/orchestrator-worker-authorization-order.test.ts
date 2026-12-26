import assert from "node:assert/strict";

import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import { MissionOrchestrator, assertSchedulerTenantSnapshotIntegrity, schedulerScanReachedCapacity, rotateSchedulerCandidates, isEligibleAiSchedulerTask } from "./orchestrator";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";

async function main(): Promise<void> {
  assert.equal(schedulerScanReachedCapacity(0, 0), false);
  assert.equal(schedulerScanReachedCapacity(199, 999), false);
  assert.equal(schedulerScanReachedCapacity(200, 10), true);
  assert.equal(schedulerScanReachedCapacity(10, 1_000), true);
  const candidateIds = ["task-a", "task-b", "task-c", "task-d", "task-e"];
  const rotatedCandidates = rotateSchedulerCandidates(candidateIds, "worker-instance-42", 3);
  assert.equal(rotatedCandidates.length, 3);
  assert.equal(new Set(rotatedCandidates).size, 3, "candidate rotation must not duplicate a task");
  assert.deepEqual(rotatedCandidates, rotateSchedulerCandidates(candidateIds, "worker-instance-42", 3), "candidate rotation must be stable for one worker iteration");
  assert.throws(() => rotateSchedulerCandidates(candidateIds, "", 3), /INVALID_SCHEDULER_CANDIDATE_ROTATION/);
  const nextRotation = rotateSchedulerCandidates(candidateIds, "worker-instance-42", 3, "worker-instance-42:2");
  assert.notDeepEqual(nextRotation, rotatedCandidates, "successive time buckets must move the bounded claim window");

  assert.equal(isEligibleAiSchedulerTask({ executionCapability: "AI" } as never), true);
  assert.equal(isEligibleAiSchedulerTask({ executionCapability: "FILE" } as never), false);
  assert.equal(isEligibleAiSchedulerTask({} as never), false);

  const tenantScope = { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-1" };
  const mission = {
    id: "mission-1", goal: "Test", planId: "plan-1", status: "READY" as const,
    taskIds: ["task-1"], rootTaskIds: ["task-1"], completedTaskIds: [],
    failedTaskIds: [], blockedTaskIds: [], progressPercent: 0,
    createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z",
  };
  const task = {
    id: "task-1", missionId: "mission-1", action: "CALL" as const,
    title: "Task", description: "Task", status: "PENDING" as const,
    dependencyIds: [], dependentTaskIds: [], order: 1, retryCount: 0,
    maxRetries: 3, requiresApproval: false, verificationRequired: false,
    createdAt: "2026-12-05T00:00:00.000Z", updatedAt: "2026-12-05T00:00:00.000Z",
  };
  const persistedMission = { ...tenantScope, id: mission.id, entityType: "MISSION" as const, version: 1, data: mission, createdAt: mission.createdAt, updatedAt: mission.updatedAt };
  const persistedTask = { ...tenantScope, id: task.id, entityType: "TASK" as const, version: 1, data: task, createdAt: task.createdAt, updatedAt: task.updatedAt };
  assert.doesNotThrow(() => assertSchedulerTenantSnapshotIntegrity(tenantScope, [persistedMission], [persistedTask]));
  assert.throws(
    () => assertSchedulerTenantSnapshotIntegrity(tenantScope, [{ ...persistedMission, entityType: "TASK" }], [persistedTask]),
    /malformed or cross-scope mission record/,
  );
  assert.throws(
    () => assertSchedulerTenantSnapshotIntegrity(tenantScope, [persistedMission], [{ ...persistedTask, entityType: "MISSION" }]),
    /malformed or cross-scope task record/,
  );
  assert.throws(
    () => assertSchedulerTenantSnapshotIntegrity(tenantScope, [{ ...persistedMission, userId: "other-user" }], [persistedTask]),
    /cross-scope mission record/,
  );
  assert.throws(
    () => assertSchedulerTenantSnapshotIntegrity(tenantScope, [persistedMission], []),
    /mission graph is incomplete/,
  );
  assert.throws(
    () => assertSchedulerTenantSnapshotIntegrity(tenantScope, [persistedMission], [{ ...persistedTask, data: { ...task, dependencyIds: ["foreign-task"] } }]),
    /dependency references a task outside/,
  );

  let tenantReads = 0;
  const persistence = {
    async list() {
      tenantReads += 1;
      return [];
    },
  } as unknown as AsyncTenantPersistenceAdapter;

  const provider: IdempotentDispatchProvider = {
    providerId: "unused",
    supportsIdempotencyKeys: true,
    async dispatch() {
      throw new Error("Provider must never be called in this test.");
    },
  };

  const orchestrator = new MissionOrchestrator();
  const result = await orchestrator.runNextReadyMissionTaskDispatch({
    persistence,
    scope: {
      organizationId: "org-1",
      workspaceId: "workspace-1",
      userId: "user-1",
    },
    tenantScope: {
      workerPrincipalId: "worker-1",
      organizationId: "org-1",
      workspaceId: "workspace-1",
      userId: "user-1",
    },
    ownerId: "worker-instance-1",
    leaseMilliseconds: 60_000,
    provider,
  });

  assert.deepEqual(result, {
    status: "NOT_CONNECTED",
    missing: "IDENTITY_PROVIDER",
  });
  assert.equal(tenantReads, 0, "tenant scheduling data must not be read before worker identity authorization");
  console.log("Worker identity authorization precedes tenant task scan: PASS");
}

void main();
