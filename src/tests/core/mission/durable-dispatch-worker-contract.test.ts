import type { ExecutionRequest } from "../../../core/execution/types";
import type {
  WorkerDatabaseBroker,
  WorkerDispatchOutbox,
  WorkerTenantScope,
} from "../../../core/mission/worker-database-broker";
import {
  claimAndEnqueueApprovedTask,
  dispatchClaimedOutboxItem,
  dispatchWithTrustedWorkerIdentity,
  hasValidExecutionPayloadDigest,
  runNextDurableDispatch,
  type ClaimedDispatch,
  type DispatchOutcomeRecorder,
  type IdempotentDispatchProvider,
  type PersistedDispatchOutcome,
} from "../../../core/mission/durable-dispatch-worker-contract";
import { createExecutionPayloadDigest } from "../../../core/mission/durable-scheduler-contract";
import { runDispatchAttemptBehindStartBarrier } from "../../../core/mission/dispatch-attempt-runtime-gate";
import {
  TrustedWorkerIdentityProvider,
  type VerifiedWorkerCredentialClaims,
  type WorkerIdentityResolution,
} from "../../../core/mission/trusted-worker-identity";

const request: ExecutionRequest = {
  id: "request-1", missionId: "mission-1", taskId: "task-1",
  capability: "API", action: "POST", input: { value: 1 },
  requiresApproval: false, approved: false, risk: "LOW",
  createdAt: "2026-11-21T10:00:00.000Z",
};
const dispatch: ClaimedDispatch = {
  outboxId: "outbox-1", idempotencyKey: "tenant-key-1",
  executionRequestId: request.id, leaseId: "lease-1",
  // The lease owner is a server-generated worker-instance ID, not the OIDC subject.
  ownerId: "worker-instance-42", fencingToken: 4, request,
};
const workerNow = Math.floor(Date.now() / 1000);
const identityPolicy = {
  issuer: "https://identity.example.test",
  audience: "happy-execution",
  environment: "staging",
  allowedSubjects: ["owner:team:project:happy-worker:environment:staging", "owner:team:project:other-worker:environment:staging"],
  allowedCapabilities: ["API", "VERIFY"] as const,
  maxCredentialLifetimeSeconds: 300,
  clockSkewSeconds: 15,
};

async function resolveWorkerIdentity(
  patch: Partial<VerifiedWorkerCredentialClaims> = {},
): Promise<WorkerIdentityResolution> {
  const claims: VerifiedWorkerCredentialClaims = {
    issuer: identityPolicy.issuer,
    subject: "owner:team:project:happy-worker:environment:staging",
    audience: identityPolicy.audience,
    issuedAt: workerNow - 30,
    notBefore: workerNow - 30,
    expiresAt: workerNow + 240,
    tokenId: "token-unique-1",
    environment: identityPolicy.environment,
    capabilities: ["API"],
    ...patch,
  };
  return new TrustedWorkerIdentityProvider(
    { async getCredential() { return "opaque-platform-credential"; } },
    { async verifyCredential() { return claims; } },
    {
      ...identityPolicy,
      allowedCapabilities: [...identityPolicy.allowedCapabilities],
    },
    () => workerNow * 1000,
  ).getVerifiedWorkerIdentity();
}

function attemptBrokerMethods(outbox: WorkerDispatchOutbox) {
  return {
    async claimDispatchAttempt(input: { outboxId: string; ownerId: string }) {
      return {
        status: "ACQUIRED" as const,
        fence: {
          outboxId: input.outboxId,
          attemptId: `attempt-${input.outboxId}`,
          epoch: 1,
          claimToken: "attempt-claim-token",
          ownerId: input.ownerId,
          expiresAt: new Date(Date.now() + 300_000).toISOString(),
        },
      };
    },
    async markDispatchProviderStartIntent(input: { fence: import("../../../core/mission/dispatch-attempt-runtime-gate").DispatchAttemptFence }) {
      return { status: "COMMITTED" as const, fence: input.fence };
    },
    async heartbeatDispatchAttempt() {
      return { status: "RECORDED" as const };
    },
    async recordDispatchAttemptOutcome(input: {
      status: WorkerDispatchOutbox["status"];
      outcome: Readonly<Record<string, unknown>>;
    }) {
      return { ...outbox, status: input.status, outcome: { ...input.outcome } };
    },
  };
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

function recorderFor(
  record: (item: ClaimedDispatch, outcome: PersistedDispatchOutcome) => Promise<void>,
): DispatchOutcomeRecorder {
  return { recordOnce: record };
}

const testStartBarrier = async (): Promise<boolean> => true;

async function run(): Promise<void> {
  const approvedDigestRequest: ExecutionRequest = {
    id: "digest-request-1", missionId: "digest-mission-1", taskId: "digest-task-1",
    capability: "API", action: "POST", input: { amount: 25 },
    requiresApproval: true, approved: true, risk: "HIGH",
    createdAt: "2026-11-21T10:00:00.000Z",
  };
  const approvedDigest = createExecutionPayloadDigest(approvedDigestRequest);
  assert(hasValidExecutionPayloadDigest(approvedDigestRequest, approvedDigest),
    "recovered dispatch must accept the exact immutable approved payload digest");
  assert(!hasValidExecutionPayloadDigest({ ...approvedDigestRequest, input: { amount: 2500 } }, approvedDigest),
    "recovered dispatch must reject a tampered payload even when the stored digest is unchanged");
  assert(!hasValidExecutionPayloadDigest(approvedDigestRequest, "sha256:invalid"),
    "recovered dispatch must reject malformed digest values");

  const workerIdentity = await resolveWorkerIdentity();
  assert(workerIdentity.status === "VERIFIED", "test workload identity was not verified");

  const capabilityDenied = await claimAndEnqueueApprovedTask({
    broker: {
      async claimTask() { throw new Error("WORKER_EXECUTION_CAPABILITY_DENIED"); },
    } as unknown as Pick<WorkerDatabaseBroker, "claimTask" | "heartbeatLease" | "enqueueDispatch">,
    tenantScope: {
      workerPrincipalId: "worker-principal-1",
      organizationId: "org-1",
      workspaceId: "workspace-1",
      userId: "user-1",
    },
    missionId: "mission-non-ai",
    taskId: "task-non-ai",
    ownerId: "worker-instance-42",
    leaseMilliseconds: 60_000,
  });
  assert(capabilityDenied.status === "CAPABILITY_DENIED",
    "AI-only worker must surface a distinct capability-denied result so scheduler can try another candidate");

  let providerCalls = 0;
  const getProviderCallCount = () => providerCalls;
  let persisted: PersistedDispatchOutcome | undefined;
  const provider: IdempotentDispatchProvider = {
    providerId: "provider-a",
    supportsIdempotencyKeys: true,
    async dispatch(_request, options) {
      providerCalls += 1;
      assert(options.idempotencyKey === dispatch.idempotencyKey, "stable idempotency key was not forwarded");
      return { kind: "ACKNOWLEDGED", provider: "provider-a", providerRequestId: "remote-1", response: { ok: true } };
    },
  };
  const success = await dispatchClaimedOutboxItem(
    dispatch, workerIdentity, provider,
    recorderFor(async (_item, outcome) => { persisted = outcome; }), testStartBarrier,
  );
  assert(success.status === "RECORDED" && success.outcome === "ACKNOWLEDGED", "acknowledged provider result was not recorded");
  assert(providerCalls === 1 && persisted?.status === "ACKNOWLEDGED", "provider call/result persistence mismatch");

  // The credential may expire while the fenced provider-start RPC is in flight.
  // Re-check the token deadline after that RPC and before any external side effect.
  let expiryRaceProviderCalls = 0;
  let expiryRaceClockReads = 0;
  const expiryRace = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: "expiry-race-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        expiryRaceProviderCalls += 1;
        return { kind: "ACKNOWLEDGED", provider: "expiry-race-provider", providerRequestId: "must-not-run", response: {} };
      },
    },
    recorderFor(async () => {}),
    testStartBarrier,
    () => {
      expiryRaceClockReads += 1;
      return expiryRaceClockReads === 1
        ? (workerIdentity.identity.expiresAt - 1) * 1_000
        : workerIdentity.identity.expiresAt * 1_000;
    },
  );
  assert(expiryRace.status === "RECONCILIATION_REQUIRED" &&
    expiryRace.reason === "WORKER_IDENTITY_EXPIRED_BEFORE_PROVIDER_CALL" &&
    expiryRaceClockReads === 2 &&
    expiryRaceProviderCalls === 0,
  "worker credential expiry during start-intent commit must block the provider side effect");

  let persistenceTimeoutProviderCalls = 0;
  const persistenceTimeoutDispatch = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: "persistence-timeout-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        persistenceTimeoutProviderCalls += 1;
        return {
          kind: "ACKNOWLEDGED" as const,
          provider: "persistence-timeout-provider",
          providerRequestId: "remote-persistence-timeout-1",
          response: {},
        };
      },
    },
    recorderFor(async () => await new Promise<void>(() => {})),
    testStartBarrier,
    () => Date.now(),
    25,
  );
  assert(persistenceTimeoutDispatch.status === "OUTCOME_PERSISTENCE_FAILED" &&
    persistenceTimeoutProviderCalls === 1,
  "a hung outcome persistence RPC must time out without replaying the provider side effect");

  let identityReads = 0;
  const freshIdentityDispatch = await dispatchWithTrustedWorkerIdentity(
    { async getVerifiedWorkerIdentity() { identityReads += 1; return workerIdentity; } },
    dispatch,
    provider,
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(freshIdentityDispatch.status === "RECORDED" && identityReads === 1,
    "dispatch must resolve a fresh workload identity for each item");

  const unavailableIdentityDispatch = await dispatchWithTrustedWorkerIdentity(
    { async getVerifiedWorkerIdentity() { return { status: "NOT_CONNECTED" }; } },
    dispatch,
    provider,
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(unavailableIdentityDispatch.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "missing worker identity must not call the provider");

  const failedIdentityDispatch = await dispatchWithTrustedWorkerIdentity(
    { async getVerifiedWorkerIdentity() { throw new Error("credential source unavailable"); } },
    dispatch,
    provider,
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(failedIdentityDispatch.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "worker identity provider failure must not call the provider");

  let unsafeCalls = 0;
  const unsafeProvider = {
    providerId: "provider-without-dedupe",
    supportsIdempotencyKeys: false,
    async dispatch() { unsafeCalls += 1; return { kind: "ACKNOWLEDGED" as const, provider: "x", providerRequestId: "x", response: null }; },
  };
  const unsafe = await dispatchClaimedOutboxItem(
    dispatch, workerIdentity, unsafeProvider as unknown as IdempotentDispatchProvider,
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(unsafe.status === "RECONCILIATION_REQUIRED" && unsafeCalls === 0, "non-idempotent provider was invoked");

  let ambiguous: PersistedDispatchOutcome | undefined;
  const throwingProvider: IdempotentDispatchProvider = {
    providerId: "provider-b",
    supportsIdempotencyKeys: true,
    async dispatch() { throw new Error("socket closed after request write"); },
  };
  const unknown = await dispatchClaimedOutboxItem(
    dispatch, workerIdentity, throwingProvider,
    recorderFor(async (_item, outcome) => { ambiguous = outcome; }), testStartBarrier,
  );
  assert(unknown.status === "RECORDED" && ambiguous?.status === "AMBIGUOUS", "transport failure was incorrectly treated as definitive failure");

  let malformedObservationOutcome: PersistedDispatchOutcome | undefined;
  const malformedObservation = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: "provider-malformed",
      supportsIdempotencyKeys: true,
      async dispatch() {
        return { kind: "UNRECOGNIZED_PROVIDER_STATUS", provider: "provider-malformed" };
      },
    } as unknown as IdempotentDispatchProvider,
    recorderFor(async (_item, outcome) => { malformedObservationOutcome = outcome; }), testStartBarrier,
  );
  assert(
    malformedObservation.status === "RECORDED" &&
    malformedObservation.outcome === "AMBIGUOUS" &&
    malformedObservationOutcome?.status === "AMBIGUOUS",
    "malformed provider observations must not be persisted as definitive failure or success",
  );

  let spoofedProviderObservation: PersistedDispatchOutcome | undefined;
  const spoofedProvider = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: "configured-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        return { kind: "ACKNOWLEDGED", provider: "attacker-controlled-provider", providerRequestId: "remote-spoofed", response: { ok: true } };
      },
    },
    recorderFor(async (_item, outcome) => { spoofedProviderObservation = outcome; }), testStartBarrier,
  );
  assert(
    spoofedProvider.status === "RECORDED" &&
    spoofedProvider.outcome === "AMBIGUOUS" &&
    spoofedProviderObservation?.status === "AMBIGUOUS",
    "provider identity mismatch must never be accepted as acknowledgement",
  );

  let spoofedFailureObservation: PersistedDispatchOutcome | undefined;
  const spoofedFailure = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: "configured-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        return { kind: "DEFINITIVE_FAILURE", provider: "attacker-controlled-provider", providerRequestId: "attacker-request", code: "REJECTED", message: "failed" };
      },
    },
    recorderFor(async (_item, outcome) => { spoofedFailureObservation = outcome; }), testStartBarrier,
  );
  assert(
    spoofedFailure.status === "RECORDED" &&
    spoofedFailure.outcome === "AMBIGUOUS" &&
    spoofedFailureObservation?.status === "AMBIGUOUS",
    "provider identity mismatch must never be accepted as definitive failure",
  );

  const invalidProviderIdentity = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    {
      providerId: null,
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("must not be called"); },
    } as unknown as IdempotentDispatchProvider,
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(
    invalidProviderIdentity.status === "RECONCILIATION_REQUIRED",
    "malformed provider configuration must fail closed without throwing",
  );

  let retryCalls = 0;
  const persistenceFailure = await dispatchClaimedOutboxItem(
    dispatch,
    workerIdentity,
    { ...provider, async dispatch() { retryCalls += 1; return { kind: "ACKNOWLEDGED" as const, provider: "provider-a", providerRequestId: "remote-2", response: {} }; } },
    recorderFor(async () => { throw new Error("database unavailable"); }), testStartBarrier,
  );
  assert(persistenceFailure.status === "OUTCOME_PERSISTENCE_FAILED" && retryCalls === 1, "persistence failure must not trigger provider replay");

  let invalidCalls = 0;
  const invalid = await dispatchClaimedOutboxItem(
    { ...dispatch, executionRequestId: "different-request" },
    workerIdentity,
    { ...provider, async dispatch() { invalidCalls += 1; return { kind: "ACKNOWLEDGED" as const, provider: "provider-a", providerRequestId: "x", response: {} }; } },
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(invalid.status === "RECONCILIATION_REQUIRED" && invalidCalls === 0, "mismatched request binding reached provider");

  // A workload identity and a worker-instance lease owner are distinct identities.
  // The guarded broker and database principal registry authorize the workload;
  // the owner ID only fences a specific worker instance's lease.
  const differentInstanceOwner = await dispatchClaimedOutboxItem(
    { ...dispatch, ownerId: "worker-instance-99" },
    workerIdentity,
    {
      providerId: "provider-instance-test",
      supportsIdempotencyKeys: true,
      async dispatch() {
        return { kind: "ACKNOWLEDGED" as const, provider: "provider-instance-test", providerRequestId: "instance-test", response: {} };
      },
    },
    recorderFor(async () => {}), testStartBarrier,
  );
  assert(differentInstanceOwner.status === "RECORDED",
    "a valid workload identity must not be conflated with the per-instance lease owner");

  const missingCapability = await resolveWorkerIdentity({ capabilities: ["VERIFY"] });
  const deniedCapability = await dispatchClaimedOutboxItem(
    dispatch, missingCapability, provider, recorderFor(async () => {}), testStartBarrier,
  );
  assert(deniedCapability.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "worker without the request capability reached provider");

  const disconnected = await dispatchClaimedOutboxItem(
    dispatch, { status: "NOT_CONNECTED" }, provider, recorderFor(async () => {}), testStartBarrier,
  );
  assert(disconnected.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "unconnected worker identity reached provider");

  const expiringIdentity = await resolveWorkerIdentity({ expiresAt: workerNow + 1 });
  const expired = await dispatchClaimedOutboxItem(
    dispatch, expiringIdentity, provider, recorderFor(async () => {}), testStartBarrier, () => (workerNow + 1) * 1000,
  );
  assert(expired.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "expired worker identity reached provider");

  const unavailableClock = await dispatchClaimedOutboxItem(
    dispatch, workerIdentity, provider, recorderFor(async () => {}), testStartBarrier, () => Number.NaN,
  );
  assert(unavailableClock.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "invalid worker clock reached provider");

  const forged = {
    status: "VERIFIED" as const,
    identity: { ...workerIdentity.identity, principal: "owner:team:project:happy-worker:environment:staging" },
  } as unknown as WorkerIdentityResolution;
  const forgedResult = await dispatchClaimedOutboxItem(
    dispatch, forged, provider, recorderFor(async () => {}), testStartBarrier,
  );
  assert(forgedResult.status === "RECONCILIATION_REQUIRED" && getProviderCallCount() === 2,
    "structurally forged identity object reached provider");

  const tenantScope: WorkerTenantScope = {
    workerPrincipalId: "worker-principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };
  const queuedOutbox: WorkerDispatchOutbox = {
    outboxId: "outbox-durable-1",
    organizationId: tenantScope.organizationId,
    workspaceId: tenantScope.workspaceId,
    userId: tenantScope.userId,
    missionId: "mission-durable-1",
    taskId: "task-durable-1",
    leaseId: "lease-durable-1",
    fencingToken: 9,
    attempt: 1,
    executionRequestId: "request-durable-1",
    idempotencyKey: "durable-idempotency-1",
    capability: "API",
    action: "POST",
    payloadDigest: createExecutionPayloadDigest({
      id: "request-durable-1",
      missionId: "mission-durable-1",
      taskId: "task-durable-1",
      capability: "API",
      action: "POST",
      input: { value: "approved" },
      requiresApproval: true,
      approved: true,
      risk: "HIGH",
      createdAt: "2026-11-21T10:00:00.000Z",
    }),
    payload: {
      id: "request-durable-1",
      missionId: "mission-durable-1",
      taskId: "task-durable-1",
      capability: "API",
      action: "POST",
      input: { value: "approved" },
      requiresApproval: true,
      approved: true,
      risk: "HIGH",
      createdAt: "2026-11-21T10:00:00.000Z",
    },
    outcome: {},
    status: "DISPATCHED",
    createdAt: "2026-11-21T10:00:00.000Z",
    updatedAt: "2026-11-21T10:00:01.000Z",
  };
  const approvedExecutionRequest: ExecutionRequest = {
    id: "request-approved-task-1",
    missionId: "mission-durable-1",
    taskId: "task-durable-1",
    capability: "API",
    action: "POST",
    input: { value: "approved-task" },
    requiresApproval: true,
    approved: true,
    risk: "HIGH",
    createdAt: "2026-11-21T10:00:00.000Z",
  };
  let taskClaimCalls = 0;
  let taskLeaseHeartbeatCalls = 0;
  let taskEnqueueCalls = 0;
  const taskEnqueue = await claimAndEnqueueApprovedTask({
    tenantScope,
    missionId: approvedExecutionRequest.missionId,
    taskId: approvedExecutionRequest.taskId,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    broker: {
      async claimTask() {
        taskClaimCalls += 1;
        return {
          leaseId: "task-lease-1",
          attempt: 1,
          fencingToken: 3,
          expiresAt: "2026-11-21T10:05:00.000Z",
          taskVersion: 12,
          executionRequest: approvedExecutionRequest,
        };
      },
      async heartbeatLease() {
        taskLeaseHeartbeatCalls += 1;
        return "2026-11-21T10:05:30.000Z";
      },
      async enqueueDispatch(input) {
        taskEnqueueCalls += 1;
        return {
          ...queuedOutbox,
          outboxId: "outbox-approved-task-1",
          missionId: input.missionId,
          taskId: input.taskId,
          leaseId: input.leaseId,
          fencingToken: input.fencingToken,
          executionRequestId: input.executionRequestId,
          idempotencyKey: input.idempotencyKey,
          capability: input.capability,
          action: input.action,
          payloadDigest: input.payloadDigest,
          payload: { ...input.payload },
          status: "PENDING" as const,
        };
      },
    },
  });
  assert(taskEnqueue.status === "ENQUEUED" &&
    taskEnqueue.executionRequestId === approvedExecutionRequest.id &&
    taskClaimCalls === 1 && taskLeaseHeartbeatCalls === 1 && taskEnqueueCalls === 1,
  "approved task claim must bind its verified request, renew the lease and enqueue exactly once");

  let unapprovedEnqueueCalls = 0;
  const unapprovedTask = await claimAndEnqueueApprovedTask({
    tenantScope,
    missionId: approvedExecutionRequest.missionId,
    taskId: approvedExecutionRequest.taskId,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    broker: {
      async claimTask() {
        return {
          leaseId: "task-lease-unapproved",
          attempt: 1,
          fencingToken: 1,
          expiresAt: "2026-11-21T10:05:00.000Z",
          taskVersion: 13,
          executionRequest: { ...approvedExecutionRequest, approved: false },
        };
      },
      async heartbeatLease() { return "2026-11-21T10:05:30.000Z"; },
      async enqueueDispatch() {
        unapprovedEnqueueCalls += 1;
        return queuedOutbox;
      },
    },
  });
  assert(unapprovedTask.status === "APPROVED_REQUEST_INVALID" && unapprovedEnqueueCalls === 0,
    "an unapproved execution envelope must never reach dispatch enqueue");

  const cyclicInput: Record<string, unknown> = {};
  cyclicInput.self = cyclicInput;
  let malformedHeartbeatCalls = 0;
  let malformedEnqueueCalls = 0;
  const malformedPayloadTask = await claimAndEnqueueApprovedTask({
    tenantScope,
    missionId: approvedExecutionRequest.missionId,
    taskId: approvedExecutionRequest.taskId,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    broker: {
      async claimTask() {
        return {
          leaseId: "task-lease-malformed-payload",
          attempt: 1,
          fencingToken: 2,
          expiresAt: "2026-11-21T10:05:00.000Z",
          taskVersion: 14,
          executionRequest: { ...approvedExecutionRequest, input: cyclicInput as ExecutionRequest["input"] },
        };
      },
      async heartbeatLease() { malformedHeartbeatCalls += 1; return "2026-11-21T10:05:30.000Z"; },
      async enqueueDispatch() { malformedEnqueueCalls += 1; return queuedOutbox; },
    },
  });
  assert(malformedPayloadTask.status === "APPROVED_REQUEST_INVALID" &&
    malformedHeartbeatCalls === 0 && malformedEnqueueCalls === 0,
  "non-JSON approved payloads must be rejected before lease renewal or outbox enqueue");

  let heartbeatCalls = 0;
  let outcomeCalls = 0;
  const durableBroker = {
    ...attemptBrokerMethods(queuedOutbox),
    async recordDispatchAttemptOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>>[0]) {
      outcomeCalls += 1;
      return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
    },
    async claimNextDispatch(input: { tenantScope: WorkerTenantScope; ownerId: string }) {
      assert(input.ownerId === "worker-instance-42", "queue claim must use the server-owned worker instance ID");
      return queuedOutbox;
    },
    async heartbeatLease() {
      heartbeatCalls += 1;
      return "2026-11-21T10:05:00.000Z";
    },
    async recordDispatchOutcome(
      input: Parameters<WorkerDatabaseBroker["recordDispatchOutcome"]>[0],
    ): Promise<WorkerDispatchOutbox> {
      outcomeCalls += 1;
      return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
    },
    async appendReconciliationEvidence() {
      throw new Error("acknowledged dispatch must not be reconciled");
    },
  };
  let durableProviderCalls = 0;
  const durableResult = await runNextDurableDispatch({
    broker: durableBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch(_request, options) {
        durableProviderCalls += 1;
        assert(options.idempotencyKey === queuedOutbox.idempotencyKey,
          "durable worker must preserve the persisted idempotency key");
        return {
          kind: "ACKNOWLEDGED",
          provider: "durable-provider",
          providerRequestId: "durable-remote-1",
          response: { accepted: true },
        };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(
    durableResult.status === "PROCESSED" &&
    durableResult.result.status === "RECORDED" &&
    durableResult.result.outcome === "ACKNOWLEDGED",
    "durable worker must claim, renew, execute and persist an acknowledged result",
  );
  assert(heartbeatCalls === 1 && outcomeCalls === 1 && durableProviderCalls === 1,
    "durable worker lifecycle must heartbeat and persist exactly once");

  let tamperedPayloadProviderCalls = 0;
  const tamperedPayloadOutbox: WorkerDispatchOutbox = {
    ...queuedOutbox,
    payload: { ...queuedOutbox.payload, input: { value: "tampered-after-approval" } },
  };
  const tamperedPayloadRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(tamperedPayloadOutbox),
      async claimNextDispatch() { return tamperedPayloadOutbox; },
      async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
      async recordDispatchOutcome(input) {
        return { ...tamperedPayloadOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "tamper-detection-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        tamperedPayloadProviderCalls += 1;
        return { kind: "ACKNOWLEDGED", provider: "tamper-detection-provider", providerRequestId: "must-not-run", response: {} };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(
    tamperedPayloadRun.status === "PROCESSED" &&
    tamperedPayloadRun.result.status === "RECONCILIATION_REQUIRED" &&
    tamperedPayloadProviderCalls === 0,
    "a modified persisted payload must fail its digest check before any provider side effect",
  );

  let blockedProviderCalls = 0;
  const blockedStartRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
      async recordDispatchOutcome() { throw new Error("attempt outcome RPC must own the terminal write"); },
      async appendReconciliationEvidence() { return "unused"; },
      async markDispatchProviderStartIntent() { return { status: "STALE" as const }; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "blocked-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        blockedProviderCalls += 1;
        return { kind: "ACKNOWLEDGED", provider: "blocked-provider", providerRequestId: "must-not-run", response: {} };
      },
    },
  });
  assert(blockedStartRun.status === "PROCESSED" &&
    blockedStartRun.result.status === "RECONCILIATION_REQUIRED" &&
    blockedProviderCalls === 0,
  "provider must be unreachable when the exact dispatch attempt start intent is not committed");

  let unknownIntentProviderCalls = 0;
  const unknownIntentRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
      async recordDispatchOutcome() { throw new Error("must not use unfenced outcome persistence"); },
      async appendReconciliationEvidence() { return "unused"; },
      async markDispatchProviderStartIntent() { throw new Error("response lost after unknown commit state"); },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "unknown-intent-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        unknownIntentProviderCalls += 1;
        return { kind: "ACKNOWLEDGED", provider: "unknown-intent-provider", providerRequestId: "must-not-run", response: {} };
      },
    },
  });
  assert(unknownIntentRun.status === "PROCESSED" &&
    unknownIntentRun.result.status === "RECONCILIATION_REQUIRED" &&
    unknownIntentProviderCalls === 0,
  "a lost/unknown start-intent response must never authorize provider execution");

  // A slow provider call must keep renewing its lease while it is in flight.
  let slowHeartbeatCalls = 0;
  let slowOutcome: PersistedDispatchOutcome | undefined;
  const slowRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async recordDispatchAttemptOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>>[0]) {
        slowOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() {
        slowHeartbeatCalls += 1;
        return "2026-11-21T10:05:00.000Z";
      },
      async recordDispatchOutcome(input) {
        slowOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 5_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "slow-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { kind: "ACKNOWLEDGED", provider: "slow-provider", providerRequestId: "slow-remote-1", response: {} };
      },
    },
  });
  assert(slowRun.status === "PROCESSED" && slowRun.result.status === "RECORDED" &&
    slowRun.result.outcome === "ACKNOWLEDGED" && slowHeartbeatCalls >= 2,
  "long-running provider call did not renew its lease while in flight");
  assert(slowOutcome?.status === "ACKNOWLEDGED",
    "long-running provider acknowledgement was not persisted");

  // A heartbeat failure during a provider call makes its result ambiguous;
  // the provider may have completed, so the worker must not report success.
  let failingHeartbeatCalls = 0;
  let heartbeatFailureOutcome: PersistedDispatchOutcome | undefined;
  const heartbeatFailureRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async recordDispatchAttemptOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>>[0]) {
        heartbeatFailureOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() {
        failingHeartbeatCalls += 1;
        if (failingHeartbeatCalls > 1) throw new Error("lease heartbeat unavailable");
        return "2026-11-21T10:05:00.000Z";
      },
      async recordDispatchOutcome(input) {
        heartbeatFailureOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 5_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "heartbeat-failure-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { kind: "ACKNOWLEDGED", provider: "heartbeat-failure-provider", providerRequestId: "late-remote-1", response: {} };
      },
    },
  });
  assert(heartbeatFailureRun.status === "PROCESSED" &&
    heartbeatFailureRun.result.status === "RECORDED" &&
    heartbeatFailureRun.result.outcome === "AMBIGUOUS" &&
    heartbeatFailureOutcome?.status === "AMBIGUOUS",
  "lease heartbeat failure was not converted to an ambiguous, non-replayable outcome");

  // A hung heartbeat RPC must be bounded just like an explicit heartbeat failure.
  // Once its deadline expires, the in-flight provider result is ambiguous and
  // subsequent timer ticks must not issue more heartbeat RPCs.
  let hangingHeartbeatCalls = 0;
  let hangingHeartbeatOutcome: PersistedDispatchOutcome | undefined;
  const hangingHeartbeatRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async recordDispatchAttemptOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>>[0]) {
        hangingHeartbeatOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() {
        hangingHeartbeatCalls += 1;
        if (hangingHeartbeatCalls > 1) return await new Promise<never>(() => {});
        return "2026-11-21T10:05:00.000Z";
      },
      async recordDispatchOutcome(input) {
        hangingHeartbeatOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 5_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "hanging-heartbeat-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        await new Promise((resolve) => setTimeout(resolve, 260));
        return { kind: "ACKNOWLEDGED", provider: "hanging-heartbeat-provider", providerRequestId: "late-remote-2", response: {} };
      },
    },
  });
  assert(hangingHeartbeatRun.status === "PROCESSED" &&
    hangingHeartbeatRun.result.status === "RECORDED" &&
    hangingHeartbeatRun.result.outcome === "AMBIGUOUS" &&
    hangingHeartbeatCalls === 2 &&
    hangingHeartbeatOutcome?.status === "AMBIGUOUS",
  "a hung lease heartbeat RPC must be bounded, persisted as ambiguous, and never retried");

  let hangingAttemptHeartbeatCalls = 0;
  let hangingAttemptHeartbeatOutcome: PersistedDispatchOutcome | undefined;
  const hangingAttemptHeartbeatRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(queuedOutbox),
      async claimNextDispatch() { return queuedOutbox; },
      async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
      async heartbeatDispatchAttempt() {
        hangingAttemptHeartbeatCalls += 1;
        return await new Promise<never>(() => {});
      },
      async recordDispatchAttemptOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>>[0]) {
        hangingAttemptHeartbeatOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async recordDispatchOutcome(input) {
        hangingAttemptHeartbeatOutcome = { status: input.status, outcome: { ...input.outcome } };
        return { ...queuedOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 5_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "hanging-attempt-heartbeat-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        await new Promise((resolve) => setTimeout(resolve, 1_250));
        return { kind: "ACKNOWLEDGED", provider: "hanging-attempt-heartbeat-provider", providerRequestId: "late-attempt-heartbeat-1", response: {} };
      },
    },
  });
  assert(hangingAttemptHeartbeatRun.status === "PROCESSED" &&
    hangingAttemptHeartbeatRun.result.status === "RECORDED" &&
    hangingAttemptHeartbeatRun.result.outcome === "AMBIGUOUS" &&
    hangingAttemptHeartbeatCalls === 1 &&
    hangingAttemptHeartbeatOutcome?.status === "AMBIGUOUS",
  "a hung dispatch-attempt heartbeat RPC must be bounded, persisted as ambiguous, and never retried");

  const exactOutbox = { ...queuedOutbox, outboxId: "outbox-exact-claim-1", status: "PENDING" as const };
  let exactClaimDispatchCalls = 0;
  let accidentalNextClaimCalls = 0;
  const exactOutboxRun = await runNextDurableDispatch({
    broker: {
      ...attemptBrokerMethods(exactOutbox),
      async claimNextDispatch() {
        accidentalNextClaimCalls += 1;
        throw new Error("exact task dispatch must not claim a different queue item");
      },
      async claimDispatch(input) {
        exactClaimDispatchCalls += 1;
        assert(input.outboxId === exactOutbox.outboxId &&
          input.leaseId === exactOutbox.leaseId &&
          input.fencingToken === exactOutbox.fencingToken,
        "exact outbox claim must preserve lease and fencing bindings");
        return { ...exactOutbox, status: "DISPATCHED" as const };
      },
      async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
      async recordDispatchOutcome(input) {
        return { ...exactOutbox, status: input.status, outcome: { ...input.outcome } };
      },
      async appendReconciliationEvidence() { return "unused"; },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    claimedOutbox: exactOutbox,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "exact-outbox-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        return { kind: "ACKNOWLEDGED", provider: "exact-outbox-provider", providerRequestId: "exact-remote-1", response: {} };
      },
    },
  });
  assert(exactOutboxRun.status === "PROCESSED" &&
    exactOutboxRun.result.status === "RECORDED" &&
    exactClaimDispatchCalls === 1 && accidentalNextClaimCalls === 0,
  "mission task worker must dispatch the exact outbox row it just enqueued");

  let reconciliationEvidenceCalls = 0;
  const ambiguousOutbox = { ...queuedOutbox, outboxId: "outbox-ambiguous-1", idempotencyKey: "ambiguous-key-1" };
  const appendedEvidence: Array<{
    evidenceId: string; outboxId: string; idempotencyKey: string; providerId: string;
    observedAt: string; status: "SUCCEEDED" | "FAILED" | "PROCESSING" | "NOT_FOUND" | "UNKNOWN";
    observation: Readonly<Record<string, unknown>>;
  }> = [];
  const ambiguousBroker = {
    ...attemptBrokerMethods(ambiguousOutbox),
    async claimNextDispatch() { return ambiguousOutbox; },
    async heartbeatLease() { return "2026-11-21T10:05:00.000Z"; },
    async recordDispatchOutcome(input: Parameters<WorkerDatabaseBroker["recordDispatchOutcome"]>[0]) {
      return { ...ambiguousOutbox, status: input.status, outcome: { ...input.outcome } };
    },
    async appendReconciliationEvidence(input: Parameters<WorkerDatabaseBroker["appendReconciliationEvidence"]>[0]) {
      reconciliationEvidenceCalls += 1;
      assert(input.outboxId === ambiguousOutbox.outboxId &&
        input.idempotencyKey === ambiguousOutbox.idempotencyKey &&
        input.status === "SUCCEEDED",
      "reconciliation evidence must remain bound to the claimed outbox and idempotency key");
      appendedEvidence.push({
        evidenceId: input.evidenceId, outboxId: input.outboxId,
        idempotencyKey: input.idempotencyKey, providerId: input.providerId,
        observedAt: input.observedAt, status: input.status, observation: input.observation,
      });
      return input.evidenceId;
    },
    async listReconciliationEvidence(input: Parameters<WorkerDatabaseBroker["listReconciliationEvidence"]>[0]) {
      assert(input.outboxId === ambiguousOutbox.outboxId &&
        input.missionId === ambiguousOutbox.missionId &&
        input.taskId === ambiguousOutbox.taskId &&
        input.executionRequestId === ambiguousOutbox.executionRequestId,
      "evidence read-back must be scoped to the exact dispatch identity");
      return appendedEvidence.map((row) => ({
        ...row,
        observationStatus: row.status,
        // Simulate JSONB returning object keys in a different order.
        observation: Object.fromEntries(Object.entries(row.observation).reverse()),
      }));
    },
  };
  const ambiguousRun = await runNextDurableDispatch({
    broker: ambiguousBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() {
        return { status: "SUCCEEDED", providerRequestId: "remote-ambiguous-1", result: { accepted: true } };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(ambiguousRun.status === "PROCESSED" &&
    ambiguousRun.result.status === "RECORDED" &&
    ambiguousRun.result.outcome === "AMBIGUOUS" &&
    ambiguousRun.reconciliation?.status === "RECORDED" &&
    ambiguousRun.reconciliation.decision.status === "VERIFICATION_REQUIRED",
  "ambiguous provider result must trigger read-only reconciliation and persist evidence");
  assert(reconciliationEvidenceCalls === 1 && appendedEvidence.length === 1,
    "provider reconciliation must append exactly one immutable evidence record");
  assert(ambiguousRun.status === "PROCESSED" && ambiguousRun.reconciliation?.status === "RECORDED",
    "provider reconciliation must read back and verify its persisted evidence");

  const mismatchedReadbackBroker = {
    ...ambiguousBroker,
    async listReconciliationEvidence() {
      return appendedEvidence.map((row) => ({
        ...row,
        evidenceId: "different-evidence-id",
        observationStatus: row.status,
      }));
    },
  };
  const mismatchedReadbackRun = await runNextDurableDispatch({
    broker: mismatchedReadbackBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() {
        return { status: "SUCCEEDED", providerRequestId: "remote-ambiguous-1", result: { accepted: true } };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(mismatchedReadbackRun.status === "PROCESSED" && mismatchedReadbackRun.reconciliation?.status === "RECONCILIATION_REQUIRED" &&
    mismatchedReadbackRun.reconciliation.reason === "PERSISTED_RECONCILIATION_EVIDENCE_READBACK_MISMATCH",
  "a mismatched persisted evidence identity must fail closed");

  const duplicateReadbackBroker = {
    ...ambiguousBroker,
    async listReconciliationEvidence() {
      return [...appendedEvidence, ...appendedEvidence].map((row) => ({
        ...row,
        observationStatus: row.status,
      }));
    },
  };
  const duplicateReadbackRun = await runNextDurableDispatch({
    broker: duplicateReadbackBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() {
        return { status: "SUCCEEDED", providerRequestId: "remote-ambiguous-1", result: { accepted: true } };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(duplicateReadbackRun.status === "PROCESSED" && duplicateReadbackRun.reconciliation?.status === "RECONCILIATION_REQUIRED" &&
    duplicateReadbackRun.reconciliation.reason === "PERSISTED_RECONCILIATION_EVIDENCE_READBACK_MISMATCH",
  "duplicate persisted evidence identities must fail closed");

  // A successful provider lookup is not enough: if the authenticated evidence
  // reader is not wired into the broker, reconciliation must remain blocked.
  const missingReadbackBroker = { ...ambiguousBroker } as Record<string, unknown>;
  delete missingReadbackBroker.listReconciliationEvidence;
  const missingReadbackRun = await runNextDurableDispatch({
    broker: missingReadbackBroker as never,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() {
        return { status: "SUCCEEDED", providerRequestId: "remote-ambiguous-1", result: { accepted: true } };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(missingReadbackRun.status === "PROCESSED" && missingReadbackRun.reconciliation?.status === "RECONCILIATION_REQUIRED" &&
    missingReadbackRun.reconciliation.reason === "PERSISTED_RECONCILIATION_EVIDENCE_READBACK_UNAVAILABLE",
  "missing persisted evidence reader must fail closed after provider reconciliation");

  // A transient or denied database read must never be mistaken for verified
  // persistence, even when the append operation already returned an ID.
  const failedReadbackBroker = {
    ...ambiguousBroker,
    async listReconciliationEvidence() {
      throw new Error("tenant-scoped evidence read unavailable");
    },
  };
  const failedReadbackRun = await runNextDurableDispatch({
    broker: failedReadbackBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() {
        return { status: "SUCCEEDED", providerRequestId: "remote-ambiguous-1", result: { accepted: true } };
      },
    },
    now: () => workerNow * 1000,
  });
  assert(failedReadbackRun.status === "PROCESSED" && failedReadbackRun.reconciliation?.status === "RECONCILIATION_REQUIRED" &&
    failedReadbackRun.reconciliation.reason === "PERSISTED_RECONCILIATION_EVIDENCE_READBACK_FAILED",
  "persisted evidence read failure must fail closed rather than report reconciliation recorded");

  // Provider reconciliation is a secondary read-only operation. If its
  // status endpoint throws, the worker must return a durable blocked result
  // rather than reject the whole scheduler iteration or lose the ambiguity.
  const providerLookupFailureRun = await runNextDurableDispatch({
    broker: ambiguousBroker,
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async dispatch() { throw new Error("transport closed after provider accepted request"); },
    },
    reconciliationProvider: {
      providerId: "durable-provider",
      supportsIdempotencyKeys: true,
      async lookupByIdempotencyKey() { throw new Error("provider status endpoint unavailable"); },
    },
    now: () => workerNow * 1000,
  });
  assert(providerLookupFailureRun.status === "PROCESSED" &&
    providerLookupFailureRun.result.status === "RECORDED" &&
    providerLookupFailureRun.result.outcome === "AMBIGUOUS" &&
    providerLookupFailureRun.reconciliation?.status === "RECONCILIATION_REQUIRED" &&
    providerLookupFailureRun.reconciliation.reason === "PROVIDER_RECONCILIATION_FAILED",
  "provider reconciliation exceptions must be contained and leave the dispatch explicitly ambiguous");

  const emptyQueueResult = await runNextDurableDispatch({
    broker: {
      async claimNextDispatch() { return null; },
      async heartbeatLease() { throw new Error("must not heartbeat an empty queue"); },
      async recordDispatchOutcome() { throw new Error("must not record an empty queue"); },
      async appendReconciliationEvidence() { throw new Error("must not reconcile an empty queue"); },
    },
    tenantScope,
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    identityProvider: { async getVerifiedWorkerIdentity() { return workerIdentity; } },
    provider,
  });
  assert(emptyQueueResult.status === "NO_PENDING_DISPATCH",
    "durable worker must report an empty queue without executing a provider");

  // Malformed database/RPC adapter payloads must fail closed before provider execution.
  let malformedClaimProviderCalls = 0;
  const malformedClaim = await runDispatchAttemptBehindStartBarrier({
    broker: {
      async claim() { return null as never; },
      async markProviderStartIntent() { throw new Error("must not run after malformed claim"); },
      async recordOutcome() { throw new Error("must not run after malformed claim"); },
    },
    outboxId: "outbox-malformed-claim",
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    provider: {
      providerId: "durable-provider",
      async dispatch() { malformedClaimProviderCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; },
    },
  });
  assert(malformedClaim.status === "DENIED" && malformedClaimProviderCalls === 0,
    "malformed claim RPC result must fail closed without invoking provider");

  let malformedIntentProviderCalls = 0;
  const malformedIntent = await runDispatchAttemptBehindStartBarrier({
    broker: {
      async claim(input) {
        return {
          status: "ACQUIRED" as const,
          fence: {
            outboxId: input.outboxId, attemptId: "attempt-malformed-intent", epoch: 1,
            claimToken: "claim-token", ownerId: input.ownerId,
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        };
      },
      async markProviderStartIntent() { return null as never; },
      async recordOutcome() { throw new Error("must not record after malformed start intent"); },
    },
    outboxId: "outbox-malformed-intent",
    ownerId: "worker-instance-42",
    leaseMilliseconds: 30_000,
    provider: {
      providerId: "durable-provider",
      async dispatch() { malformedIntentProviderCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; },
    },
  });
  assert(malformedIntent.status === "START_BARRIER_NOT_COMMITTED" &&
    malformedIntent.reason === "START_INTENT_RESULT_INVALID" && malformedIntentProviderCalls === 0,
  "malformed start-intent RPC result must fail closed before provider execution");

  let expiredFenceProviderCalls = 0;
  const expiringFence = {
    outboxId: "outbox-expiring-fence", attemptId: "attempt-expiring-fence", epoch: 1,
    claimToken: "claim-token-expiring", ownerId: "worker-instance-42",
    expiresAt: new Date(Date.now() + 40).toISOString(),
  };
  const expiredDuringIntent = await runDispatchAttemptBehindStartBarrier({
    broker: {
      async claim() { return { status: "ACQUIRED" as const, fence: expiringFence }; },
      async markProviderStartIntent() {
        await new Promise((resolve) => setTimeout(resolve, 60));
        return { status: "COMMITTED" as const, fence: expiringFence };
      },
      async recordOutcome() { throw new Error("must not record when fence expired before provider start"); },
    },
    outboxId: expiringFence.outboxId,
    ownerId: expiringFence.ownerId,
    leaseMilliseconds: 30_000,
    provider: {
      providerId: "durable-provider",
      async dispatch() { expiredFenceProviderCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; },
    },
  });
  assert(expiredDuringIntent.status === "START_BARRIER_NOT_COMMITTED" &&
    expiredDuringIntent.reason === "ATTEMPT_FENCE_EXPIRED_BEFORE_PROVIDER_START" &&
    expiredFenceProviderCalls === 0,
  "attempt fence expiring during start-intent RPC must block provider side effect");

  console.log("Durable dispatch worker contract tests: PASS");
}

void run();
