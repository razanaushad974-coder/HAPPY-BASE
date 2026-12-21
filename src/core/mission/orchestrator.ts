import type {
  ExecutionPlan,
} from "../reasoning/types";

import type {
  Mission,
  MissionSnapshot,
  MissionTask,
} from "./types";

import { MissionEngine } from "./mission-engine";

/** A partially blocked mission may still contain independent ready roots. */
export function isMissionSchedulable(status: Mission["status"]): boolean {
  return status === "READY" || status === "RUNNING" || status === "BLOCKED";
}

export const MAX_SCHEDULER_MISSIONS_PER_TENANT_SCAN = 200;
// The worker tenant-persistence RPC currently accepts at most 500 records per list call.
// Keep the scheduler request within that database contract and fail closed at capacity.
export const MAX_SCHEDULER_TASKS_PER_TENANT_SCAN = 500;
export const MAX_SCHEDULER_CANDIDATE_CLAIMS_PER_POLL = 25;

/** Rotate bounded candidate claims between worker iterations to avoid repeatedly blocking behind a non-AI task. */
export function rotateSchedulerCandidates<T>(
  candidates: readonly T[],
  ownerId: string,
  maximum = MAX_SCHEDULER_CANDIDATE_CLAIMS_PER_POLL,
): readonly T[] {
  if (typeof ownerId !== "string" || !ownerId.trim() ||
      !Number.isSafeInteger(maximum) || maximum < 1 || maximum > MAX_SCHEDULER_TASKS_PER_TENANT_SCAN) {
    throw new TypeError("INVALID_SCHEDULER_CANDIDATE_ROTATION");
  }
  if (candidates.length === 0) return [];
  let hash = 2_166_136_261;
  for (let index = 0; index < ownerId.length; index += 1) {
    hash = Math.imul(hash ^ ownerId.charCodeAt(index), 16_777_619) >>> 0;
  }
  const start = hash % candidates.length;
  const count = Math.min(candidates.length, maximum);
  return Object.freeze(Array.from({ length: count }, (_, index) => candidates[(start + index) % candidates.length]));
}

export function schedulerScanReachedCapacity(missionCount: number, taskCount: number): boolean {
  return missionCount >= MAX_SCHEDULER_MISSIONS_PER_TENANT_SCAN ||
    taskCount >= MAX_SCHEDULER_TASKS_PER_TENANT_SCAN;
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
  runNextRecoveredDispatch,
  type ApprovedTaskEnqueueResult,
  type DurableDispatchPollResult,
  type DurableRecoveryPollResult,
  type IdempotentDispatchProvider,
} from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import type { TenantScope } from "../state/types";
import { supportsAtomicMissionGraphPersistence } from "./atomic-mission-graph-persistence";

import type { VerificationRequest, VerificationResult } from "../verification/types";
import type { Evidence } from "../evidence/types";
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
  }
}

export function hasCompletePassedVerification(
  request: VerificationRequest,
  result: VerificationResult,
): boolean {
  if (!Array.isArray(request.criteria) || request.criteria.length === 0 ||
      !Array.isArray(result.passedCriteria) ||
      !Array.isArray(result.failedCriteria) ||
      !Array.isArray(result.partialCriteria) ||
      result.confidence !== "HIGH") return false;

  const criterionIds = request.criteria.map((criterion) => criterion.id);
  if (criterionIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(criterionIds).size !== criterionIds.length) return false;
  const requiredIds = request.criteria
    .filter((criterion) => criterion.required === true)
    .map((criterion) => criterion.id);
  if (requiredIds.length === 0) return false;

  const outcomes = [
    ...result.passedCriteria,
    ...result.failedCriteria,
    ...result.partialCriteria,
  ];
  if (outcomes.some((id) => typeof id !== "string" || !id.trim()) ||
      outcomes.length !== criterionIds.length ||
      new Set(outcomes).size !== outcomes.length ||
      outcomes.some((id) => !criterionIds.includes(id))) return false;

  const passed = new Set(result.passedCriteria);
  const failed = new Set(result.failedCriteria);
  const partial = new Set(result.partialCriteria);
  // A persisted PASSED result must represent a complete pass, not merely
  // satisfy required criteria while recording failed or partial outcomes.
  return failed.size === 0 &&
    partial.size === 0 &&
    passed.size === criterionIds.length &&
    criterionIds.every((id) => passed.has(id)) &&
    requiredIds.every((id) => passed.has(id));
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
   * Runs one bounded recovery iteration for an expired/ambiguous dispatch.
   * Recovery uses its own fenced attempt and never inherits the original task
   * lease as authority to replay a provider side effect.
   */
  async runNextRecoveredWorkerDispatch(input: {
    tenantScope: WorkerTenantScope;
    leaseMilliseconds: number;
    provider: IdempotentDispatchProvider;
    now?: () => number;
  }): Promise<WorkerRuntimeComposition | DurableRecoveryPollResult> {
    const composition = await this.prepareWorkerRuntimeOperation(
      "list_recoverable_dispatches",
      input.now,
    );
    if (composition.status !== "COMPOSITION_AVAILABLE") return composition;
    const identityProvider = this.workerRuntimeDependencies?.identityProvider;
    if (!identityProvider) {
      return { status: "NOT_CONNECTED", missing: "IDENTITY_PROVIDER" };
    }
    return runNextRecoveredDispatch({
      broker: composition.broker,
      tenantScope: input.tenantScope,
      leaseMilliseconds: input.leaseMilliseconds,
      identityProvider,
      provider: input.provider,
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

    const candidates = missions
      .filter((record) => isMissionSchedulable(record.data.status))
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

    if (candidates.length === 0) return { status: "NO_READY_TASK" };

    // The durable DB claim is authoritative for execution capability. This
    // worker is pinned to AI, so a non-AI candidate is rejected transactionally
    // by the capability predicate. Continue to another bounded candidate
    // rather than letting the first non-AI task starve eligible AI work.
    let capabilityDenied = 0;
    const claimCandidates = rotateSchedulerCandidates(candidates, input.ownerId);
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

  private async transitionTaskWithAtomicPersistence(input: {
    scope: TenantScope;
    persistence: AsyncTenantPersistenceAdapter;
    missionId: string;
    taskId: string;
    status: MissionTask["status"];
    verificationRequestId?: string;
  }): Promise<MissionSnapshot> {
    const scope = input.scope;
    requireCompleteScope(scope);
    if (!supportsAtomicMissionGraphPersistence(input.persistence)) {
      throw new TenantPersistenceError("PERSISTENCE_NOT_CONNECTED");
    }

    const missionRecord = await input.persistence.get<Mission>(scope, "MISSION", input.missionId);
    if (!missionRecord) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission record was not found.");
    const taskRecords = await Promise.all(
      missionRecord.data.taskIds.map((id) => input.persistence.get<MissionTask>(scope, "TASK", id)),
    );
    if (taskRecords.some((record) => !record)) {
      throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task graph is incomplete in durable storage.");
    }
    const records = taskRecords.filter((record): record is NonNullable<typeof record> => Boolean(record));
    const tasks = records.map((record) => record.data);
    const targetTask = tasks.find((task) => task.id === input.taskId);
    if (!targetTask) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task was not found in its declared graph.");
    if (targetTask.status === input.status) {
      return {
        mission: missionRecord.data,
        graph: this.graphEngine.buildGraph(tasks),
      };
    }

    if (input.status === "COMPLETED" && targetTask.verificationRequired) {
      const verificationRequestId = input.verificationRequestId;
      if (!verificationRequestId?.trim()) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "A persisted PASSED verification is required before completing this task.");
      }
      const verificationRequest = await input.persistence.get<VerificationRequest>(
        scope, "VERIFICATION_REQUEST", verificationRequestId,
      );
      const directVerification = await input.persistence.get<VerificationResult>(
        scope, "VERIFICATION", verificationRequestId,
      );
      const verification = directVerification?.data.requestId === verificationRequestId
        ? directVerification
        : (await input.persistence.list<VerificationResult>(scope, { entityType: "VERIFICATION" }))
            .filter((record) =>
              record.id === record.data.id &&
              record.data.requestId === verificationRequestId &&
              Number.isFinite(Date.parse(record.data.verifiedAt)),
            )
            .sort((left, right) =>
              Date.parse(right.data.verifiedAt) - Date.parse(left.data.verifiedAt) ||
              right.id.localeCompare(left.id),
            )[0];
      if (!verificationRequest || !verification ||
          verificationRequest.id !== verificationRequestId ||
          verificationRequest.entityType !== "VERIFICATION_REQUEST" ||
          verificationRequest.organizationId !== scope.organizationId ||
          verificationRequest.workspaceId !== scope.workspaceId ||
          verificationRequest.userId !== scope.userId ||
          verification.id !== verification.data.id ||
          verification.entityType !== "VERIFICATION" ||
          verification.organizationId !== scope.organizationId ||
          verification.workspaceId !== scope.workspaceId ||
          verification.userId !== scope.userId ||
          verificationRequest.data.id !== verificationRequestId ||
          verificationRequest.data.missionId !== input.missionId ||
          verificationRequest.data.taskId !== input.taskId ||
          verification.data.requestId !== verificationRequestId ||
          !verification.data.id?.trim() ||
          !Number.isFinite(Date.parse(verification.data.verifiedAt)) ||
          verification.data.status !== "PASSED" ||
            !hasCompletePassedVerification(verificationRequest.data, verification.data) ||
          !Array.isArray(verification.data.evidenceIds) ||
          verification.data.evidenceIds.length === 0 ||
          verification.data.evidenceIds.some((id) => typeof id !== "string" || !id.trim()) ||
          new Set(verification.data.evidenceIds).size !== verification.data.evidenceIds.length) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted verification is not PASSED or is not bound to this mission task.");
      }
      const evidence = await Promise.all(
        verification.data.evidenceIds.map((evidenceId) => input.persistence.get<Evidence>(scope, "EVIDENCE", evidenceId)),
      );
      if (evidence.some((record, index) =>
        !record ||
        record.id !== verification.data.evidenceIds[index] ||
        record.entityType !== "EVIDENCE" ||
        record.organizationId !== scope.organizationId ||
        record.workspaceId !== scope.workspaceId ||
        record.userId !== scope.userId ||
        record.data.id !== verification.data.evidenceIds[index] ||
        record.data.verificationRequestId !== verificationRequestId ||
        record.data.missionId !== input.missionId ||
        record.data.taskId !== input.taskId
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

    await input.persistence.transitionMissionTask(scope, {
      missionId: input.missionId,
      taskId: input.taskId,
      expectedMissionVersion: missionRecord.version,
      expectedTaskVersion: previousTask.version,
      nextMission: transition.mission,
      nextTask,
      ...(input.verificationRequestId ? { verificationRequestId: input.verificationRequestId } : {}),
    });

    return {
      mission: transition.mission,
      graph: this.graphEngine.buildGraph(transition.tasks),
    };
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
    if (supportsAtomicMissionGraphPersistence(input.persistence)) {
      return this.transitionTaskWithAtomicPersistence(input);
    }
    return input.persistence.transaction(scope, async (transaction) => {
      const missionRecord = await transaction.get<Mission>(
        scope, "MISSION", input.missionId,
      );
      if (!missionRecord) throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission record was not found.");

      const taskRecords = await Promise.all(
        missionRecord.data.taskIds.map((id) =>
          transaction.get<MissionTask>(scope, "TASK", id),
        ),
      );
      if (taskRecords.some((record) => !record)) {
        throw new TenantPersistenceError("RECORD_NOT_FOUND", "Mission task graph is incomplete in durable storage.");
      }

      const records = taskRecords.filter((record): record is NonNullable<typeof record> => Boolean(record));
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
          scope, "VERIFICATION_REQUEST", verificationRequestId,
        );
        const directVerification = await transaction.get<VerificationResult>(
          scope, "VERIFICATION", verificationRequestId,
        );
        const verification = directVerification?.data.requestId === verificationRequestId
          ? directVerification
          : (await transaction.list<VerificationResult>(scope, { entityType: "VERIFICATION" }))
              .filter((record) =>
                record.id === record.data.id &&
                record.data.requestId === verificationRequestId &&
                Number.isFinite(Date.parse(record.data.verifiedAt)),
              )
              .sort((left, right) =>
                Date.parse(right.data.verifiedAt) - Date.parse(left.data.verifiedAt) ||
                right.id.localeCompare(left.id),
              )[0];
        if (!verificationRequest || !verification ||
            verificationRequest.id !== verificationRequestId ||
            verificationRequest.entityType !== "VERIFICATION_REQUEST" ||
            verificationRequest.organizationId !== scope.organizationId ||
            verificationRequest.workspaceId !== scope.workspaceId ||
            verificationRequest.userId !== scope.userId ||
            verification.id !== verification.data.id ||
            verification.entityType !== "VERIFICATION" ||
            verification.organizationId !== scope.organizationId ||
            verification.workspaceId !== scope.workspaceId ||
            verification.userId !== scope.userId ||
            verificationRequest.data.id !== verificationRequestId ||
            verificationRequest.data.missionId !== input.missionId ||
            verificationRequest.data.taskId !== input.taskId ||
            verification.data.requestId !== verificationRequestId ||
            !verification.data.id?.trim() ||
            !Number.isFinite(Date.parse(verification.data.verifiedAt)) ||
            verification.data.status !== "PASSED" ||
            !hasCompletePassedVerification(verificationRequest.data, verification.data) ||
            !Array.isArray(verification.data.evidenceIds) ||
            verification.data.evidenceIds.length === 0 ||
            verification.data.evidenceIds.some((id) => typeof id !== "string" || !id.trim()) ||
            new Set(verification.data.evidenceIds).size !== verification.data.evidenceIds.length) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persisted verification is not PASSED or is not bound to this mission task.");
        }
        const evidence = await Promise.all(
          verification.data.evidenceIds.map((evidenceId) =>
            transaction.get<Evidence>(scope, "EVIDENCE", evidenceId),
          ),
        );
        if (evidence.some((record, index) =>
          !record ||
          record.id !== verification.data.evidenceIds[index] ||
          record.entityType !== "EVIDENCE" ||
          record.organizationId !== scope.organizationId ||
          record.workspaceId !== scope.workspaceId ||
          record.userId !== scope.userId ||
          record.data.id !== verification.data.evidenceIds[index] ||
          record.data.verificationRequestId !== verificationRequestId ||
          record.data.missionId !== input.missionId ||
          record.data.taskId !== input.taskId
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
          scope, "TASK", input.taskId, previousTask.version, nextTask,
        );
      }
      if (JSON.stringify(missionRecord.data) !== JSON.stringify(transition.mission)) {
        await transaction.update(
          scope, "MISSION", input.missionId, missionRecord.version, transition.mission,
        );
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
    if (supportsAtomicMissionGraphPersistence(persistence)) {
      await persistence.createMissionGraph(scope, snapshot.mission, snapshot.graph.tasks);
      return snapshot;
    }
    await persistence.transaction(scope, async (transaction) => {
      await transaction.create(scope, "MISSION", snapshot.mission.id, snapshot.mission);
      for (const task of snapshot.graph.tasks) {
        await transaction.create(scope, "TASK", task.id, task);
      }
    });
    return snapshot;
  }

  create(plan: ExecutionPlan): MissionSnapshot {
    const mission = this.missionEngine.createMission(plan);

    const taskIdByStepId = new Map(plan.steps.map((step, index) => [step.id, mission.taskIds[index]]));
    const tasks: MissionTask[] = plan.steps.map((step, index) => {
      const dependencies = new Set<string>();
      const dependencyIds = step.dependencies.map((dependencyStepId) => {
        if (typeof dependencyStepId !== "string" || !dependencyStepId.trim() ||
            dependencyStepId === step.id || dependencies.has(dependencyStepId)) {
          throw new Error(`Mission plan step ${step.id} has invalid or duplicate dependencies.`);
        }
        dependencies.add(dependencyStepId);
        const taskId = taskIdByStepId.get(dependencyStepId);
        if (!taskId) throw new Error(`Mission plan step ${step.id} references an unknown dependency.`);
        return taskId;
      });
      return {
        id: mission.taskIds[index],
        missionId: mission.id,
        action: step.action,
        title: step.title,
        description: step.description,
        targetReference: step.targetReference,
        status: "PENDING",
        dependencyIds,
        dependentTaskIds: [],
        order: step.order,
        retryCount: 0,
        maxRetries: 3,
        requiresApproval: step.requiresApproval,
        verificationRequired: step.verificationRequired,
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };
    });

    const graph = this.graphEngine.buildGraph(tasks);

    return {
      mission,
      graph,
    };
  }
}