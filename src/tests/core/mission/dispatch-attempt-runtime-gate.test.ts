import {
  runDispatchAttemptBehindStartBarrier,
  type DispatchAttemptFence,
  type DispatchAttemptRuntimeBroker,
} from "../../../core/mission/dispatch-attempt-runtime-gate";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const fence: DispatchAttemptFence = Object.freeze({
  outboxId: "outbox-1",
  attemptId: "attempt-1",
  epoch: 1,
  claimToken: "secret-claim-token",
  ownerId: "worker-1",
  expiresAt: "2099-12-12T12:05:00.000Z",
});

async function run(): Promise<void> {
  let providerCalls = 0;
  let outcomeCalls = 0;
  const events: string[] = [];
  const broker: DispatchAttemptRuntimeBroker = {
    async claim() { events.push("claim"); return { status: "ACQUIRED", fence }; },
    async markProviderStartIntent(input) {
      events.push("start-intent");
      assert(input.fence === fence && input.providerId === "test-provider", "start intent must bind exact fence/provider");
      return { status: "COMMITTED", fence };
    },
    async recordOutcome(input) {
      events.push("outcome");
      outcomeCalls += 1;
      assert(input.fence === fence, "outcome must use original attempt fence");
      return { status: "RECORDED" };
    },
  };
  const result = await runDispatchAttemptBehindStartBarrier({
    broker, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() {
      events.push("provider");
      providerCalls += 1;
      return { status: "ACKNOWLEDGED", outcome: { providerRequestId: "remote-1" } };
    } },
  });
  assert(result.status === "RECORDED" && result.outcome === "ACKNOWLEDGED", "successful gated dispatch must record");
  assert(events.join(",") === "claim,start-intent,provider,outcome", "provider must be called only after committed start intent");
  assert(providerCalls === 1 && outcomeCalls === 1, "one provider call and one outcome write expected");

  providerCalls = 0;
  const noBarrier: DispatchAttemptRuntimeBroker = {
    ...broker,
    async markProviderStartIntent() { return { status: "STALE" }; },
  };
  const blocked = await runDispatchAttemptBehindStartBarrier({
    broker: noBarrier, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() { providerCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; } },
  });
  assert(blocked.status === "START_BARRIER_NOT_COMMITTED" && providerCalls === 0,
    "provider must remain unreachable when start intent is not committed");

  const mismatchedFence: DispatchAttemptRuntimeBroker = {
    ...broker,
    async markProviderStartIntent() {
      return { status: "COMMITTED", fence: { ...fence, epoch: 2 } };
    },
  };
  const mismatch = await runDispatchAttemptBehindStartBarrier({
    broker: mismatchedFence, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() { providerCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; } },
  });
  assert(mismatch.status === "START_BARRIER_NOT_COMMITTED" && providerCalls === 0,
    "a start intent for another epoch must not authorize provider execution");

  const alreadyStarted: DispatchAttemptRuntimeBroker = {
    ...broker,
    async markProviderStartIntent() { return { status: "ALREADY_COMMITTED" }; },
  };
  const already = await runDispatchAttemptBehindStartBarrier({
    broker: alreadyStarted, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() {
      providerCalls += 1;
      return { status: "ACKNOWLEDGED", outcome: {} };
    } },
  });
  assert(already.status === "START_BARRIER_NOT_COMMITTED" && providerCalls === 0,
    "a previously committed start intent must enter reconciliation, never replay provider work");

  const reconciliationOnly: DispatchAttemptRuntimeBroker = {
    ...broker,
    async claim() { return { status: "RECONCILIATION_ONLY" }; },
  };
  const reconcile = await runDispatchAttemptBehindStartBarrier({
    broker: reconciliationOnly, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() { providerCalls += 1; return { status: "ACKNOWLEDGED", outcome: {} }; } },
  });
  assert(reconcile.status === "RECONCILIATION_ONLY" && providerCalls === 0,
    "post-start recovery must never replay provider work");

  let recordedStatus = "";
  const providerFailureBroker: DispatchAttemptRuntimeBroker = {
    ...broker,
    async recordOutcome(input) {
      recordedStatus = input.outcome.status;
      return { status: "RECORDED" };
    },
  };
  const providerFailure = await runDispatchAttemptBehindStartBarrier({
    broker: providerFailureBroker, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() { throw new Error("network outcome unknown"); } },
  });
  assert(providerFailure.status === "RECORDED" && providerFailure.outcome === "AMBIGUOUS" &&
    recordedStatus === "AMBIGUOUS",
  "provider exception must be persisted as ambiguous, never retried");

  const outcomeWriteFailure: DispatchAttemptRuntimeBroker = {
    ...broker,
    async recordOutcome() { throw new Error("database unavailable"); },
  };
  const persistenceFailure = await runDispatchAttemptBehindStartBarrier({
    broker: outcomeWriteFailure, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() {
      return { status: "ACKNOWLEDGED", outcome: { sideEffect: "may-have-happened" } };
    } },
  });
  assert(persistenceFailure.status === "OUTCOME_NOT_RECORDED",
    "failed outcome persistence must fail closed and explicitly forbid replay");

  const callsBeforeExpiredClaim = providerCalls;
  const expiredClaim: DispatchAttemptRuntimeBroker = {
    ...broker,
    async claim() {
      return { status: "ACQUIRED", fence: { ...fence, expiresAt: "2000-01-01T00:00:00.000Z" } };
    },
  };
  const expiredClaimResult = await runDispatchAttemptBehindStartBarrier({
    broker: expiredClaim, outboxId: "outbox-1", ownerId: "worker-1", leaseMilliseconds: 30_000,
    provider: { providerId: "test-provider", async dispatch() {
      providerCalls += 1;
      return { status: "ACKNOWLEDGED", outcome: {} };
    } },
  });
  assert(expiredClaimResult.status === "DENIED" && providerCalls === callsBeforeExpiredClaim,
    "expired attempt fence must be rejected before start-intent or provider execution");

  console.log("Dispatch attempt runtime start-barrier tests: PASS");
}

void run();
