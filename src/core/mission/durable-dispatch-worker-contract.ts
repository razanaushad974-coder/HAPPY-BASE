import { isVerifiedWorkerIdentity, type WorkerCapability, type WorkerIdentityResolution } from "./trusted-worker-identity";
import type { ExecutionRequest, ExecutionRisk } from "../execution/types";
import type {
  WorkerDatabaseBroker,
  WorkerDispatchOutbox,
  WorkerTaskLease,
  WorkerTenantScope,
} from "./worker-database-broker";
import { isValidDispatchAttemptFence, sameDispatchAttemptFence, type DispatchAttemptFence } from "./dispatch-attempt-runtime-gate";
import {
  reconcileProviderDispatch,
  type ProviderStatusReader,
  type ProviderReconciliationEvidenceStore,
  type ReconciliationResult,
} from "./provider-dispatch-reconciliation";
import {
  createExecutionIdempotencyKey,
  createExecutionPayloadDigest,
  type MissionTaskLease,
} from "./durable-scheduler-contract";

export type ProviderDispatchObservation =
  | { kind: "ACKNOWLEDGED"; provider: string; providerRequestId: string; response: unknown }
  | { kind: "DEFINITIVE_FAILURE"; provider: string; providerRequestId: string; code: string; message: string };

export interface IdempotentDispatchProvider {
  readonly providerId: string;
  /** Must mean the provider deduplicates repeated calls for the same key. */
  readonly supportsIdempotencyKeys: true;
  dispatch(
    request: ExecutionRequest,
    options: { idempotencyKey: string; outboxId: string },
  ): Promise<ProviderDispatchObservation>;
}

export interface ClaimedDispatch {
  outboxId: string;
  idempotencyKey: string;
  executionRequestId: string;
  leaseId: string;
  ownerId: string;
  fencingToken: number;
  request: ExecutionRequest;
}

export type PersistedDispatchOutcome =
  | { status: "ACKNOWLEDGED"; outcome: Record<string, unknown> }
  | { status: "FAILED"; outcome: Record<string, unknown> }
  | { status: "AMBIGUOUS"; outcome: Record<string, unknown> }
  | { status: "RECONCILIATION_REQUIRED"; outcome: Record<string, unknown> };

export type ApprovedTaskEnqueueResult =
  | { status: "ENQUEUED"; outbox: WorkerDispatchOutbox; outboxId: string; executionRequestId: string; idempotencyKey: string }
  | { status: "CLAIM_FAILED" | "CAPABILITY_DENIED" | "APPROVED_REQUEST_INVALID" | "ENQUEUE_RESULT_UNKNOWN"; missionId: string; taskId: string };

/** One bounded task claim and immutable outbox enqueue. Never polls or retries. */
export async function claimAndEnqueueApprovedTask(input: {
  broker: Pick<WorkerDatabaseBroker, "claimTask" | "heartbeatLease" | "enqueueDispatch">;
  tenantScope: WorkerTenantScope;
  missionId: string;
  taskId: string;
  ownerId: string;
  leaseMilliseconds: number;
}): Promise<ApprovedTaskEnqueueResult> {
  const { missionId, taskId } = input;
  let lease: WorkerTaskLease;
  try {
    lease = await input.broker.claimTask({
      tenantScope: input.tenantScope, missionId, taskId,
      ownerId: input.ownerId, leaseMilliseconds: input.leaseMilliseconds,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    const code = error && typeof error === "object" && "code" in error
      ? String((error as { code?: unknown }).code ?? "")
      : "";
    if (message.includes("WORKER_EXECUTION_CAPABILITY_DENIED") || code === "WORKER_EXECUTION_CAPABILITY_DENIED") {
      return { status: "CAPABILITY_DENIED", missionId, taskId };
    }
    return { status: "CLAIM_FAILED", missionId, taskId };
  }

  const request = lease.executionRequest;
  if (!request || request.missionId !== missionId || request.taskId !== taskId ||
      request.approved !== true || request.requiresApproval !== true || request.risk !== "HIGH") {
    return { status: "APPROVED_REQUEST_INVALID", missionId, taskId };
  }

  try {
    await input.broker.heartbeatLease({
      tenantScope: input.tenantScope, missionId, taskId,
      leaseId: lease.leaseId, ownerId: input.ownerId,
      fencingToken: lease.fencingToken, leaseMilliseconds: input.leaseMilliseconds,
    });
  } catch {
    return { status: "ENQUEUE_RESULT_UNKNOWN", missionId, taskId };
  }

  const missionLease: MissionTaskLease = {
    id: lease.leaseId,
    scope: input.tenantScope,
    missionId,
    taskId,
    ownerId: input.ownerId,
    attempt: lease.attempt,
    fencingToken: lease.fencingToken,
    expiresAt: lease.expiresAt,
  };
  const idempotencyKey = createExecutionIdempotencyKey(missionLease, request);
  const payloadDigest = createExecutionPayloadDigest(request);
  const payload = Object.freeze({
    id: request.id,
    taskId: request.taskId,
    missionId: request.missionId,
    capability: request.capability,
    action: request.action,
    input: request.input,
    targetReference: request.targetReference ?? null,
    requiresApproval: true,
    approved: true,
    risk: request.risk,
    createdAt: request.createdAt,
  });

  try {
    const outbox = await input.broker.enqueueDispatch({
      tenantScope: input.tenantScope, missionId, taskId,
      leaseId: lease.leaseId, ownerId: input.ownerId,
      fencingToken: lease.fencingToken,
      executionRequestId: request.id,
      idempotencyKey, capability: request.capability,
      action: request.action, payloadDigest, payload,
    });
    if (outbox.missionId !== missionId || outbox.taskId !== taskId ||
        outbox.executionRequestId !== request.id || outbox.leaseId !== lease.leaseId ||
        outbox.fencingToken !== lease.fencingToken || outbox.idempotencyKey !== idempotencyKey ||
        outbox.payloadDigest !== payloadDigest || outbox.status !== "PENDING") {
      return { status: "ENQUEUE_RESULT_UNKNOWN", missionId, taskId };
    }
    return { status: "ENQUEUED", outbox, outboxId: outbox.outboxId, executionRequestId: request.id, idempotencyKey };
  } catch {
    // Commit may have succeeded before a transport failure. Never replay blindly.
    return { status: "ENQUEUE_RESULT_UNKNOWN", missionId, taskId };
  }
}

export interface DispatchOutcomeRecorder {
  /** Must be a tenant-authenticated, fenced, one-time database operation. */
  recordOnce(dispatch: ClaimedDispatch, outcome: PersistedDispatchOutcome): Promise<void>;
}

export type DispatchWorkerResult =
  | { status: "RECORDED"; outcome: PersistedDispatchOutcome["status"] }
  | { status: "RECONCILIATION_REQUIRED"; reason: string }
  | { status: "OUTCOME_PERSISTENCE_FAILED"; reason: string };

export interface TrustedWorkerIdentityResolver {
  /** Must perform a fresh server-side credential read and cryptographic verification. */
  getVerifiedWorkerIdentity(): Promise<WorkerIdentityResolution>;
}

export type DurableDispatchPollResult =
  | { status: "NO_PENDING_DISPATCH" }
  | { status: "CLAIM_FAILED" | "LEASE_RENEWAL_FAILED" | "OUTCOME_PERSISTENCE_FAILED"; outboxId?: string }
  | { status: "PROCESSED"; outboxId: string; result: DispatchWorkerResult; reconciliation?: ReconciliationResult };

function decodePersistedExecutionRequest(outbox: WorkerDispatchOutbox): ExecutionRequest | null {
  const payload = outbox.payload;
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const risk = payload.risk;
  const validRisk = risk === "LOW" || risk === "MEDIUM" || risk === "HIGH" || risk === "CRITICAL";
  if (
    payload.id !== outbox.executionRequestId ||
    payload.missionId !== outbox.missionId ||
    payload.taskId !== outbox.taskId ||
    payload.capability !== outbox.capability ||
    payload.action !== outbox.action ||
    payload.requiresApproval !== true ||
    payload.approved !== true ||
    risk !== "HIGH" ||
    !validRisk ||
    typeof payload.createdAt !== "string" ||
    !Number.isFinite(Date.parse(payload.createdAt)) ||
    !("input" in payload)
  ) return null;

  return Object.freeze({
    id: payload.id,
    missionId: payload.missionId,
    taskId: payload.taskId,
    capability: payload.capability,
    action: payload.action,
    input: payload.input,
    ...(payload.targetReference === undefined ? {} : { targetReference: payload.targetReference }),
    requiresApproval: payload.requiresApproval,
    approved: payload.approved,
    risk: risk as ExecutionRisk,
    createdAt: payload.createdAt,
  }) as ExecutionRequest;
}

/**
 * Single-iteration durable worker entry point. The server supplies a
 * server-generated ownerId; the database only returns pending outbox work
 * whose live lease is already assigned to that exact worker instance.
 *
 * This function deliberately does not poll forever. A hosting scheduler may
 * invoke it repeatedly with bounded concurrency and its own shutdown policy.
 */
export async function runNextDurableDispatch(input: {
  broker: Pick<WorkerDatabaseBroker, "claimNextDispatch" | "heartbeatLease" | "recordDispatchOutcome" | "appendReconciliationEvidence"> &
    Partial<Pick<WorkerDatabaseBroker, "claimDispatch" | "claimDispatchAttempt" | "markDispatchProviderStartIntent" | "heartbeatDispatchAttempt" | "recordDispatchAttemptOutcome">>;
  tenantScope: WorkerTenantScope;
  ownerId: string;
  leaseMilliseconds: number;
  identityProvider: TrustedWorkerIdentityResolver;
  provider: IdempotentDispatchProvider;
  reconciliationProvider?: ProviderStatusReader;
  /** Exact outbox created by the preceding task claim; avoids dispatching a different queue item. */
  claimedOutbox?: WorkerDispatchOutbox;
  /** Bounded provider-call deadline; defaults to the current lease duration. */
  dispatchTimeoutMilliseconds?: number;
  /** Test/hosting override. Defaults to one third of the lease duration. */
  heartbeatIntervalMilliseconds?: number;
  now?: () => number;
}): Promise<DurableDispatchPollResult> {
  if (
    typeof input.ownerId !== "string" || !input.ownerId.trim() ||
    !Number.isSafeInteger(input.leaseMilliseconds) ||
    input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000 ||
    (input.dispatchTimeoutMilliseconds !== undefined &&
      (!Number.isSafeInteger(input.dispatchTimeoutMilliseconds) ||
       input.dispatchTimeoutMilliseconds < 1_000 ||
       input.dispatchTimeoutMilliseconds > 300_000)) ||
    (input.heartbeatIntervalMilliseconds !== undefined &&
      (!Number.isSafeInteger(input.heartbeatIntervalMilliseconds) ||
       input.heartbeatIntervalMilliseconds < 100 ||
       input.heartbeatIntervalMilliseconds > Math.floor(input.leaseMilliseconds / 2)))
  ) return { status: "CLAIM_FAILED" };

  let outbox: WorkerDispatchOutbox | null;
  try {
    if (input.claimedOutbox) {
      if (!input.broker.claimDispatch) return { status: "CLAIM_FAILED" };
      outbox = await input.broker.claimDispatch({
        tenantScope: input.tenantScope,
        outboxId: input.claimedOutbox.outboxId,
        leaseId: input.claimedOutbox.leaseId,
        ownerId: input.ownerId,
        fencingToken: input.claimedOutbox.fencingToken,
      });
    } else {
      outbox = await input.broker.claimNextDispatch({
        tenantScope: input.tenantScope,
        ownerId: input.ownerId,
      });
    }
  } catch {
    return { status: "CLAIM_FAILED" };
  }
  if (!outbox) return { status: "NO_PENDING_DISPATCH" };

  const request = decodePersistedExecutionRequest(outbox);
  if (!request || outbox.status !== "DISPATCHED") {
    try {
      await input.broker.recordDispatchOutcome({
        tenantScope: input.tenantScope,
        outboxId: outbox.outboxId,
        leaseId: outbox.leaseId,
        ownerId: input.ownerId,
        fencingToken: outbox.fencingToken,
        status: "RECONCILIATION_REQUIRED",
        outcome: { reason: "PERSISTED_EXECUTION_REQUEST_INVALID" },
      });
      return {
        status: "PROCESSED",
        outboxId: outbox.outboxId,
        result: { status: "RECONCILIATION_REQUIRED", reason: "PERSISTED_EXECUTION_REQUEST_INVALID" },
      };
    } catch {
      return { status: "OUTCOME_PERSISTENCE_FAILED", outboxId: outbox.outboxId };
    }
  }

  try {
    await input.broker.heartbeatLease({
      tenantScope: input.tenantScope,
      missionId: outbox.missionId,
      taskId: outbox.taskId,
      leaseId: outbox.leaseId,
      ownerId: input.ownerId,
      fencingToken: outbox.fencingToken,
      leaseMilliseconds: input.leaseMilliseconds,
    });
  } catch {
    try {
      await input.broker.recordDispatchOutcome({
        tenantScope: input.tenantScope,
        outboxId: outbox.outboxId,
        leaseId: outbox.leaseId,
        ownerId: input.ownerId,
        fencingToken: outbox.fencingToken,
        status: "RECONCILIATION_REQUIRED",
        outcome: { reason: "LEASE_RENEWAL_FAILED_BEFORE_PROVIDER_CALL" },
      });
      return {
        status: "PROCESSED",
        outboxId: outbox.outboxId,
        result: { status: "RECONCILIATION_REQUIRED", reason: "LEASE_RENEWAL_FAILED_BEFORE_PROVIDER_CALL" },
      };
    } catch {
      return { status: "LEASE_RENEWAL_FAILED", outboxId: outbox.outboxId };
    }
  }

  const attemptOperations = input.broker;
  if (!attemptOperations.claimDispatchAttempt ||
      !attemptOperations.markDispatchProviderStartIntent ||
      !attemptOperations.heartbeatDispatchAttempt ||
      !attemptOperations.recordDispatchAttemptOutcome) {
    return { status: "CLAIM_FAILED", outboxId: outbox.outboxId };
  }

  let attemptFence: DispatchAttemptFence;
  try {
    const attemptClaim = await attemptOperations.claimDispatchAttempt({
      tenantScope: input.tenantScope,
      outboxId: outbox.outboxId,
      ownerId: input.ownerId,
      leaseMilliseconds: input.leaseMilliseconds,
    });
    if (attemptClaim.status !== "ACQUIRED") {
      return {
        status: "PROCESSED",
        outboxId: outbox.outboxId,
        result: {
          status: "RECONCILIATION_REQUIRED",
          reason: attemptClaim.status === "BUSY"
            ? "DISPATCH_ATTEMPT_BUSY"
            : attemptClaim.status === "RECONCILIATION_ONLY"
              ? "DISPATCH_ATTEMPT_REQUIRES_RECONCILIATION"
              : "DISPATCH_ATTEMPT_CLAIM_DENIED",
        },
      };
    }
    attemptFence = attemptClaim.fence;
    if (!isValidDispatchAttemptFence(attemptFence, { outboxId: outbox.outboxId, ownerId: input.ownerId })) {
      return { status: "CLAIM_FAILED", outboxId: outbox.outboxId };
    }
  } catch {
    return { status: "CLAIM_FAILED", outboxId: outbox.outboxId };
  }

  let providerStartCommitted = false;
  const commitProviderStartIntent = async (): Promise<boolean> => {
    try {
      const intent = await attemptOperations.markDispatchProviderStartIntent!({
        tenantScope: input.tenantScope,
        fence: attemptFence,
        providerId: input.provider.providerId,
      });
      if (intent.status !== "COMMITTED" ||
          !isValidDispatchAttemptFence(intent.fence, { outboxId: outbox.outboxId, ownerId: input.ownerId }) ||
          !sameDispatchAttemptFence(attemptFence, intent.fence)) return false;
      providerStartCommitted = true;
      return true;
    } catch {
      // A lost RPC response may follow a committed transaction. Do not call
      // the provider; the durable start marker makes later claims reconcile.
      return false;
    }
  };

  const dispatch: ClaimedDispatch = {
    outboxId: outbox.outboxId,
    idempotencyKey: outbox.idempotencyKey,
    executionRequestId: outbox.executionRequestId,
    leaseId: outbox.leaseId,
    ownerId: input.ownerId,
    fencingToken: outbox.fencingToken,
    request,
  };
  const recorder: DispatchOutcomeRecorder = {
    async recordOnce(item, outcome) {
      await attemptOperations.recordDispatchAttemptOutcome!({
        tenantScope: input.tenantScope,
        fence: attemptFence,
        leaseId: item.leaseId,
        ownerId: item.ownerId,
        fencingToken: item.fencingToken,
        status: outcome.status,
        outcome: outcome.outcome,
      });
    },
  };
  // Keep the lease alive while a bounded provider request is in flight.
  // A heartbeat failure or timeout is deliberately converted to an ambiguous
  // provider result: the side effect may already have happened, so never replay.
  const heartbeatInterval = input.heartbeatIntervalMilliseconds ??
    Math.max(1_000, Math.floor(input.leaseMilliseconds / 3));
  const dispatchTimeout = input.dispatchTimeoutMilliseconds ?? input.leaseMilliseconds;
  const leaseRenewingProvider: IdempotentDispatchProvider = {
    providerId: input.provider.providerId,
    supportsIdempotencyKeys: input.provider.supportsIdempotencyKeys,
    async dispatch(providerRequest, options) {
      let heartbeatFailed = false;
      let heartbeatInFlight: Promise<void> | null = null;
      const renewLease = (): Promise<void> => {
        if (heartbeatFailed) return Promise.resolve();
        if (heartbeatInFlight) return heartbeatInFlight;
        const heartbeatTimeoutMilliseconds = Math.min(
          dispatchTimeout,
          Math.max(1_000, heartbeatInterval * 2),
        );
        let heartbeatTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
        const heartbeatOperation = (async () => {
          await input.broker.heartbeatLease({
            tenantScope: input.tenantScope,
            missionId: outbox.missionId,
            taskId: outbox.taskId,
            leaseId: outbox.leaseId,
            ownerId: input.ownerId,
            fencingToken: outbox.fencingToken,
            leaseMilliseconds: input.leaseMilliseconds,
          });
          const attemptHeartbeat = await attemptOperations.heartbeatDispatchAttempt!({
            tenantScope: input.tenantScope,
            fence: attemptFence,
            leaseMilliseconds: input.leaseMilliseconds,
          });
          if (attemptHeartbeat.status !== "RECORDED") {
            throw new Error("DISPATCH_ATTEMPT_HEARTBEAT_NOT_RECORDED");
          }
        })();
        const heartbeatTimeout = new Promise<never>((_resolve, reject) => {
          heartbeatTimeoutHandle = setTimeout(
            () => reject(new Error("DISPATCH_LEASE_HEARTBEAT_TIMEOUT")),
            heartbeatTimeoutMilliseconds,
          );
        });
        heartbeatInFlight = Promise.race([heartbeatOperation, heartbeatTimeout])
          .catch(() => {
            heartbeatFailed = true;
          })
          .finally(() => {
            if (heartbeatTimeoutHandle) clearTimeout(heartbeatTimeoutHandle);
            heartbeatInFlight = null;
          });
        return heartbeatInFlight;
      };
      const heartbeatTimer = setInterval(() => {
        void renewLease();
      }, heartbeatInterval);
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error("PROVIDER_DISPATCH_TIMEOUT")),
            dispatchTimeout,
          );
        });
        const observation = await Promise.race([
          input.provider.dispatch(providerRequest, { ...options, outboxId: outbox.outboxId }),
          timeout,
        ]);
        if (heartbeatInFlight) await heartbeatInFlight;
        if (heartbeatFailed) throw new Error("LEASE_HEARTBEAT_FAILED_DURING_PROVIDER_CALL");
        return observation;
      } finally {
        clearInterval(heartbeatTimer);
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (heartbeatInFlight) await heartbeatInFlight;
      }
    },
  };

  let result: DispatchWorkerResult;
  try {
    result = await dispatchWithTrustedWorkerIdentity(
      input.identityProvider,
      dispatch,
      leaseRenewingProvider,
      recorder,
      commitProviderStartIntent,
      input.now,
    );
  } catch {
    result = { status: "RECONCILIATION_REQUIRED", reason: "WORKER_DISPATCH_RUNTIME_FAILED" };
  }

  // Identity/capability/provider-contract rejection happens before a provider
  // call. Persist that terminal routing decision so DISPATCHED rows do not
  // remain indefinitely ambiguous merely because the worker could not start.
  if (result.status === "RECONCILIATION_REQUIRED" && providerStartCommitted) {
    try {
      await attemptOperations.recordDispatchAttemptOutcome!({
        tenantScope: input.tenantScope,
        fence: attemptFence,
        leaseId: outbox.leaseId,
        ownerId: input.ownerId,
        fencingToken: outbox.fencingToken,
        status: "RECONCILIATION_REQUIRED",
        outcome: { reason: result.reason },
      });
    } catch {
      return { status: "OUTCOME_PERSISTENCE_FAILED", outboxId: outbox.outboxId };
    }
  }

  let reconciliation: ReconciliationResult | undefined;
  if (
    input.reconciliationProvider &&
    result.status === "RECORDED" &&
    (result.outcome === "AMBIGUOUS" || result.outcome === "RECONCILIATION_REQUIRED")
  ) {
    const evidenceStore: ProviderReconciliationEvidenceStore = {
      async append(evidence) {
        await input.broker.appendReconciliationEvidence({
          tenantScope: input.tenantScope,
          outboxId: evidence.outboxId,
          evidenceId: crypto.randomUUID(),
          idempotencyKey: evidence.idempotencyKey,
          providerId: evidence.providerId,
          observedAt: evidence.observedAt,
          status: evidence.observation.status,
          observation: { ...evidence.observation },
        });
      },
    };
    const observedAtMs = (input.now ?? Date.now)();
    if (!Number.isFinite(observedAtMs) || observedAtMs < 0) {
      reconciliation = { status: "RECONCILIATION_REQUIRED", reason: "RECONCILIATION_CLOCK_UNAVAILABLE" };
    } else {
      reconciliation = await reconcileProviderDispatch(
        {
          outboxId: outbox.outboxId,
          idempotencyKey: outbox.idempotencyKey,
          providerId: input.reconciliationProvider.providerId,
          originalOutcome: result.outcome,
        },
        input.reconciliationProvider,
        evidenceStore,
        new Date(observedAtMs).toISOString(),
      );
    }
  }
  return {
    status: "PROCESSED",
    outboxId: outbox.outboxId,
    result,
    ...(reconciliation ? { reconciliation } : {}),
  };
}

/**
 * Server-side composition entry point. It resolves workload identity afresh
 * for this claimed item and never accepts identity claims from the dispatch
 * payload or a human-session request.
 */
export async function dispatchWithTrustedWorkerIdentity(
  identityProvider: TrustedWorkerIdentityResolver,
  dispatch: ClaimedDispatch,
  provider: IdempotentDispatchProvider,
  recorder: DispatchOutcomeRecorder,
  beforeProviderCall: () => Promise<boolean>,
  now: () => number = () => Date.now(),
): Promise<DispatchWorkerResult> {
  let identity: WorkerIdentityResolution;
  try {
    identity = await identityProvider.getVerifiedWorkerIdentity();
  } catch {
    return { status: "RECONCILIATION_REQUIRED", reason: "TRUSTED_WORKER_IDENTITY_UNAVAILABLE" };
  }
  return dispatchClaimedOutboxItem(dispatch, identity, provider, recorder, beforeProviderCall, now);
}

/**
 * Processes an already-claimed outbox item exactly once from this worker's
 * perspective. The durable claim and outcome recorder must be backed by the
 * authenticated PostgreSQL RPCs. This function is not a polling loop and
 * cannot make a non-idempotent provider safe.
 */
export async function dispatchClaimedOutboxItem(
  dispatch: ClaimedDispatch,
  workerIdentity: WorkerIdentityResolution,
  provider: IdempotentDispatchProvider,
  recorder: DispatchOutcomeRecorder,
  beforeProviderCall: () => Promise<boolean>,
  now: () => number = () => Date.now(),
  outcomePersistenceTimeoutMilliseconds = 30_000,
): Promise<DispatchWorkerResult> {
  if (
    !dispatch || typeof dispatch !== "object" ||
    !workerIdentity || typeof workerIdentity !== "object" ||
    workerIdentity.status !== "VERIFIED" ||
    !isVerifiedWorkerIdentity(workerIdentity.identity) ||
    typeof workerIdentity.identity.principal !== "string" ||
    typeof workerIdentity.identity.issuer !== "string" || !workerIdentity.identity.issuer.trim() ||
    typeof workerIdentity.identity.audience !== "string" || !workerIdentity.identity.audience.trim() ||
    typeof workerIdentity.identity.environment !== "string" || !workerIdentity.identity.environment.trim() ||
    typeof workerIdentity.identity.tokenId !== "string" || !workerIdentity.identity.tokenId.trim() ||
    !Number.isSafeInteger(workerIdentity.identity.issuedAt) ||
    !Number.isSafeInteger(workerIdentity.identity.expiresAt) ||
    workerIdentity.identity.expiresAt <= workerIdentity.identity.issuedAt ||
    !Array.isArray(workerIdentity.identity.capabilities) ||
    !dispatch.request || typeof dispatch.request !== "object" ||
    typeof dispatch.request.capability !== "string" ||
    !workerIdentity.identity.capabilities.includes(dispatch.request.capability as WorkerCapability)
  ) {
    return { status: "RECONCILIATION_REQUIRED", reason: "TRUSTED_WORKER_IDENTITY_OR_CAPABILITY_MISMATCH" };
  }

  let nowMs: number;
  try {
    nowMs = now();
  } catch {
    return { status: "RECONCILIATION_REQUIRED", reason: "WORKER_IDENTITY_CLOCK_UNAVAILABLE" };
  }
  if (!Number.isFinite(nowMs) || nowMs < 0 ||
      workerIdentity.identity.expiresAt <= Math.floor(nowMs / 1000)) {
    return { status: "RECONCILIATION_REQUIRED", reason: "WORKER_IDENTITY_EXPIRED" };
  }

  if (
    typeof dispatch.outboxId !== "string" || !dispatch.outboxId.trim() ||
    typeof dispatch.idempotencyKey !== "string" || !dispatch.idempotencyKey.trim() ||
    typeof dispatch.executionRequestId !== "string" || !dispatch.executionRequestId.trim() ||
    typeof dispatch.leaseId !== "string" || !dispatch.leaseId.trim() ||
    typeof dispatch.ownerId !== "string" || !dispatch.ownerId.trim() ||
    !Number.isSafeInteger(dispatch.fencingToken) ||
    dispatch.fencingToken < 1 ||
    typeof dispatch.request.id !== "string" ||
    dispatch.request.id !== dispatch.executionRequestId ||
    typeof dispatch.request.missionId !== "string" || !dispatch.request.missionId.trim() ||
    typeof dispatch.request.taskId !== "string" || !dispatch.request.taskId.trim()
  ) {
    return { status: "RECONCILIATION_REQUIRED", reason: "CLAIMED_DISPATCH_BINDING_INVALID" };
  }

  if (typeof provider.providerId !== "string" || !provider.providerId.trim() || provider.supportsIdempotencyKeys !== true) {
    return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_IDEMPOTENCY_NOT_GUARANTEED" };
  }

  try {
    if (!(await beforeProviderCall())) {
      return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_START_INTENT_NOT_COMMITTED; PROVIDER_NOT_CALLED" };
    }
  } catch {
    return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_START_INTENT_UNKNOWN; PROVIDER_NOT_CALLED" };
  }

  let outcome: PersistedDispatchOutcome;
  try {
    const observation: unknown = await provider.dispatch(dispatch.request, {
      idempotencyKey: dispatch.idempotencyKey,
      outboxId: dispatch.outboxId,
    });
    if (!observation || typeof observation !== "object" || Array.isArray(observation)) {
      outcome = {
        status: "AMBIGUOUS",
        outcome: { provider: provider.providerId, reason: "PROVIDER_OBSERVATION_MALFORMED" },
      };
    } else if (
      (observation as { kind?: unknown }).kind === "ACKNOWLEDGED" &&
      typeof (observation as { provider?: unknown }).provider === "string" &&
      !!(observation as { provider: string }).provider.trim() &&
      (observation as { provider: string }).provider === provider.providerId &&
      typeof (observation as { providerRequestId?: unknown }).providerRequestId === "string" &&
      !!(observation as { providerRequestId: string }).providerRequestId.trim()
    ) {
      const acknowledged = observation as Extract<ProviderDispatchObservation, { kind: "ACKNOWLEDGED" }>;
      outcome = {
        status: "ACKNOWLEDGED",
        outcome: {
          provider: acknowledged.provider,
          providerRequestId: acknowledged.providerRequestId,
          response: acknowledged.response,
        },
      };
    } else if (
      (observation as { kind?: unknown }).kind === "DEFINITIVE_FAILURE" &&
      typeof (observation as { provider?: unknown }).provider === "string" &&
      !!(observation as { provider: string }).provider.trim() &&
      (observation as { provider: string }).provider === provider.providerId &&
      typeof (observation as { providerRequestId?: unknown }).providerRequestId === "string" &&
      !!(observation as { providerRequestId: string }).providerRequestId.trim() &&
      typeof (observation as { code?: unknown }).code === "string" &&
      !!(observation as { code: string }).code.trim() &&
      typeof (observation as { message?: unknown }).message === "string" &&
      !!(observation as { message: string }).message.trim()
    ) {
      const failure = observation as Extract<ProviderDispatchObservation, { kind: "DEFINITIVE_FAILURE" }>;
      outcome = {
        status: "FAILED",
        outcome: { provider: failure.provider, providerRequestId: failure.providerRequestId, code: failure.code, message: failure.message },
      };
    } else {
      // An unknown or malformed response cannot prove either success or failure.
      outcome = {
        status: "AMBIGUOUS",
        outcome: { provider: provider.providerId, reason: "PROVIDER_OBSERVATION_MALFORMED" },
      };
    }
  } catch {
    // A thrown network/transport error cannot prove the provider did not act.
    outcome = {
      status: "AMBIGUOUS",
      outcome: { provider: provider.providerId, reason: "PROVIDER_CALL_OUTCOME_UNKNOWN" },
    };
  }

  if (!Number.isSafeInteger(outcomePersistenceTimeoutMilliseconds) ||
      outcomePersistenceTimeoutMilliseconds < 1 ||
      outcomePersistenceTimeoutMilliseconds > 300_000) {
    return {
      status: "OUTCOME_PERSISTENCE_FAILED",
      reason: "OUTCOME_PERSISTENCE_TIMEOUT_CONFIGURATION_INVALID; DO_NOT_REPLAY",
    };
  }
  let persistenceTimeoutHandle: ReturnType<typeof setTimeout> | undefined;
  try {
    const persistenceTimeout = new Promise<never>((_resolve, reject) => {
      persistenceTimeoutHandle = setTimeout(
        () => reject(new Error("OUTCOME_PERSISTENCE_TIMEOUT")),
        outcomePersistenceTimeoutMilliseconds,
      );
    });
    await Promise.race([recorder.recordOnce(dispatch, outcome), persistenceTimeout]);
  } catch {
    // Never call the provider again from this invocation. A late database
    // acknowledgement must be reconciled; it cannot authorize a provider replay.
    return {
      status: "OUTCOME_PERSISTENCE_FAILED",
      reason: "PROVIDER_RESULT_NOT_DURABLY_RECORDED; DO_NOT_REPLAY",
    };
  } finally {
    if (persistenceTimeoutHandle) clearTimeout(persistenceTimeoutHandle);
  }

  return { status: "RECORDED", outcome: outcome.status };
}


function readOwnDataRecord(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Object.getOwnPropertySymbols(value).length) return null;
    const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value as object);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || descriptor.get || descriptor.set) return null;
      output[key] = descriptor.value;
    }
    return output;
  } catch {
    return null;
  }
}

function copyJsonSafeValue(
  value: unknown,
  ancestors: Set<object> = new Set(),
  depth = 0,
  budget: { nodes: number } = { nodes: 0 },
): unknown | typeof INVALID_JSON_SAFE_VALUE {
  const invalid = INVALID_JSON_SAFE_VALUE;
  budget.nodes += 1;
  if (budget.nodes > 10_000 || depth > 32) return invalid;
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : invalid;
  if (!value || typeof value !== "object" || ancestors.has(value)) return invalid;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (Array.isArray(value)) {
      if (prototype !== Array.prototype || Object.getOwnPropertySymbols(value).length) return invalid;
      const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value as object);
      const lengthDescriptor = descriptors.length;
      if (!lengthDescriptor || !("value" in lengthDescriptor) ||
          !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0 ||
          lengthDescriptor.value > 10_000) return invalid;
      const length = lengthDescriptor.value as number;
      const keys = Object.keys(descriptors).filter((key) => key !== "length");
      if (keys.length !== length) return invalid;
      ancestors.add(value);
      const output: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set ||
            !descriptor.enumerable) {
          ancestors.delete(value);
          return invalid;
        }
        const copied = copyJsonSafeValue(descriptor.value, ancestors, depth + 1, budget);
        if (copied === invalid) {
          ancestors.delete(value);
          return invalid;
        }
        output.push(copied);
      }
      ancestors.delete(value);
      return output;
    }
    if (prototype !== Object.prototype && prototype !== null ||
        Object.getOwnPropertySymbols(value).length) return invalid;
    const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value as object);
    ancestors.add(value);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || descriptor.get || descriptor.set || !descriptor.enumerable) {
        ancestors.delete(value);
        return invalid;
      }
      const copied = copyJsonSafeValue(descriptor.value, ancestors, depth + 1, budget);
      if (copied === invalid) {
        ancestors.delete(value);
        return invalid;
      }
      output[key] = copied;
    }
    ancestors.delete(value);
    return output;
  } catch {
    return invalid;
  }
}

const INVALID_JSON_SAFE_VALUE = Symbol("INVALID_JSON_SAFE_VALUE");

function readOwnDataArray(value: unknown): unknown[] | null {
  if (!Array.isArray(value)) return null;
  try {
    if (Object.getPrototypeOf(value) !== Array.prototype ||
        Object.getOwnPropertySymbols(value).length) return null;
    const descriptors: Record<string, PropertyDescriptor> = Object.getOwnPropertyDescriptors(value as object);
    const lengthDescriptor = descriptors.length;
    if (!lengthDescriptor || !("value" in lengthDescriptor) ||
        !Number.isSafeInteger(lengthDescriptor.value) || lengthDescriptor.value < 0) return null;
    const length = lengthDescriptor.value as number;
    if (Object.keys(descriptors).length !== length + 1) return null;
    const output: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set) return null;
      output.push(descriptor.value);
    }
    return output;
  } catch {
    return null;
  }
}

export type DurableRecoveryPollResult =
  | { readonly status: "NO_RECOVERABLE_DISPATCH" }
  | { readonly status: "RECOVERY_CONFIGURATION_INVALID" }
  | { readonly status: "RECOVERY_BUSY"; readonly outboxId: string }
  | { readonly status: "RECOVERY_DISCOVERY_FAILED" }
  | { readonly status: "RECONCILIATION_REQUIRED"; readonly outboxId: string }
  | { readonly status: "RECOVERY_CLAIM_FAILED"; readonly outboxId: string }
  | { readonly status: "PROCESSED"; readonly outboxId: string; readonly result: DispatchWorkerResult };

/**
 * One bounded Model B recovery iteration. It discovers only tenant-scoped
 * candidate selectors, obtains a one-time DB-issued capability, commits the
 * recovered provider-start barrier, heartbeats only the recovered attempt,
 * and records the result through the separate recovery-aware outcome RPC.
 *
 * The original mission-task lease is never renewed, transferred, or used as
 * replacement-worker authority. Any unknown start-barrier result prevents the
 * provider call; provider results are never retried by this function.
 */
export async function runNextRecoveredDispatch(input: {
  readonly broker: Pick<WorkerDatabaseBroker,
    "listRecoverableDispatches" | "recoverDispatchAttempt" |
    "markRecoveredProviderStartIntent" | "heartbeatRecoveredDispatchAttempt" |
    "recordRecoveredDispatchOutcome">;
  readonly tenantScope: WorkerTenantScope;
  readonly leaseMilliseconds: number;
  readonly identityProvider: TrustedWorkerIdentityResolver;
  readonly provider: IdempotentDispatchProvider;
  readonly limit?: number;
  readonly heartbeatIntervalMilliseconds?: number;
  readonly dispatchTimeoutMilliseconds?: number;
  readonly now?: () => number;
}): Promise<DurableRecoveryPollResult> {
  const limit = input.limit ?? 20;
  const heartbeatInterval = input.heartbeatIntervalMilliseconds ??
    Math.max(1_000, Math.floor(input.leaseMilliseconds / 3));
  const dispatchTimeout = input.dispatchTimeoutMilliseconds ?? input.leaseMilliseconds;
  if (!input.broker || !input.tenantScope ||
      typeof input.identityProvider?.getVerifiedWorkerIdentity !== "function" ||
      typeof input.provider?.dispatch !== "function" ||
      typeof input.provider.providerId !== "string" || !input.provider.providerId.trim() ||
      input.provider.supportsIdempotencyKeys !== true ||
      !Number.isSafeInteger(input.leaseMilliseconds) ||
      input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > 50 ||
      !Number.isSafeInteger(heartbeatInterval) || heartbeatInterval < 100 ||
      heartbeatInterval > Math.floor(input.leaseMilliseconds / 2) ||
      !Number.isSafeInteger(dispatchTimeout) || dispatchTimeout < 1_000 || dispatchTimeout > 300_000 ||
      typeof input.broker.listRecoverableDispatches !== "function" ||
      typeof input.broker.recoverDispatchAttempt !== "function" ||
      typeof input.broker.markRecoveredProviderStartIntent !== "function" ||
      typeof input.broker.heartbeatRecoveredDispatchAttempt !== "function" ||
      typeof input.broker.recordRecoveredDispatchOutcome !== "function") {
    // Invalid worker configuration is an operational fault, never an empty queue.
    // Keep it distinct so polling/monitoring cannot report false idleness.
    return { status: "RECOVERY_CONFIGURATION_INVALID" };
  }

  let candidates: Awaited<ReturnType<NonNullable<WorkerDatabaseBroker["listRecoverableDispatches"]>>>;
  try {
    candidates = await input.broker.listRecoverableDispatches({
      tenantScope: input.tenantScope,
      limit,
    });
  } catch {
    // A failed database read is not an empty queue. Preserve the distinction
    // so operators can detect infrastructure failure instead of false idleness.
    return { status: "RECOVERY_DISCOVERY_FAILED" };
  }
  const candidateRows = readOwnDataArray(candidates);
  if (!candidateRows) return { status: "RECOVERY_DISCOVERY_FAILED" };
  const normalizedRows = candidateRows.map(readOwnDataRecord);
  if (normalizedRows.some((row) => row === null)) {
    return { status: "RECOVERY_DISCOVERY_FAILED" };
  }
  const candidateRow = normalizedRows.find((item) => item?.status === "RECOVERY_CANDIDATE");
  if (!candidateRow) {
    const reconciliation = normalizedRows.find((item) => item?.status === "RECONCILIATION_REQUIRED");
    if (reconciliation && typeof reconciliation.outboxId === "string" && reconciliation.outboxId.trim()) {
      return { status: "RECONCILIATION_REQUIRED", outboxId: reconciliation.outboxId };
    }
    const busy = normalizedRows.find((item) => item?.status === "BUSY");
    if (busy && typeof busy.outboxId === "string" && busy.outboxId.trim()) {
      // A live competing recovery attempt is not an empty queue.
      return { status: "RECOVERY_BUSY", outboxId: busy.outboxId };
    }
    return { status: "NO_RECOVERABLE_DISPATCH" };
  }
  if (candidateRow.status !== "RECOVERY_CANDIDATE") {
    return { status: "RECOVERY_DISCOVERY_FAILED" };
  }
  const requestValue = copyJsonSafeValue(candidateRow.request);
  if (requestValue === INVALID_JSON_SAFE_VALUE || !requestValue ||
      typeof requestValue !== "object" || Array.isArray(requestValue)) {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: "unknown" };
  }
  const requestRow = requestValue as Record<string, unknown>;
  const allowedRequestKeys = new Set([
    "id", "missionId", "taskId", "capability", "action", "input",
    "targetReference", "requiresApproval", "approved", "risk", "createdAt",
  ]);
  const allowedCandidateKeys = new Set([
    "status", "outboxId", "missionId", "taskId", "executionRequestId",
    "leaseId", "fencingToken", "attemptEpoch", "attemptExpiresAt",
    "idempotencyKey", "payloadDigest", "request",
  ]);
  if (Object.keys(requestRow).some((key) => !allowedRequestKeys.has(key)) ||
      Object.keys(candidateRow).some((key) => !allowedCandidateKeys.has(key))) {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: "unknown" };
  }
  const candidate = {
    status: "RECOVERY_CANDIDATE" as const,
    outboxId: candidateRow.outboxId,
    missionId: candidateRow.missionId,
    taskId: candidateRow.taskId,
    executionRequestId: candidateRow.executionRequestId,
    leaseId: candidateRow.leaseId,
    fencingToken: candidateRow.fencingToken,
    attemptEpoch: candidateRow.attemptEpoch,
    attemptExpiresAt: candidateRow.attemptExpiresAt,
    idempotencyKey: candidateRow.idempotencyKey,
    payloadDigest: candidateRow.payloadDigest,
    request: requestRow,
  } as unknown as Extract<NonNullable<Awaited<ReturnType<NonNullable<WorkerDatabaseBroker["listRecoverableDispatches"]>>>[number]>, { status: "RECOVERY_CANDIDATE" }>;
  // Treat broker-returned rows as untrusted runtime data. A malformed row
  // must stop before it can select a recovery RPC or provider side effect.
  if (!candidate || typeof candidate.outboxId !== "string" || !candidate.outboxId.trim() ||
      typeof candidate.missionId !== "string" || !candidate.missionId.trim() ||
      typeof candidate.taskId !== "string" || !candidate.taskId.trim() ||
      typeof candidate.executionRequestId !== "string" || !candidate.executionRequestId.trim() ||
      typeof candidate.leaseId !== "string" || !candidate.leaseId.trim() ||
      typeof candidate.idempotencyKey !== "string" ||
      !/^happy-dispatch:v1:[0-9a-f]{64}$/.test(candidate.idempotencyKey) ||
      typeof candidate.payloadDigest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(candidate.payloadDigest) ||
      !Number.isSafeInteger(candidate.fencingToken) || candidate.fencingToken < 1 ||
      !Number.isSafeInteger(candidate.attemptEpoch) || candidate.attemptEpoch < 1 ||
      typeof candidate.attemptExpiresAt !== "string" ||
      !Number.isFinite(Date.parse(candidate.attemptExpiresAt)) ||
      !candidate.request || typeof candidate.request !== "object" ||
      typeof candidate.request.id !== "string" || !candidate.request.id.trim() ||
      candidate.request.id !== candidate.executionRequestId ||
      candidate.request.missionId !== candidate.missionId ||
      candidate.request.taskId !== candidate.taskId ||
      typeof candidate.request.capability !== "string" || !candidate.request.capability.trim() ||
      typeof candidate.request.action !== "string" || !candidate.request.action.trim() ||
      candidate.request.requiresApproval !== true ||
      candidate.request.approved !== true ||
      candidate.request.risk !== "HIGH" ||
      candidate.payloadDigest !== createExecutionPayloadDigest(candidate.request as ExecutionRequest) ||
      typeof candidate.request.createdAt !== "string" ||
      !Number.isFinite(Date.parse(candidate.request.createdAt)) ||
      !("input" in candidate.request)) {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: "unknown" };
  }

  let recoveryNow: number;
  try {
    recoveryNow = input.now?.() ?? Date.now();
  } catch {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }
  if (!Number.isFinite(recoveryNow) || recoveryNow < 0 || Date.parse(candidate.attemptExpiresAt) > recoveryNow) {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }

  let recovered: Awaited<ReturnType<NonNullable<WorkerDatabaseBroker["recoverDispatchAttempt"]>>>;
  try {
    recovered = await input.broker.recoverDispatchAttempt({
      tenantScope: input.tenantScope,
      outboxId: candidate.outboxId,
      leaseMilliseconds: input.leaseMilliseconds,
    });
  } catch {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }
  if (!recovered || typeof recovered !== "object") {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }
  if (recovered.status !== "RECOVERED") {
    return recovered.status === "RECONCILIATION_REQUIRED"
      ? { status: "RECONCILIATION_REQUIRED", outboxId: candidate.outboxId }
      : { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }
  const { fence, capability } = recovered;
  if (
      !fence || typeof fence !== "object" ||
      typeof fence.ownerId !== "string" || !fence.ownerId.trim() ||
      !isValidDispatchAttemptFence(fence, { outboxId: candidate.outboxId, ownerId: fence.ownerId }) ||
      fence.epoch <= candidate.attemptEpoch ||
      Date.parse(fence.expiresAt) <= recoveryNow ||
      !capability || typeof capability !== "object" ||
      typeof capability.token !== "string" || !/^[0-9a-f]{64}$/.test(capability.token) ||
      typeof capability.expiresAt !== "string" ||
      !Number.isFinite(Date.parse(capability.expiresAt)) ||
      Date.parse(capability.expiresAt) <= recoveryNow) {
    return { status: "RECOVERY_CLAIM_FAILED", outboxId: candidate.outboxId };
  }

  const dispatch: ClaimedDispatch = {
    outboxId: candidate.outboxId,
    idempotencyKey: candidate.idempotencyKey,
    executionRequestId: candidate.executionRequestId,
    leaseId: candidate.leaseId,
    ownerId: fence.ownerId,
    fencingToken: candidate.fencingToken,
    request: candidate.request,
  };

  let heartbeatFailed = false;
  let heartbeatInFlight: Promise<void> | null = null;
  const renewRecoveredAttempt = (): Promise<void> => {
    if (heartbeatFailed) return Promise.resolve();
    if (heartbeatInFlight) return heartbeatInFlight;
    const heartbeatTimeoutMilliseconds = Math.min(
      dispatchTimeout,
      Math.max(1_000, heartbeatInterval * 2),
    );
    let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
    // Defer invocation into the promise chain so both synchronous adapter
    // throws and asynchronous RPC rejections follow the same fail-closed path.
    const heartbeatOperation = Promise.resolve().then(() =>
      input.broker.heartbeatRecoveredDispatchAttempt!({
        tenantScope: input.tenantScope,
        fence,
        capability,
        leaseMilliseconds: input.leaseMilliseconds,
      }),
    );
    const heartbeatTimeout = new Promise<never>((_resolve, reject) => {
      timeoutHandle = setTimeout(
        () => reject(new Error("RECOVERED_ATTEMPT_HEARTBEAT_TIMEOUT")),
        heartbeatTimeoutMilliseconds,
      );
    });
    heartbeatInFlight = Promise.race([heartbeatOperation, heartbeatTimeout])
      .then((result) => {
        if (result.status !== "RECORDED") heartbeatFailed = true;
      })
      .catch(() => {
        heartbeatFailed = true;
      })
      .finally(() => {
        if (timeoutHandle) clearTimeout(timeoutHandle);
        heartbeatInFlight = null;
      });
    return heartbeatInFlight;
  };

  const heartbeatProvider: IdempotentDispatchProvider = {
    providerId: input.provider.providerId,
    supportsIdempotencyKeys: true,
    async dispatch(request, options) {
      const timer = setInterval(() => { void renewRecoveredAttempt(); }, heartbeatInterval);
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      try {
        const timeout = new Promise<never>((_resolve, reject) => {
          timeoutHandle = setTimeout(
            () => reject(new Error("RECOVERED_PROVIDER_DISPATCH_TIMEOUT")),
            dispatchTimeout,
          );
        });
        const observation = await Promise.race([
          input.provider.dispatch(request, options),
          timeout,
        ]);
        if (heartbeatInFlight) await heartbeatInFlight;
        if (heartbeatFailed) throw new Error("RECOVERED_ATTEMPT_HEARTBEAT_FAILED");
        return observation;
      } finally {
        clearInterval(timer);
        if (timeoutHandle) clearTimeout(timeoutHandle);
        if (heartbeatInFlight) await heartbeatInFlight;
      }
    },
  };

  const beforeProviderCall = async (): Promise<boolean> => {
    try {
      const intent = await input.broker.markRecoveredProviderStartIntent!({
        tenantScope: input.tenantScope,
        fence,
        capability,
        providerId: input.provider.providerId,
      });
      return intent.status === "COMMITTED" && sameDispatchAttemptFence(fence, intent.fence);
    } catch {
      // A lost start-intent response may follow a commit. Never call provider.
      return false;
    }
  };

  const recorder: DispatchOutcomeRecorder = {
    async recordOnce(_dispatch, outcome) {
      await input.broker.recordRecoveredDispatchOutcome!({
        tenantScope: input.tenantScope,
        fence,
        capability,
        status: outcome.status,
        outcome: outcome.outcome,
      });
    },
  };

  const result = await dispatchWithTrustedWorkerIdentity(
    input.identityProvider,
    dispatch,
    heartbeatProvider,
    recorder,
    beforeProviderCall,
    input.now,
  );
  return { status: "PROCESSED", outboxId: candidate.outboxId, result };
}
