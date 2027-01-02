import {
  claimDispatchAttempt,
  completeDispatchAttempt,
  heartbeatDispatchAttempt,
  recordProviderStartIntent,
  type DispatchAttempt,
} from "../../../core/mission/dispatch-attempt-epoch";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const claim = (ownerId: string, token: string, nowMs: number) => ({
  outboxId: "outbox-epoch-test",
  ownerId,
  claimToken: token,
  nowMs,
  leaseMilliseconds: 5_000,
});

function run(): void {
  const first = claimDispatchAttempt(null, claim("worker-a", "token-a", 10_000));
  assert(first.status === "ACQUIRED" && first.attempt.epoch === 1,
    "first dispatch attempt must acquire epoch 1");
  const attempt1 = first.attempt;

  const concurrent = claimDispatchAttempt(attempt1, claim("worker-b", "token-b", 11_000));
  assert(concurrent.status === "BUSY" && concurrent.attempt.epoch === 1,
    "unexpired attempt must not be stolen");

  const beforeStartTakeover = claimDispatchAttempt(attempt1, claim("worker-b", "token-b", 15_000));
  assert(beforeStartTakeover.status === "ACQUIRED" &&
    beforeStartTakeover.attempt.epoch === 2 &&
    beforeStartTakeover.attempt.providerStartIntentAtMs === null,
  "expired attempt without provider-start intent may be fenced by epoch 2");

  const staleHeartbeat = heartbeatDispatchAttempt(
    beforeStartTakeover.attempt,
    { epoch: 1, claimToken: "token-a", ownerId: "worker-a" },
    15_001,
    5_000,
  );
  assert(staleHeartbeat.status === "STALE_OR_EXPIRED",
    "stale prior epoch must not renew the replacement attempt");

  const intent = recordProviderStartIntent(
    beforeStartTakeover.attempt,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_100,
  );
  assert(intent.status === "UPDATED" && intent.attempt.status === "PROVIDER_START_INTENT",
    "current owner must persist provider-start intent before dispatch");
  const started = intent.attempt;

  const repeatedIntent = recordProviderStartIntent(
    started,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_200,
  );
  assert(repeatedIntent.status === "ALREADY_APPLIED",
    "provider-start intent must be idempotent for the same current fence");

  const expiredAfterStart = claimDispatchAttempt(started, claim("worker-c", "token-c", 20_100));
  assert(expiredAfterStart.status === "RECONCILIATION_ONLY" &&
    expiredAfterStart.attempt.epoch === 2,
  "expired attempt after provider-start intent must never be replayed");

  const oldEpochOutcome = completeDispatchAttempt(
    started,
    { epoch: 1, claimToken: "token-a", ownerId: "worker-a" },
    15_300,
    "COMPLETED",
    { remote: "ok" },
  );
  assert(oldEpochOutcome.status === "STALE_OR_EXPIRED",
    "stale epoch must not write provider outcome");

  const heartbeat = heartbeatDispatchAttempt(
    started,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_300,
    5_000,
  );
  assert(heartbeat.status === "UPDATED" && heartbeat.attempt.expiresAtMs === 20_300,
    "current in-flight attempt may renew its own lease");

  const completion = completeDispatchAttempt(
    heartbeat.attempt,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_400,
    "COMPLETED",
    { providerRequestId: "remote-1" },
  );
  assert(completion.status === "UPDATED" && completion.attempt.status === "COMPLETED",
    "only the current started attempt may persist a terminal result");

  const nestedOutcome = { provider: { request: { id: "immutable" } }, attempts: [1, 2] };
  const nestedCompletion = completeDispatchAttempt(
    heartbeat.attempt,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_500,
    "COMPLETED",
    nestedOutcome,
  );
  assert(nestedCompletion.status === "UPDATED" &&
    Object.isFrozen(nestedCompletion.attempt.outcome) &&
    Object.isFrozen(nestedCompletion.attempt.outcome?.provider) &&
    Object.isFrozen((nestedCompletion.attempt.outcome?.provider as Record<string, unknown>).request) &&
    Object.isFrozen(nestedCompletion.attempt.outcome?.attempts),
  "returned outcome snapshot must be deeply frozen");
  assert(!Object.isFrozen(nestedOutcome) && !Object.isFrozen(nestedOutcome.provider),
    "freezing a returned snapshot must not freeze caller-owned input");

  if (completion.status === "UPDATED") {
    const afterTerminal = claimDispatchAttempt(
      completion.attempt,
      claim("worker-d", "token-d", 30_000),
    );
    assert(afterTerminal.status === "RECONCILIATION_ONLY",
      "terminal attempts must never be automatically replayed");
  }

  const expiredBeforeIntent = recordProviderStartIntent(
    attempt1,
    { epoch: 1, claimToken: "token-a", ownerId: "worker-a" },
    15_000,
  );
  assert(expiredBeforeIntent.status === "STALE_OR_EXPIRED",
    "expired owner must not cross provider-start barrier");

  const invalid = claimDispatchAttempt(null, {
    ...claim("worker-x", "token-x", 0),
    leaseMilliseconds: 1,
  });
  assert(invalid.status === "INVALID_INPUT", "invalid lease duration must fail closed");

  const malformed: DispatchAttempt = { ...attempt1, epoch: 0 };
  assert(claimDispatchAttempt(malformed, claim("worker-z", "token-z", 20_000)).status === "INVALID_INPUT",
    "malformed persisted attempt must fail closed");

  const invalidStatus = { ...attempt1, status: "UNKNOWN" } as unknown as DispatchAttempt;
  assert(claimDispatchAttempt(invalidStatus, claim("worker-z", "token-z", 20_000)).status === "INVALID_INPUT",
    "unknown persisted status must fail closed");

  const invalidIntentTime = {
    ...started,
    providerStartIntentAtMs: started.expiresAtMs,
  };
  assert(claimDispatchAttempt(invalidIntentTime, claim("worker-z", "token-z", 20_000)).status === "INVALID_INPUT",
    "provider-start intent at or beyond lease expiry must fail closed");

  const cyclicOutcome: Record<string, unknown> = {};
  cyclicOutcome.self = cyclicOutcome;
  const rejectedCyclicOutcome = completeDispatchAttempt(
    heartbeat.attempt,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_600,
    "COMPLETED",
    cyclicOutcome,
  );
  assert(rejectedCyclicOutcome.status === "INVALID_TRANSITION",
    "cyclic non-JSON outcome must be rejected");

  const hostileOutcome = new Proxy({}, {
    getPrototypeOf() { throw new Error("hostile proxy trap"); },
  });
  const rejectedHostileOutcome = completeDispatchAttempt(
    heartbeat.attempt,
    { epoch: 2, claimToken: "token-b", ownerId: "worker-b" },
    15_700,
    "COMPLETED",
    hostileOutcome,
  );
  assert(rejectedHostileOutcome.status === "INVALID_TRANSITION",
    "hostile proxy outcome must fail closed without escaping an exception");

  const hostilePersistedAttempt = new Proxy(attempt1, {
    get() { throw new Error("hostile persisted state getter"); },
  });
  assert(claimDispatchAttempt(
    hostilePersistedAttempt,
    claim("worker-z", "token-z", 20_000),
  ).status === "INVALID_INPUT",
  "hostile persisted attempt must fail closed without escaping an exception");

  console.log("Dispatch attempt epoch state-machine tests: PASS");
}

run();
