import {
  runNextRecoverableDispatch,
  type RecoverableDispatchProvider,
} from "../../../core/mission/dispatch-recovery-runtime";
import type {
  DispatchAttemptFence,
  DispatchAttemptOutcome,
} from "../../../core/mission/dispatch-attempt-runtime-gate";
import type {
  DispatchRecoveryCapability,
  WorkerDatabaseBroker,
  WorkerTenantScope,
} from "../../../core/mission/worker-database-broker";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const tenantScope: WorkerTenantScope = {
  workerPrincipalId: "principal-1",
  organizationId: "org-1",
  workspaceId: "workspace-1",
  userId: "user-1",
};
const candidate = Object.freeze({
  outboxId: "outbox-1",
  missionId: "mission-1",
  taskId: "task-1",
  availableAt: "2026-12-13T10:00:00.000Z",
});
const fence: DispatchAttemptFence = Object.freeze({
  outboxId: "outbox-1",
  attemptId: "attempt-2",
  epoch: 2,
  claimToken: "attempt-claim-token",
  ownerId: "replacement-worker",
  expiresAt: "2026-12-13T10:05:00.000Z",
});
const capability: DispatchRecoveryCapability = Object.freeze({
  token: "one-time-recovery-secret",
  expiresAt: "2026-12-13T10:02:00.000Z",
});

function broker(overrides: Partial<WorkerDatabaseBroker> = {}): WorkerDatabaseBroker {
  const base = {
    async listRecoverableDispatches() { return [candidate]; },
    async recoverDispatchAttempt() { return { status: "ACQUIRED" as const, fence, capability }; },
    async markRecoveredProviderStartIntent() { return { status: "COMMITTED" as const, fence }; },
    async heartbeatRecoveredDispatchAttempt() { return { status: "RECORDED" as const }; },
    async recordRecoveredDispatchOutcome() {
      return { outboxId: "outbox-1" } as WorkerDatabaseBroker extends never ? never : never;
    },
  };
  return { ...base, ...overrides } as unknown as WorkerDatabaseBroker;
}

const provider = (dispatch: RecoverableDispatchProvider["dispatch"]): RecoverableDispatchProvider => ({
  providerId: "provider-1",
  dispatch,
});

const run = (input: {
  broker: WorkerDatabaseBroker;
  resolveProvider?: (candidate: typeof candidate) => Promise<RecoverableDispatchProvider | null>;
}) => runNextRecoverableDispatch({
  broker: input.broker,
  tenantScope,
  ownerId: "replacement-worker",
  leaseMilliseconds: 30_000,
  limit: 10,
  now: () => Date.parse("2026-12-13T10:01:00.000Z"),
  resolveProvider: input.resolveProvider ?? (async () => provider(async () => ({
    status: "ACKNOWLEDGED",
    outcome: { providerRequestId: "remote-1" },
  }))),
});

async function main(): Promise<void> {
  const events: string[] = [];
  let providerCalls = 0;
  let persisted: DispatchAttemptOutcome | undefined;
  const success = broker({
    async listRecoverableDispatches(input) {
      assert(input.limit === 10, "discovery must be bounded by caller limit");
      events.push("discover");
      return [candidate];
    },
    async recoverDispatchAttempt(input) {
      assert(input.outboxId === candidate.outboxId, "claim must bind discovered outbox");
      events.push("claim");
      return { status: "ACQUIRED", fence, capability };
    },
    async markRecoveredProviderStartIntent(input) {
      assert(input.fence === fence && input.capability === capability, "start intent must bind exact claim and capability");
      events.push("start");
      return { status: "COMMITTED", fence };
    },
    async heartbeatRecoveredDispatchAttempt(input) {
      assert(input.fence === fence && input.capability === capability, "heartbeat must use same recovery capability");
      events.push("heartbeat");
      return { status: "RECORDED" };
    },
    async recordRecoveredDispatchOutcome(input) {
      assert(input.fence === fence && input.capability === capability, "outcome must use exact recovered fence and capability");
      persisted = { status: input.status, outcome: input.outcome } as DispatchAttemptOutcome;
      events.push("outcome");
      return {} as never;
    },
  });
  const result = await run({
    broker: success,
    resolveProvider: async () => provider(async () => {
      providerCalls += 1;
      events.push("provider");
      return { status: "ACKNOWLEDGED", outcome: { providerRequestId: "remote-1" } };
    }),
  });
  assert(result.status === "RECORDED" && result.outboxId === "outbox-1" &&
    result.outcome === "ACKNOWLEDGED", "successful recovery should persist exactly one provider outcome");
  assert(providerCalls === 1 && persisted?.status === "ACKNOWLEDGED", "one provider call and one fenced outcome expected");
  assert(events.join(",") === "discover,claim,start,provider,outcome",
    "provider call must happen only after fresh committed recovery start intent");

  providerCalls = 0;
  const unknownClaim = await run({ broker: broker({
    async recoverDispatchAttempt() { throw new Error("claim response lost"); },
  }) });
  assert(unknownClaim.status === "RECOVERY_CLAIM_UNKNOWN" && providerCalls === 0,
    "unknown claim response must never invoke provider");

  const unknownStart = await run({ broker: broker({
    async markRecoveredProviderStartIntent() { throw new Error("start response lost"); },
  }) });
  assert(unknownStart.status === "START_BARRIER_UNKNOWN" && providerCalls === 0,
    "unknown start-intent response must never invoke provider");

  const staleStart = await run({ broker: broker({
    async markRecoveredProviderStartIntent() {
      return { status: "COMMITTED", fence: { ...fence, epoch: 3 } };
    },
  }) });
  assert(staleStart.status === "START_BARRIER_NOT_COMMITTED" && providerCalls === 0,
    "a different epoch must not authorize provider execution");

  let recordedUnknown: string | undefined;
  const providerUnknown = await run({
    broker: broker({
      async recordRecoveredDispatchOutcome(input) {
        recordedUnknown = input.status;
        return {} as never;
      },
    }),
    resolveProvider: async () => provider(async () => { throw new Error("network lost"); }),
  });
  assert(providerUnknown.status === "RECORDED" && providerUnknown.outcome === "AMBIGUOUS" &&
    recordedUnknown === "AMBIGUOUS",
    "provider exception must persist AMBIGUOUS without retry");

  const outcomeLost = await run({ broker: broker({
    async recordRecoveredDispatchOutcome() { throw new Error("outcome write response lost"); },
  }) });
  assert(outcomeLost.status === "OUTCOME_NOT_RECORDED" && outcomeLost.reason === "DO_NOT_REPLAY",
    "unknown outcome persistence must be a hard no-replay stop");

  const busy = await run({ broker: broker({
    async recoverDispatchAttempt() { return { status: "BUSY" }; },
  }) });
  assert(busy.status === "BUSY", "busy candidates must not reach provider");

  const reconcile = await run({ broker: broker({
    async recoverDispatchAttempt() { return { status: "RECONCILIATION_ONLY" }; },
  }) });
  assert(reconcile.status === "RECONCILIATION_ONLY", "started dispatches must remain reconciliation-only");

  const notConnected = await run({ broker: {} as WorkerDatabaseBroker });
  assert(notConnected.status === "NOT_CONNECTED", "missing recovery RPCs must not fall back to legacy dispatch");

  const expiredCapability = await run({ broker: broker({
    async recoverDispatchAttempt() {
      return { status: "ACQUIRED", fence, capability: { token: "expired", expiresAt: "2026-12-13T10:00:00.000Z" } };
    },
  }) });
  assert(expiredCapability.status === "DENIED", "expired capability must fail closed");

  const missingProvider = await run({ broker: success, resolveProvider: async () => null });
  assert(missingProvider.status === "PROVIDER_UNAVAILABLE", "provider resolution failure must not cross start barrier");

  console.log("Dispatch recovery runtime orchestration tests: PASS");
}

void main();
