import type {
  ExecutionPlan,
} from "../reasoning/types";

import type {
  Mission,
  MissionSnapshot,
  MissionTask,
} from "./types";

import { MissionEngine } from "./mission-engine";

export const MAX_SCHEDULER_MISSIONS_PER_TENANT_SCAN = 200;
export const MAX_SCHEDULER_TASKS_PER_TENANT_SCAN = 1_000;
export const MAX_SCHEDULER_CANDIDATE_CLAIMS_PER_POLL = 25;

/** Rotate bounded candidate claims between worker iterations to avoid repeatedly blocking behind a non-AI task. */
export function rotateSchedulerCandidates<T>(
  candidates: readonly T[],
  ownerId: string,
  maximum = MAX_SCHEDULER_CANDIDATE_CLAIMS_PER_POLL,
  rotationKey = ownerId,
): readonly T[] {
  if (typeof ownerId !== "string" || !ownerId.trim() ||
      typeof rotationKey !== "string" || !rotationKey.trim() ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > MAX_SCHEDULER_TASKS_PER_TENANT_SCAN) {
    throw new TypeError("INVALID_SCHEDULER_CANDIDATE_ROTATION");
  }
  if (candidates.length === 0) return [];
  let hash = 2_166_136_261;
  for (let index = 0; index < rotationKey.length; index += 1) {
    hash = Math.imul(hash ^ rotationKey.charCodeAt(index), 16_777_619) >>> 0;
  }
  const start = hash % candidates.length;
  const count = Math.min(candidates.length, maximum);
  return Object.freeze(Array.from({ length: count }, (_, index) => candidates[(start + index) % candidates.length]));
}

export function schedulerScanReachedCapacity(missionCount: number, taskCount: number): boolean {
  return missionCount >= MAX_SCHEDULER_MISSIONS_PER_TENANT_SCAN ||
    taskCount >= MAX_SCHEDULER_TASKS_PER_TENANT_SCAN;
}

/**
 * This worker currently executes AI tasks only. This is a scheduling hint,
 * never an authorization decision: the database claim re-checks the persisted
 * capability, approval, lease and tenant scope before any provider call.
 */
export function isEligibleAiSchedulerTask(task: MissionTask): boolean {
  return task.executionCapability === "AI";
}
import { TaskGraphEngine } from "./task-graph";
import {
  composeTrustedWorkerRuntime,
  type WorkerRuntimeComposition,
  type WorkerRuntimeCompositionDependencies,
} from "./worker-runtime-composition";
import type {
  WorkerBrokerOperation,
  WorkerDispatchOutbox,
  WorkerTenantScope,
} from "./worker-database-broker";
import {
  claimAndEnqueueApprovedTask,
  runNextDurableDispatch,
  type ApprovedTaskEnqueueResult,
  type DurableDispatchPollResult,
  type IdempotentDispatchProvider,
} from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import type { TenantScope } from "../state/types";

import type { VerificationRequest, VerificationResult } from "../verification/types";
import type { Evidence } from "../evidence/types";
import { isValidPersistedEvidence } from "../evidence/async-service";
import type { HappyMemory } from "../memory/types";
import {
  requireCompleteScope,
  TenantPersistenceError,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
} from "../persistence/async-tenant-repository";

export function assertSchedulerTenantSnapshotIntegrity(
  scope: TenantScope & { userId: string },
  missions: readonly TenantPersistedRecord<Mission>[],
  tasks: readonly TenantPersistedRecord<MissionTask>[],
): void {
  const missionIds = new Set<string>();
  for (const record of missions) {
    const mission = record.data;
    if (
      record.organizationId !== scope.organizationId ||
      record.workspaceId !== scope.workspaceId ||
      record.userId !== scope.userId ||
      record.entityType !== "MISSION" ||
      !Number.isSafeInteger(record.version) || record.version < 1 ||
      !mission || typeof mission !== "object" ||
      record.id !== mission.id || typeof mission.id !== "string" || !mission.id.trim() ||
      !Array.isArray(mission.taskIds) ||
      new Set(mission.taskIds).size !== mission.taskIds.length ||
      mission.taskIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received a malformed or cross-scope mission record.");
    }
    if (missionIds.has(mission.id)) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received duplicate mission identifiers.");
    }
    missionIds.add(mission.id);
  }

  // Tenant-scoped task rows must belong to exactly one mission in this bounded snapshot.
  for (const record of tasks) {
    if (!missionIds.has(record.data.missionId)) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received an orphan task outside the supplied mission snapshot.");
    }
  }

  const taskIds = new Set<string>();
  const tasksByMission = new Map<string, MissionTask[]>();
  for (const record of tasks) {
    const task = record.data;
    if (
      record.organizationId !== scope.organizationId ||
      record.workspaceId !== scope.workspaceId ||
      record.userId !== scope.userId ||
      record.entityType !== "TASK" ||
      !Number.isSafeInteger(record.version) || record.version < 1 ||
      !task || typeof task !== "object" ||
      record.id !== task.id || typeof task.id !== "string" || !task.id.trim() ||
      typeof task.missionId !== "string" || !task.missionId.trim() ||
      !Array.isArray(task.dependencyIds) ||
      new Set(task.dependencyIds).size !== task.dependencyIds.length ||
      task.dependencyIds.some((id) => typeof id !== "string" || !id.trim())
    ) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received a malformed or cross-scope task record.");
    }
    if (taskIds.has(task.id)) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received duplicate task identifiers.");
    }
    taskIds.add(task.id);
    const group = tasksByMission.get(task.missionId) ?? [];
    group.push(task);
    tasksByMission.set(task.missionId, group);
  }

  for (const record of missions) {
    const mission = record.data;
    const missionTasks = tasksByMission.get(mission.id) ?? [];
    const listedTaskIds = new Set(mission.taskIds);
    if (
      missionTasks.length !== mission.taskIds.length ||
      missionTasks.some((task) => !listedTaskIds.has(task.id)) ||
      mission.taskIds.some((taskId) => !missionTasks.some((task) => task.id === taskId))
    ) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler mission graph is incomplete or contains foreign task references.");
    }
    const taskIdsForMission = new Set(missionTasks.map((task) => task.id));
    if (missionTasks.some((task) => task.dependencyIds.some((dependencyId) => !taskIdsForMission.has(dependencyId)))) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler task dependency references a task outside its mission graph.");
    }
    const graphValidation = new TaskGraphEngine().validate(missionTasks);
    if (!graphValidation.valid) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Scheduler received an invalid mission task graph: " + graphValidation.errors.join(" | "));
    }
  }
}

function assertPersistedVerificationPassed(
  request: VerificationRequest,
  verification: VerificationResult,
): void {
  const criteria = Array.isArray(request.criteria) ? request.criteria : [];
  const required = criteria.filter((criterion) => criterion?.required === true);
  const criterionIds = criteria.map((criterion) => criterion?.id);
  const passed = Array.isArray(verification.passedCriteria) ? verification.passedCriteria : [];
  const failed = Array.isArray(verification.failedCriteria) ? verification.failedCriteria : [];
  const partial = Array.isArray(verification.partialCriteria) ? verification.partialCriteria : [];
  const evidenceIds = Array.isArray(verification.evidenceIds) ? verification.evidenceIds : [];

  const malformedCriteria =
    criteria.length === 0 ||
    required.length === 0 ||
    criterionIds.some((id) => typeof id !== "string" || !id.trim()) ||
    new Set(criterionIds).size !== criterionIds.length;
  const malformedResult =
    !Array.isArray(verification.passedCriteria) ||
    !Array.isArray(verification.failedCriteria) ||
    !Array.isArray(verification.partialCriteria) ||
    !Array.isArray(verification.evidenceIds) ||
    typeof verification.verifiedAt !== "string" ||
    !Number.isFinite(Date.parse(verification.verifiedAt)) ||
    new Set(passed).size !== passed.length ||
    new Set(failed).size !== failed.length ||
    new Set(partial).size !== partial.length ||
    new Set(evidenceIds).size !== evidenceIds.length ||
    evidenceIds.length === 0 ||
    [...passed, ...failed, ...partial].some((id) => typeof id !== "string" || !criterionIds.includes(id));

  if (
    malformedCriteria ||
    malformedResult ||
    verification.status !== "PASSED" ||
    verification.confidence !== "HIGH" ||
    required.some((criterion) =>
      !passed.includes(criterion.id) ||
      failed.includes(criterion.id) ||
      partial.includes(criterion.id)
    )
  ) {
    throw new TenantPersistenceError(
      "INVALID_RECORD_DATA",
      "Persisted verification does not prove that every required criterion passed with high confidence and bound evidence.",
    );
  }
}

export class MissionOrchestrator {
  private readonly missionEngine = new MissionEngine();
  private readonly graphEngine = new TaskGraphEngine();

  constructor(
    private readonly workerRuntimeDependencies: WorkerRuntimeCompositionDependencies | null = null,
  ) {}

  /**
   * Explicit worker-only authorization seam. The default application
   * orchestrator remains disconnected and continues using its existing
   * mission/task graph behavior; it never falls back to a human session or
   * silently treats in-memory orchestration as durable worker execution.
   */
  prepareWorkerRuntimeOperation(
    operation: WorkerBrokerOperation,
    now?: () => number,
  ): Promise<WorkerRuntimeComposition> {
    if (!this.workerRuntimeDependencies) {
      return Promise.resolve({
        status: "NOT_CONNECTED",
        missing: "IDENTITY_PROVIDER",
      });
    }

    return composeTrustedWorkerRuntime({
      dependencies: this.workerRuntimeDependencies,
      operation,
      ...(now ? { now } : {}),
    });
  }

  /**
   * Runs one durable outbox item through the guarded worker broker.
   * The owner ID must be generated by the trusted worker process, not by a
   * user request. A disconnected default orchestrator remains fail-closed.
   */
  async runNextWorkerDispatch(input: {
    tenantScope: WorkerTenantScope;
    ownerId: string;
    leaseMilliseconds: number;
    provider: IdempotentDispatchProvider;
    reconciliationProvider?: ProviderStatusReader;
    claimedOutbox?: WorkerDispatchOutbox;
    now?: () => number;
  }): Promise<WorkerRuntimeComposition | DurableDispatchPollResult> {
    const composition = await this.prepareWorkerRuntimeOperation(
      "claim_next_dispatch",
      input.now,
    );
    if (composition.status !== "COMPOSITION_AVAILABLE") return composition;

    const identityProvider = this.workerRuntimeDependencies?.identityProvider;
    if (!identityProvider) {
      return { status: "NOT_CONNECTED", missing: "IDENTITY_PROVIDER" };
    }
    return runNextDurableDispatch({
      broker: composition.broker,
      tenantScope: input.tenantScope,
      ownerId: input.ownerId,
      leaseMilliseconds: input.leaseMilliseconds,
      identityProvider,
      provider: input.provider,
      ...(input.reconciliationProvider ? { reconciliationProvider: input.reconciliationProvider } : {}),
      ...(input.claimedOutbox ? { claimedOutbox: input.claimedOutbox } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  /**
   * Runs one explicitly selected mission task through claim, approved request
   * binding, outbox enqueue, provider dispatch, fenced outcome and optional
   * reconciliation. This is a single bounded iteration, not a polling loop.
   */
  async runMissionTaskDispatch(input: {
    tenantScope: WorkerTenantScope;
    missionId: string;
    taskId: string;
    ownerId: string;
    leaseMilliseconds: number;
    provider: IdempotentDispatchProvider;
    reconciliationProvider?: ProviderStatusReader;
    now?: () => number;
  }): Promise<WorkerRuntimeComposition | ApprovedTaskEnqueueResult | DurableDispatchPollResult> {
    const composition = await this.prepareWorkerRuntimeOperation("claim_task", input.now);
    if (composition.status !== "COMPOSITION_AVAILABLE") return composition;

    const enqueue = await claimAndEnqueueApprovedTask({
      broker: composition.broker,
      tenantScope: input.tenantScope,
      missionId: input.missionId,
      taskId: input.taskId,
      ownerId: input.ownerId,
      leaseMilliseconds: input.leaseMilliseconds,
    });
    if (enqueue.status !== "ENQUEUED") return enqueue;

    return this.runNextWorkerDispatch({
      tenantScope: input.tenantScope,
      ownerId: input.ownerId,
      leaseMilliseconds: input.leaseMilliseconds,
      provider: input.provider,
      claimedOutbox: enqueue.outbox,
      ...(input.reconciliationProvider ? { reconciliationProvider: input.reconciliationProvider } : {}),
      ...(input.now ? { now: input.now } : {}),
    });
  }

  /**
   * Finds the next dependency-ready task from the caller's tenant-scoped
   * durable mission/task records and executes exactly one bounded worker
   * iteration. The database claim remains authoritative for approval, lease,
   * capability, and tenant checks; this scan is scheduling, not authorization.
   */
  async runNextReadyMissionTaskDispatch(input: {
    persistence: AsyncTenantPersistenceAdapter;
    scope: TenantScope;
    tenantScope: WorkerTenantScope;
    ownerId: string;
    leaseMilliseconds: number;
    provider: IdempotentDispatchProvider;
    reconciliationProvider?: ProviderStatusReader;
    now?: () => number;
  }): Promise<
    WorkerRuntimeComposition |
    ApprovedTaskEnqueueResult |
    DurableDispatchPollResult |
    { status: "NO_READY_TASK" } |
    { status: "NOT_CONNECTED"; missing: "TENANT_PERSISTENCE" } |
    { status: "SCHEDULER_SCAN_LIMIT_REACHED"; missionsScanned: number; tasksScanned: number } |
    { status: "NO_ELIGIBLE_AI_TASK" } |
    { status: "SCHEDULER_CANDIDATE_LIMIT_REACHED"; candidatesAttempted: number; candidatesAvailable: number }
  > {
    // Resolve trusted workload identity and the live principal registry
    // before reading tenant scheduling metadata. The claim path re-authorizes
    // immediately before every broker operation.
    const composition = await this.prepareWorkerRuntimeOperation("claim_task", input.now);
    if (composition.status !== "COMPOSITION_AVAILABLE") return composition;

    const scope = input.scope;
    requireCompleteScope(scope);
    const completeScope: TenantScope & { userId: string } = {
      ...scope,
      userId: scope.userId as string,
    };
    if (
      scope.organizationId !== input.tenantScope.organizationId ||
      scope.workspaceId !== input.tenantScope.workspaceId ||
      scope.userId !== input.tenantScope.userId
    ) {
      throw new TenantPersistenceError("INVALID_TENANT_SCOPE", "Scheduler scan and worker claim must use the same tenant scope.");
    }

    const [missions, tasks] = await Promise.all([
      input.persistence.list<Mission>(scope, { entityType: "MISSION", limit: MAX_SCHEDULER_MISSIONS_PER_TENANT_SCAN }),
      input.persistence.list<MissionTask>(scope, { entityType: "TASK", limit: MAX_SCHEDULER_TASKS_PER_TENANT_SCAN }),
    ]);
    // A full page may hide additional ready work. Never silently schedule from
    // a truncated tenant snapshot; surface bounded capacity for operator action.
    if (schedulerScanReachedCapacity(missions.length, tasks.length)) {
      return {
        status: "SCHEDULER_SCAN_LIMIT_REACHED",
        missionsScanned: missions.length,
        tasksScanned: tasks.length,
      };
    }

    assertSchedulerTenantSnapshotIntegrity(scope, missions, tasks);
    const tasksByMission = new Map<string, MissionTask[]>();
    for (const record of tasks) {
      const task = record.data;
      const group = tasksByMission.get(task.missionId) ?? [];
      group.push(task);
      tasksByMission.set(task.missionId, group);
    }

    const readyCandidates = missions
      .filter((record) => record.data.status === "READY" || record.data.status === "RUNNING")
      .flatMap((record) => {
        const missionTasks = tasksByMission.get(record.data.id) ?? [];
        const byId = new Map(missionTasks.map((task) => [task.id, task]));
        return missionTasks
          .filter((task) =>
            (task.status === "PENDING" || task.status === "READY") &&
            task.dependencyIds.every((dependencyId) => byId.get(dependencyId)?.status === "COMPLETED")
          )
          .map((task) => ({ mission: record.data, task }));
      })
      .sort((left, right) =>
        left.mission.createdAt.localeCompare(right.mission.createdAt) ||
        left.task.order - right.task.order ||
        left.task.id.localeCompare(right.task.id)
      );

    if (readyCandidates.length === 0) return { status: "NO_READY_TASK" };

    // Filter by the immutable persisted task contract before applying the
    // bounded claim window. Otherwise a prefix of non-AI work can consume all
    // 25 claim attempts on every poll and permanently starve later AI tasks.
    // This is only a scheduling optimization: the durable DB claim remains
    // authoritative and re-checks capability, approval, lease and tenant.
    const candidates = readyCandidates.filter(({ task }) => isEligibleAiSchedulerTask(task));
    if (candidates.length === 0) return { status: "NO_ELIGIBLE_AI_TASK" };

    let capabilityDenied = 0;
    // Include a time bucket in the rotation key. A stable owner-only hash
    // would select the same first 25 tasks forever when the queue is larger
    // than the per-poll claim window, starving every candidate outside it.
    let rotationTime: number;
    try {
      rotationTime = input.now?.() ?? Date.now();
    } catch {
      return { status: "NO_READY_TASK" };
    }
    if (!Number.isFinite(rotationTime) || rotationTime < 0) return { status: "NO_READY_TASK" };
    const rotationKey = input.ownerId + ":" + Math.floor(rotationTime / 1_000).toString();
    const claimCandidates = rotateSchedulerCandidates(candidates, input.ownerId, MAX_SCHEDULER_CANDIDATE_CLAIMS_PER_POLL, rotationKey);
    for (const candidate of claimCandidates) {
      const result = await this.runMissionTaskDispatch({
        tenantScope: input.tenantScope,
        missionId: candidate.mission.id,
        taskId: candidate.task.id,
        ownerId: input.ownerId,
        leaseMilliseconds: input.leaseMilliseconds,
        provider: input.provider,
        ...(input.reconciliationProvider ? { reconciliationProvider: input.reconciliationProvider } : {}),
        ...(input.now ? { now: input.now } : {}),
      });
      if (result.status === "CAPABILITY_DENIED") {
        capabilityDenied += 1;
        continue;
      }

      // Bridge an acknowledged worker outcome into the durable mission graph.
      // Tasks that explicitly require verification remain VERIFYING until a
      // separately persisted, task-bound PASSED verification and evidence set
      // is supplied; provider acknowledgement alone is never verification.
      if (result.status === "PROCESSED" &&
          result.result.status === "RECORDED" &&
          result.result.outcome === "ACKNOWLEDGED") {
        const persistedTask = await input.persistence.get<MissionTask>(
          completeScope, "TASK", candidate.task.id,
        );
        if (persistedTask && persistedTask.data.missionId === candidate.mission.id &&
            persistedTask.data.status === "RUNNING") {
          await this.transitionTaskDurable({
            scope: input.scope,
            persistence: input.persistence,
            missionId: candidate.mission.id,
            taskId: candidate.task.id,
            status: "VERIFYING",
          });
          // Provider acknowledgement is sufficient only for tasks whose
          // persisted contract explicitly says verification is not required.
          // Verification-gated tasks stop at VERIFYING until a separately
          // persisted, task-bound PASSED result and evidence authorize completion.
          if (!candidate.task.verificationRequired) {
            await this.transitionTaskDurable({
              scope: input.scope,
              persistence: input.persistence,
              missionId: candidate.mission.id,
              taskId: candidate.task.id,
              status: "COMPLETED",
            });
          }
        } else if (persistedTask && persistedTask.data.missionId === candidate.mission.id &&
                   persistedTask.data.status === "VERIFYING" &&
                   !candidate.task.verificationRequired) {
          await this.transitionTaskDurable({
            scope: input.scope,
            persistence: input.persistence,
            missionId: candidate.mission.id,
            taskId: candidate.task.id,
            status: "COMPLETED",
          });
        }
      }
      return result;
    }

    if (candidates.length > claimCandidates.length) {
      return {
        status: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
        candidatesAttempted: claimCandidates.length,
        candidatesAvailable: candidates.length,
      };
    }
    if (capabilityDenied === claimCandidates.length) return { status: "NO_ELIGIBLE_AI_TASK" };
    return { status: "NO_READY_TASK" };
  }

  /**
   * Applies a mission-engine task transition and persists both task and
   * aggregate mission state with version-checked writes in one transaction.
   * A rejected graph/transition or stale version rolls back the whole change.
   */
  async transitionTaskDurable(
    input: {
      scope: TenantScope;
      persistence: AsyncTenantPersistenceAdapter;
      missionId: string;
      taskId: string;
      status: MissionTask["status"];
      /** Required when a verification-gated task is being completed. */
      verificationRequestId?: string;
    },
  ): Promise<MissionSnapshot> {
    const scope = input.scope;
    requireCompleteScope(scope);
    const completeScope: TenantScope & { userId: string } = {
      ...scope,
      userId: scope.userId as string,
    };
    return input.persistence.transaction(completeScope, async (transaction) => {
      const missionRecord = await transaction.get<Mission>(
        completeScope, "MISSION", input.missionId,
      );
      if (!missionRecord) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission record was not found.");
      if (
        missionRecord.id !== input.missionId ||
        !missionRecord.data ||
        typeof missionRecord.data !== "object" ||
        missionRecord.data.id !== input.missionId ||
        !Array.isArray(missionRecord.data.taskIds) ||
        missionRecord.data.taskIds.some((id) => typeof id !== "string" || !id.trim()) ||
        new Set(missionRecord.data.taskIds).size !== missionRecord.data.taskIds.length
      ) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted mission identity or task graph index is malformed.");
      }

      const taskRecords = await Promise.all(
        missionRecord.data.taskIds.map((id) =>
          transaction.get<MissionTask>(completeScope, "TASK", id),
        ),
      );
      if (taskRecords.some((record) => !record)) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task graph is incomplete in durable storage.");
      }

      const records = taskRecords.filter((record): record is NonNullable<typeof record> => Boolean(record));
      if (records.some((record) =>
        record.entityType !== "TASK" ||
        record.id !== record.data?.id ||
        record.data?.missionId !== input.missionId ||
        !Array.isArray(record.data?.dependencyIds) ||
        record.data.dependencyIds.some((id) => typeof id !== "string" || !id.trim())
      )) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted task identity or mission binding is malformed.");
      }
      const tasks = records.map((record) => record.data);
      const targetTask = tasks.find((task) => task.id === input.taskId);
      if (!targetTask) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
      }

      if (input.status === "COMPLETED" && targetTask.verificationRequired) {
        const verificationRequestId = input.verificationRequestId;
        if (!verificationRequestId?.trim()) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "A persisted PASSED verification is required before completing this task.");
        }
        const verificationRequest = await transaction.get<VerificationRequest>(
          completeScope, "VERIFICATION_REQUEST", verificationRequestId,
        );
        const verificationRecords = await transaction.list<VerificationResult>(
          completeScope, { entityType: "VERIFICATION", limit: 500 },
        );
        // AsyncVerificationService stores immutable result IDs, not request IDs.
        // Resolve by the bound request ID and select the newest persisted result;
        // never assume the verification record's storage key equals its request ID.
        const verification = verificationRecords
          .filter((record) =>
            record.id === record.data.id &&
            record.data.requestId === verificationRequestId)
          .sort((left, right) =>
            Date.parse(right.data.verifiedAt) - Date.parse(left.data.verifiedAt))[0];
        if (!verificationRequest ||
            verificationRequest.data.id !== verificationRequestId ||
            verificationRequest.data.missionId !== input.missionId ||
            verificationRequest.data.taskId !== input.taskId ||
            !verification) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted verification is not bound to this mission task.");
        }
        assertPersistedVerificationPassed(verificationRequest.data, verification.data);
        const evidence = await Promise.all(
          verification.data.evidenceIds.map((evidenceId) =>
            transaction.get<Evidence>(completeScope, "EVIDENCE", evidenceId),
          ),
        );
        if (evidence.some((record, index) =>
          !record ||
          !isValidPersistedEvidence(record.data, record.id) ||
          record.id !== verification.data.evidenceIds[index] ||
          record.data.verificationRequestId !== verificationRequestId ||
          record.data.missionId !== input.missionId ||
          record.data.taskId !== input.taskId ||
          (record.data.executionRequestId || undefined) !==
            (verificationRequest.data.executionRequestId || undefined)
        )) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "Verification evidence is missing or belongs to a different mission task.");
        }
      }

      const transition = this.missionEngine.updateTaskStatus(
        missionRecord.data, tasks, input.taskId, input.status,
      );
      const previousTask = records.find((record) => record.id === input.taskId);
      const nextTask = transition.tasks.find((task) => task.id === input.taskId);
      if (!previousTask || !nextTask) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
      }

      if (JSON.stringify(previousTask.data) !== JSON.stringify(nextTask)) {
        await transaction.update(
          completeScope, "TASK", input.taskId, previousTask.version, nextTask,
        );
      }
      if (JSON.stringify(missionRecord.data) !== JSON.stringify(transition.mission)) {
        await transaction.update(
          completeScope, "MISSION", input.missionId, missionRecord.version, transition.mission,
        );
      }

      // Persist a deterministic, tenant-scoped completion memory in the same
      // transaction as the task/mission transition. Only the first transition
      // into COMPLETED writes it; retries cannot create duplicate memories.
      if (input.status === "COMPLETED" && previousTask.data.status !== "COMPLETED") {
        const memoryId = "mission_task_completion_" + input.taskId;
        const memory: HappyMemory = {
          id: memoryId,
          type: "TASK",
          scope: "TASK",
          userId: completeScope.userId,
          workspaceId: scope.workspaceId,
          missionId: input.missionId,
          taskId: input.taskId,
          key: "mission.task.completion",
          value: JSON.stringify({
            missionGoal: missionRecord.data.goal,
            taskTitle: previousTask.data.title,
            status: "COMPLETED",
            verification: targetTask.verificationRequired ? "PASSED" : "NOT_REQUIRED",
            verificationRequestId: targetTask.verificationRequired ? input.verificationRequestId : undefined,
          }),
          confidence: targetTask.verificationRequired ? "HIGH" : "MEDIUM",
          source: targetTask.verificationRequired
            ? "MISSION_ORCHESTRATOR_VERIFIED_COMPLETION"
            : "MISSION_ORCHESTRATOR_COMPLETION",
          createdAt: nextTask.updatedAt,
          updatedAt: nextTask.updatedAt,
        };
        await transaction.create(completeScope, "MEMORY", memoryId, memory);
      }
      return {
        mission: transition.mission,
        graph: this.graphEngine.buildGraph(transition.tasks),
      };
    });
  }

  /**
   * Creates the mission and all task rows atomically under the exact verified
   * tenant principal. This adapter must be a real transactional store in
   * production; the in-memory adapter is suitable only for contract tests.
   */
  async createDurable(
    plan: ExecutionPlan,
    scope: TenantScope,
    persistence: AsyncTenantPersistenceAdapter,
  ): Promise<MissionSnapshot> {
    requireCompleteScope(scope);
    const snapshot = this.create(plan);
    const atomicPersistence = persistence as AsyncTenantPersistenceAdapter & {
      createMissionGraph?: (
        tenantScope: TenantScope,
        mission: Mission,
        tasks: readonly MissionTask[],
      ) => Promise<void>;
    };
    if (typeof atomicPersistence.createMissionGraph === "function") {
      // PostgREST cannot share a transaction across independent RPC calls.
      // Use one server-side RPC for the complete mission + task graph.
      await atomicPersistence.createMissionGraph(scope, snapshot.mission, snapshot.graph.tasks);
    } else {
      await persistence.transaction(scope, async (transaction) => {
        await transaction.create(scope, "MISSION", snapshot.mission.id, snapshot.mission);
        for (const task of snapshot.graph.tasks) {
          await transaction.create(scope, "TASK", task.id, task);
        }
      });
    }
    return snapshot;
  }

  create(plan: ExecutionPlan): MissionSnapshot {
    const mission = this.missionEngine.createMission(plan);
    const taskIdByStepId = new Map<string, string>(
      plan.steps.map((step, index) => [step.id, mission.taskIds[index]] as const),
    );
    // Legacy planners may omit dependency edges entirely. Preserve their
    // historical sequential execution, while honoring explicit DAG edges.
    const hasDeclaredDependencies = plan.steps.some(
      (step) => step.dependencies.length > 0,
    );

    const tasks: MissionTask[] = plan.steps.map(
      (step, index) => ({
        id: mission.taskIds[index],
        missionId: mission.id,
        action: step.action,
        title: step.title,
        description: step.description,
        targetReference: step.targetReference,
        executionCapability: step.executionCapability,
        executionInput: step.executionInput,
        status: "PENDING",
        dependencyIds: hasDeclaredDependencies
          ? step.dependencies.map((dependencyId) => {
              const dependencyTaskId = taskIdByStepId.get(dependencyId);
              if (!dependencyTaskId) {
                throw new Error(`Mission plan dependency could not be mapped: ${dependencyId}.`);
              }
              return dependencyTaskId;
            })
          : index === 0
            ? []
            : [mission.taskIds[index - 1]],
        dependentTaskIds: [],
        order: step.order,
        retryCount: 0,
        maxRetries: 3,
        requiresApproval: step.requiresApproval,
        verificationRequired: step.verificationRequired,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      }),
    );

    const graph = this.graphEngine.buildGraph(tasks);
    mission.rootTaskIds = graph.roots;

    return {
      mission,
      graph,
    };
  }
}
