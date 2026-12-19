import assert from "node:assert/strict";
import {
  runNextRecoveredDispatch,
  type IdempotentDispatchProvider,
} from "../../../core/mission/durable-dispatch-worker-contract";
import {
  TrustedWorkerIdentityProvider,
  type VerifiedWorkerCredentialClaims,
} from "../../../core/mission/trusted-worker-identity";
import type { WorkerDatabaseBroker, WorkerTenantScope } from "../../../core/mission/worker-database-broker";
import { createExecutionPayloadDigest } from "../../../core/mission/durable-scheduler-contract";
import type { DispatchAttemptFence } from "../../../core/mission/dispatch-attempt-runtime-gate";

const now = 1_800_000_000;
const claims: VerifiedWorkerCredentialClaims = {
  issuer: "https://issuer.example.test",
  subject: "owner:project:environment:recovery-worker",
  audience: "happy-worker-broker",
  issuedAt: now - 10,
  notBefore: now - 10,
  expiresAt: now + 300,
  tokenId: "recovery-worker-token",
  environment: "staging",
  capabilities: ["API"],
};
const identityProvider = new TrustedWorkerIdentityProvider(
  { getCredential: async () => "opaque-platform-credential" },
  { verifyCredential: async () => claims },
  {
    issuer: claims.issuer,
    audience: "happy-worker-broker",
    environment: claims.environment,
    allowedSubjects: [claims.subject],
    allowedCapabilities: ["API"],
    maxCredentialLifetimeSeconds: 600,
  },
  () => now * 1000,
);

const tenantScope: WorkerTenantScope = {
  workerPrincipalId: "principal-1",
  organizationId: "org-1",
  workspaceId: "workspace-1",
  userId: "user-1",
};
const fence: DispatchAttemptFence = Object.freeze({
  outboxId: "outbox-1",
  attemptId: "attempt-2",
  epoch: 2,
  claimToken: "claim-token-2",
  ownerId: "happy_worker_staging_login",
  expiresAt: new Date((now + 60) * 1000).toISOString(),
});
const capability = Object.freeze({
  token: "a".repeat(64),
  expiresAt: new Date((now + 300) * 1000).toISOString(),
});
const recoveredRequest = Object.freeze({
  id: "request-1",
  missionId: "mission-1",
  taskId: "task-1",
  capability: "API" as const,
  action: "POST",
  input: Object.freeze({ path: "/resource" }),
  requiresApproval: true as const,
  approved: true as const,
  risk: "HIGH" as const,
  createdAt: new Date((now - 100) * 1000).toISOString(),
});
const candidate = Object.freeze({
  status: "RECOVERY_CANDIDATE" as const,
  outboxId: "outbox-1",
  missionId: "mission-1",
  taskId: "task-1",
  executionRequestId: "request-1",
  leaseId: "original-lease-1",
  fencingToken: 9,
  attemptEpoch: 1,
  attemptExpiresAt: new Date((now - 10) * 1000).toISOString(),
  idempotencyKey: "happy-dispatch:v1:" + "c".repeat(64),
  payloadDigest: createExecutionPayloadDigest(recoveredRequest as never),
  request: recoveredRequest,
});

async function run() {
  const order: string[] = [];
  let providerCalls = 0;
  let outcomes = 0;
  let startStatus: "COMMITTED" | "DENIED" | "ALREADY_COMMITTED" = "COMMITTED";
  let loseStartAcknowledgement = false;
  let failOutcomePersistence = false;
  const getProviderCalls = (): number => providerCalls;
  const getOutcomes = (): number => outcomes;
  const provider: IdempotentDispatchProvider = {
    providerId: "provider-1",
    supportsIdempotencyKeys: true,
    async dispatch(request, options) {
      order.push("provider");
      providerCalls += 1;
      assert(request.id === "request-1" && options.outboxId === "outbox-1",
        "recovered provider call must use the persisted request and outbox");
      return {
        kind: "ACKNOWLEDGED",
        provider: "provider-1",
        providerRequestId: "provider-request-1",
        response: { accepted: true },
      };
    },
  };
  const broker = {
    async listRecoverableDispatches(input: { tenantScope: WorkerTenantScope; limit: number }) {
      assert(input.limit === 20, "recovery discovery must use a bounded default page");
      order.push("discover");
      return [candidate];
    },
    async recoverDispatchAttempt(input: { tenantScope: WorkerTenantScope; outboxId: string; leaseMilliseconds: number }) {
      assert(input.outboxId === "outbox-1", "recovery must use the discovered outbox selector");
      order.push("recover");
      return { status: "RECOVERED" as const, fence, capability };
    },
    async markRecoveredProviderStartIntent() {
      order.push("start-barrier");
      if (loseStartAcknowledgement) throw new Error("START_INTENT_ACKNOWLEDGEMENT_LOST");
      if (startStatus === "COMMITTED") return { status: "COMMITTED" as const, fence };
      if (startStatus === "ALREADY_COMMITTED") return { status: "ALREADY_COMMITTED" as const };
      return { status: "DENIED" as const };
    },
    async heartbeatRecoveredDispatchAttempt() {
      order.push("recovered-heartbeat");
      return { status: "RECORDED" as const };
    },
    async recordRecoveredDispatchOutcome(input: { status: string }) {
      order.push("recovered-outcome");
      assert(input.status === "ACKNOWLEDGED", "recovered outcome must persist the provider result");
      if (failOutcomePersistence) throw new Error("OUTCOME_ACKNOWLEDGEMENT_LOST");
      outcomes += 1;
      return {} as never;
    },
  } as unknown as Pick<WorkerDatabaseBroker,
    "listRecoverableDispatches" | "recoverDispatchAttempt" |
    "markRecoveredProviderStartIntent" | "heartbeatRecoveredDispatchAttempt" |
    "recordRecoveredDispatchOutcome">;

  const invalidConfiguration = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 4_999, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(invalidConfiguration.status === "RECOVERY_CONFIGURATION_INVALID" &&
    getProviderCalls() === 0 && getOutcomes() === 0,
    "invalid recovery lease configuration must be observable as a configuration fault, not a falsely empty recovery queue");

  const busyCandidate = Object.freeze({
    status: "BUSY" as const,
    outboxId: "outbox-busy",
    missionId: "mission-busy",
    taskId: "task-busy",
    executionRequestId: "request-busy",
    attemptEpoch: 3,
    attemptExpiresAt: new Date((now + 30) * 1000).toISOString(),
  });
  const busyResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return [busyCandidate]; },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(busyResult.status === "RECOVERY_BUSY" && busyResult.outboxId === "outbox-busy" &&
    getProviderCalls() === 0 && getOutcomes() === 0,
    "a live competing recovery attempt must be reported as busy, not as an empty recovery queue");

  let hostileRecoveryRpcCalls = 0;
  const hostileCandidate = Object.defineProperty({}, "status", {
    enumerable: true,
    get() { throw new Error("UNTRUSTED_CANDIDATE_GETTER_INVOKED"); },
  });
  const hostileCandidateResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return [hostileCandidate] as never; },
      async recoverDispatchAttempt() {
        hostileRecoveryRpcCalls += 1;
        throw new Error("HOSTILE_CANDIDATE_REACHED_RECOVERY_RPC");
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(hostileCandidateResult.status === "RECOVERY_DISCOVERY_FAILED" &&
    hostileRecoveryRpcCalls === 0 && getProviderCalls() === 0,
    "accessor-backed recovery candidate must be rejected before any recovery RPC or provider call");

  const hostileCandidateArray = [] as unknown[];
  Object.defineProperty(hostileCandidateArray, "0", {
    enumerable: true,
    get() { throw new Error("UNTRUSTED_CANDIDATE_ARRAY_GETTER_INVOKED"); },
  });
  hostileCandidateArray.length = 1;
  const hostileArrayResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return hostileCandidateArray as never; },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(hostileArrayResult.status === "RECOVERY_DISCOVERY_FAILED" && getProviderCalls() === 0,
    "accessor-backed recovery candidate array must be rejected without invoking its getter");

  const hostileRequest = Object.defineProperty({}, "id", {
    enumerable: true,
    get() { throw new Error("UNTRUSTED_REQUEST_GETTER_INVOKED"); },
  });
  const hostileRequestCandidate = { ...candidate, request: hostileRequest };
  const hostileRequestResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return [hostileRequestCandidate] as never; },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(hostileRequestResult.status === "RECOVERY_CLAIM_FAILED" && getProviderCalls() === 0,
    "accessor-backed persisted request must be rejected before recovery claim or provider execution");

  const nestedHostileInput = Object.defineProperty({}, "secret", {
    enumerable: true,
    get() { throw new Error("UNTRUSTED_NESTED_INPUT_GETTER_INVOKED"); },
  });
  const nestedHostileRequestCandidate = {
    ...candidate,
    request: { ...candidate.request, input: nestedHostileInput },
  };
  const nestedHostileRequestResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return [nestedHostileRequestCandidate] as never; },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(nestedHostileRequestResult.status === "RECOVERY_CLAIM_FAILED" && getProviderCalls() === 0,
    "nested accessor-backed execution input must be rejected without invoking getters or recovery side effects");

  const cyclicInput: Record<string, unknown> = {};
  cyclicInput.self = cyclicInput;
  const cyclicRequestCandidate = {
    ...candidate,
    request: { ...candidate.request, input: cyclicInput },
  };
  const cyclicRequestResult = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() { return [cyclicRequestCandidate] as never; },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(cyclicRequestResult.status === "RECOVERY_CLAIM_FAILED" && getProviderCalls() === 0,
    "cyclic persisted execution input must be rejected before recovery or provider execution");

  let malformedCandidateRecoveryCalls = 0;
  let malformedCandidateProviderCalls = 0;
  for (const [label, override] of [
    ["invalid idempotency key", { idempotencyKey: "not-a-real-key" }],
    ["mismatched payload digest", { payloadDigest: "sha256:" + "d".repeat(64) }],
    ["missing request identity", { request: { ...candidate.request, id: " " } }],
  ] as const) {
    const malformed = { ...candidate, ...override };
    const denied = await runNextRecoveredDispatch({
      broker: {
        ...broker,
        async listRecoverableDispatches() { return [malformed] as never; },
        async recoverDispatchAttempt() {
          malformedCandidateRecoveryCalls += 1;
          return { status: "RECOVERED" as const, fence, capability };
        },
      },
      tenantScope, leaseMilliseconds: 30_000, identityProvider,
      provider: {
        ...provider,
        async dispatch() {
          malformedCandidateProviderCalls += 1;
          return { kind: "ACKNOWLEDGED" as const, provider: "provider-1",
            providerRequestId: "should-not-run", response: {} };
        },
      },
      now: () => now * 1000,
    });
    assert(denied.status === "RECOVERY_CLAIM_FAILED",
      `malformed recovery candidate (${label}) must fail closed`);
  }
  assert(malformedCandidateRecoveryCalls === 0 && malformedCandidateProviderCalls === 0,
    "invalid idempotency keys and request identities must be rejected before RPC/provider effects");

  const symbolCandidate = { ...candidate, [Symbol("hidden")]: "untrusted" };
  const symbolCandidateResult = await runNextRecoveredDispatch({
    broker: { ...broker, async listRecoverableDispatches() { return [symbolCandidate] as never; } },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(symbolCandidateResult.status === "RECOVERY_DISCOVERY_FAILED" && getProviderCalls() === 0,
    "symbol-keyed recovery metadata must be rejected before it can cross the broker boundary");

  const result = await runNextRecoveredDispatch({
    broker,
    tenantScope,
    leaseMilliseconds: 30_000,
    identityProvider,
    provider,
    now: () => now * 1000,
  });
  assert(result.status === "PROCESSED" && result.result.status === "RECORDED" &&
    result.result.outcome === "ACKNOWLEDGED",
    "recovered dispatch must record the provider outcome behind the DB start barrier");
  assert(getProviderCalls() === 1 && getOutcomes() === 1,
    "recovered dispatch must call the provider once and persist one outcome");
  assert(order.indexOf("start-barrier") < order.indexOf("provider") &&
    order.indexOf("provider") < order.indexOf("recovered-outcome"),
    "provider call must occur strictly between committed start intent and outcome persistence");
  assert(!order.includes("original-task-lease-heartbeat"),
    "recovery must never heartbeat or transfer the original task lease");

  startStatus = "DENIED";
  const blocked = await runNextRecoveredDispatch({
    broker,
    tenantScope,
    leaseMilliseconds: 30_000,
    identityProvider,
    provider,
    now: () => now * 1000,
  });
  assert(blocked.status === "PROCESSED" &&
    blocked.result.status === "RECONCILIATION_REQUIRED",
    "uncommitted start barrier must return reconciliation-required");
  assert(getProviderCalls() === 1 && getOutcomes() === 1,
    "a denied start barrier must never invoke the provider or record a fabricated outcome");

  // An already-committed start barrier is deliberately non-authorizing.
  startStatus = "ALREADY_COMMITTED";
  const alreadyStarted = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(alreadyStarted.status === "PROCESSED" &&
    alreadyStarted.result.status === "RECONCILIATION_REQUIRED",
    "ALREADY_COMMITTED must require reconciliation and never authorize a provider replay");
  assert(getProviderCalls() === 1 && getOutcomes() === 1,
    "a previously committed start barrier must not call the provider again");

  // A lost start-intent acknowledgement is ambiguous: the provider is not called.
  startStatus = "COMMITTED";
  loseStartAcknowledgement = true;
  const lostStartAck = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(lostStartAck.status === "PROCESSED" &&
    lostStartAck.result.status === "RECONCILIATION_REQUIRED",
    "a lost start-intent acknowledgement must stop before the provider call");
  assert(getProviderCalls() === 1 && getOutcomes() === 1,
    "unknown start-intent commit state must never trigger provider execution");

  // Once the provider may have acted, failed outcome persistence must not replay it.
  loseStartAcknowledgement = false;
  failOutcomePersistence = true;
  const persistenceFailure = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(persistenceFailure.status === "PROCESSED" &&
    persistenceFailure.result.status === "OUTCOME_PERSISTENCE_FAILED",
    "outcome persistence failure must explicitly require reconciliation");
  assert(getProviderCalls() === 2 && getOutcomes() === 1,
    "provider result persistence failure must not be represented as a recorded outcome");

  failOutcomePersistence = false;
  startStatus = "ALREADY_COMMITTED";
  const afterPersistenceFailure = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(afterPersistenceFailure.status === "PROCESSED" &&
    afterPersistenceFailure.result.status === "RECONCILIATION_REQUIRED",
    "a subsequent poll after an uncertain provider result must remain reconciliation-only");
  assert(getProviderCalls() === 2 && getOutcomes() === 1,
    "a subsequent poll must never replay a provider call whose outcome was not persisted");

  const discoveryFailure = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        throw new Error("DATABASE_UNAVAILABLE");
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    identityProvider,
    provider,
    now: () => now * 1000,
  });
  assert(discoveryFailure.status === "RECOVERY_DISCOVERY_FAILED",
    "database discovery failure must not be misreported as an empty recovery queue");
  assert(getProviderCalls() === 2 && getOutcomes() === 1,
    "recovery discovery failure must never call a provider");

  let expiredCapabilityStartCalls = 0;
  const expiredCapability = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        return {
          status: "RECOVERED" as const,
          fence,
          capability: { token: "c".repeat(64), expiresAt: new Date((now - 1) * 1000).toISOString() },
        };
      },
      async markRecoveredProviderStartIntent() {
        expiredCapabilityStartCalls += 1;
        return { status: "COMMITTED" as const, fence };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(expiredCapability.status === "RECOVERY_CLAIM_FAILED" &&
    expiredCapabilityStartCalls === 0 && getProviderCalls() === 2,
    "expired recovery capability must be rejected before start-intent RPC or provider dispatch");

  let expiredFenceStartCalls = 0;
  const expiredFence = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        return {
          status: "RECOVERED" as const,
          fence: { ...fence, expiresAt: new Date((now - 1) * 1000).toISOString() },
          capability,
        };
      },
      async markRecoveredProviderStartIntent() {
        expiredFenceStartCalls += 1;
        return { status: "COMMITTED" as const, fence };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(expiredFence.status === "RECOVERY_CLAIM_FAILED" &&
    expiredFenceStartCalls === 0 && getProviderCalls() === 2,
    "expired recovery fence must be rejected before start-intent RPC or provider dispatch");

  const invalidRecoveryClock = await runNextRecoveredDispatch({
    broker, tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => Number.NaN,
  });
  assert(invalidRecoveryClock.status === "RECOVERY_CLAIM_FAILED" &&
    getProviderCalls() === 2,
    "invalid recovery clock must fail closed before provider dispatch");

  const malformedCapability = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        return { status: "RECOVERED" as const, fence, capability: null } as never;
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedCapability.status === "RECOVERY_CLAIM_FAILED" &&
    getProviderCalls() === 2,
    "a null recovery capability must fail closed without throwing or dispatching");

  const malformedFence = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        return { status: "RECOVERED" as const, fence: null, capability } as never;
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedFence.status === "RECOVERY_CLAIM_FAILED" &&
    getProviderCalls() === 2,
    "a null recovery fence must fail closed without throwing or dispatching");

  const malformedCandidate = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, request: null }] as never;
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedCandidate.status === "RECOVERY_CLAIM_FAILED" &&
    getProviderCalls() === 2,
    "a malformed persisted request must fail closed before recovery claim or provider dispatch");

  let invalidApprovalClaimCalls = 0;
  const invalidApproval = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, request: { ...candidate.request, approved: false } }] as never;
      },
      async recoverDispatchAttempt() {
        invalidApprovalClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(invalidApproval.status === "RECOVERY_CLAIM_FAILED" &&
    invalidApprovalClaimCalls === 0 && getProviderCalls() === 2,
    "an unapproved recovered request must fail before recovery claim or provider dispatch");

  let malformedMetadataClaimCalls = 0;
  const malformedMetadata = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, payloadDigest: "not-a-sha256-digest" }];
      },
      async recoverDispatchAttempt() {
        malformedMetadataClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedMetadata.status === "RECOVERY_CLAIM_FAILED" &&
    malformedMetadataClaimCalls === 0 && getProviderCalls() === 2,
    "malformed attempt digest metadata must fail before recovery claim or provider dispatch");

  let clockFailureClaimCalls = 0;
  const clockFailure = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        clockFailureClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => { throw new Error("clock unavailable"); },
  });
  assert(clockFailure.status === "RECOVERY_CLAIM_FAILED" &&
    clockFailureClaimCalls === 0 && getProviderCalls() === 2,
    "an unavailable recovery clock must fail closed before recovery claim or provider dispatch");

  let malformedEpochClaimCalls = 0;
  const malformedEpoch = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, attemptEpoch: 0 }];
      },
      async recoverDispatchAttempt() {
        malformedEpochClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedEpoch.status === "RECOVERY_CLAIM_FAILED" &&
    malformedEpochClaimCalls === 0 && getProviderCalls() === 2,
    "a non-positive persisted attempt epoch must fail before recovery claim or provider dispatch");

  let negativeClockClaimCalls = 0;
  const negativeRecoveryClock = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, attemptExpiresAt: new Date(-1_000).toISOString() }];
      },
      async recoverDispatchAttempt() {
        negativeClockClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => -1,
  });
  assert(negativeRecoveryClock.status === "RECOVERY_CLAIM_FAILED" &&
    negativeClockClaimCalls === 0 && getProviderCalls() === 2,
    "a negative recovery clock must fail closed before recovery claim or provider dispatch");

  let malformedExpiryClaimCalls = 0;
  const malformedExpiry = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, attemptExpiresAt: "not-a-date" }] as never;
      },
      async recoverDispatchAttempt() {
        malformedExpiryClaimCalls += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(malformedExpiry.status === "RECOVERY_CLAIM_FAILED" &&
    malformedExpiryClaimCalls === 0 && getProviderCalls() === 2,
    "a malformed persisted attempt expiry must fail before recovery claim or provider dispatch");

  let liveAttemptRecoveryClaims = 0;
  const liveAttempt = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async listRecoverableDispatches() {
        return [{ ...candidate, attemptExpiresAt: new Date((now + 60) * 1000).toISOString() }];
      },
      async recoverDispatchAttempt() {
        liveAttemptRecoveryClaims += 1;
        return { status: "RECOVERED" as const, fence, capability };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(liveAttempt.status === "RECOVERY_CLAIM_FAILED" &&
    liveAttemptRecoveryClaims === 0 && getProviderCalls() === 2,
    "a candidate with an unexpired prior attempt must not be recovered or dispatched");

  const staleRecoveryEpoch = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recoverDispatchAttempt() {
        return {
          status: "RECOVERED" as const,
          fence: { ...fence, epoch: candidate.attemptEpoch },
          capability,
        };
      },
    },
    tenantScope, leaseMilliseconds: 30_000, identityProvider, provider,
    now: () => now * 1000,
  });
  assert(staleRecoveryEpoch.status === "RECOVERY_CLAIM_FAILED" &&
    getProviderCalls() === 2,
    "a recovered fence must advance beyond the expired attempt epoch before provider dispatch");

  startStatus = "COMMITTED";
  let heartbeatFailureCalls = 0;
  let heartbeatFailureProviderCalls = 0;
  let heartbeatFailureOutcome: string | undefined;
  const heartbeatFailure = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async heartbeatRecoveredDispatchAttempt() {
        heartbeatFailureCalls += 1;
        return { status: "DENIED" as const };
      },
      async recordRecoveredDispatchOutcome(input: { status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED"; outcome: Readonly<Record<string, unknown>> }) {
        heartbeatFailureOutcome = input.status;
        return {} as never;
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider,
    provider: {
      providerId: "provider-1",
      supportsIdempotencyKeys: true,
      async dispatch() {
        heartbeatFailureProviderCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 350));
        return {
          kind: "ACKNOWLEDGED" as const,
          provider: "provider-1",
          providerRequestId: "heartbeat-failure-request",
          response: { ok: true },
        };
      },
    },
    now: () => now * 1000,
  });
  assert(heartbeatFailure.status === "PROCESSED" &&
    heartbeatFailure.result.status === "RECORDED" &&
    heartbeatFailure.result.outcome === "AMBIGUOUS" &&
    heartbeatFailureCalls >= 1 &&
    heartbeatFailureProviderCalls === 1 &&
    heartbeatFailureOutcome === "AMBIGUOUS",
    "a failed recovery heartbeat during provider execution must persist an ambiguous outcome and never claim acknowledgement" + `: ${JSON.stringify({ result: heartbeatFailure, heartbeatFailureCalls, heartbeatFailureProviderCalls, heartbeatFailureOutcome })}`);

  let synchronousHeartbeatFailureCalls = 0;
  let synchronousHeartbeatFailureProviderCalls = 0;
  let synchronousHeartbeatFailureOutcome: string | undefined;
  const synchronousHeartbeatFailure = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      heartbeatRecoveredDispatchAttempt() {
        synchronousHeartbeatFailureCalls += 1;
        throw new Error("SYNCHRONOUS_HEARTBEAT_ADAPTER_FAILURE");
      },
      async recordRecoveredDispatchOutcome(input: { status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED"; outcome: Readonly<Record<string, unknown>> }) {
        synchronousHeartbeatFailureOutcome = input.status;
        return {} as never;
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider,
    provider: {
      providerId: "provider-1",
      supportsIdempotencyKeys: true,
      async dispatch() {
        synchronousHeartbeatFailureProviderCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 350));
        return {
          kind: "ACKNOWLEDGED" as const,
          provider: "provider-1",
          providerRequestId: "synchronous-heartbeat-failure-request",
          response: { ok: true },
        };
      },
    },
    now: () => now * 1000,
  });
  assert(synchronousHeartbeatFailure.status === "PROCESSED" &&
    synchronousHeartbeatFailure.result.status === "RECORDED" &&
    synchronousHeartbeatFailure.result.outcome === "AMBIGUOUS" &&
    synchronousHeartbeatFailureCalls >= 1 &&
    synchronousHeartbeatFailureProviderCalls === 1 &&
    synchronousHeartbeatFailureOutcome === "AMBIGUOUS",
    "a synchronously throwing heartbeat adapter must be caught, persist ambiguity, and never leak an unhandled timer exception");

  let hangingHeartbeatCalls = 0;
  let hangingHeartbeatProviderCalls = 0;
  let hangingHeartbeatOutcome: string | undefined;
  const hangingHeartbeat = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async heartbeatRecoveredDispatchAttempt() {
        hangingHeartbeatCalls += 1;
        return await new Promise<never>(() => {});
      },
      async recordRecoveredDispatchOutcome(input: { status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED"; outcome: Readonly<Record<string, unknown>> }) {
        hangingHeartbeatOutcome = input.status;
        return {} as never;
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    heartbeatIntervalMilliseconds: 100,
    dispatchTimeoutMilliseconds: 2_000,
    identityProvider,
    provider: {
      providerId: "provider-1",
      supportsIdempotencyKeys: true,
      async dispatch() {
        hangingHeartbeatProviderCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 1_250));
        return {
          kind: "ACKNOWLEDGED" as const,
          provider: "provider-1",
          providerRequestId: "hanging-heartbeat-request",
          response: { ok: true },
        };
      },
    },
    now: () => now * 1000,
  });
  assert(hangingHeartbeat.status === "PROCESSED" &&
    hangingHeartbeat.result.status === "RECORDED" &&
    hangingHeartbeat.result.outcome === "AMBIGUOUS" &&
    hangingHeartbeatCalls === 1 &&
    hangingHeartbeatProviderCalls === 1 &&
    hangingHeartbeatOutcome === "AMBIGUOUS",
    "a hung recovery heartbeat RPC must be bounded, mark the provider result ambiguous, and never trigger a replay");

  let timeoutProviderCalls = 0;
  let timeoutOutcome: string | undefined;
  const providerTimeout = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recordRecoveredDispatchOutcome(input: { status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED"; outcome: Readonly<Record<string, unknown>> }) {
        timeoutOutcome = input.status;
        return {} as never;
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    heartbeatIntervalMilliseconds: 15_000,
    dispatchTimeoutMilliseconds: 1_000,
    identityProvider,
    provider: {
      providerId: "provider-1",
      supportsIdempotencyKeys: true,
      async dispatch() {
        timeoutProviderCalls += 1;
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        return {
          kind: "ACKNOWLEDGED" as const,
          provider: "provider-1",
          providerRequestId: "late-provider-response",
          response: { ok: true },
        };
      },
    },
    now: () => now * 1000,
  });
  assert(providerTimeout.status === "PROCESSED" &&
    providerTimeout.result.status === "RECORDED" &&
    providerTimeout.result.outcome === "AMBIGUOUS" &&
    timeoutProviderCalls === 1 &&
    timeoutOutcome === "AMBIGUOUS",
    "a provider response arriving after the recovery dispatch timeout must be recorded as ambiguous and never acknowledged");

  let transportFailureProviderCalls = 0;
  let transportFailureOutcome: string | undefined;
  const providerTransportFailure = await runNextRecoveredDispatch({
    broker: {
      ...broker,
      async recordRecoveredDispatchOutcome(input: { status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED"; outcome: Readonly<Record<string, unknown>> }) {
        transportFailureOutcome = input.status;
        return {} as never;
      },
    },
    tenantScope,
    leaseMilliseconds: 30_000,
    identityProvider,
    provider: {
      providerId: "provider-1",
      supportsIdempotencyKeys: true,
      async dispatch() {
        transportFailureProviderCalls += 1;
        throw new Error("CONNECTION_RESET_AFTER_REQUEST_WRITE");
      },
    },
    now: () => now * 1000,
  });
  assert(providerTransportFailure.status === "PROCESSED" &&
    providerTransportFailure.result.status === "RECORDED" &&
    providerTransportFailure.result.outcome === "AMBIGUOUS" &&
    transportFailureProviderCalls === 1 &&
    transportFailureOutcome === "AMBIGUOUS",
    "a provider transport error after dispatch begins must persist an ambiguous outcome without retrying");

  console.log("Model B recovered dispatch worker contract: PASS");
}

void run();
