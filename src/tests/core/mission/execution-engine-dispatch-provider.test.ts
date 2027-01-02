import { ExecutionEngine } from "../../../core/execution/engine";
import { ExecutionAdapterRegistry } from "../../../core/execution/registry";
import type { ExecutionAdapter, ExecutionRequest } from "../../../core/execution/types";
import {
  ExecutionEngineDispatchProvider,
  type ExecutionInvocationLedger,
  type ExecutionLedgerClaim,
} from "../../../core/mission/execution-engine-dispatch-provider";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const request: ExecutionRequest = {
  id: "request-engine-provider-1",
  missionId: "mission-engine-provider-1",
  taskId: "task-engine-provider-1",
  capability: "API",
  action: "POST",
  input: { endpoint: "/internal/test", body: { ok: true } },
  requiresApproval: true,
  approved: true,
  risk: "HIGH",
  createdAt: "2026-12-01T10:00:00.000Z",
};

class TestLedger implements ExecutionInvocationLedger {
  private readonly records = new Map<string, {
    digest: string;
    requestId: string;
    providerRequestId: string;
    state: "IN_PROGRESS" | "COMPLETED";
    claimToken: string;
    observation?: Awaited<ReturnType<ExecutionEngineDispatchProvider["dispatch"]>>;
  }>();

  async claim(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    requestId: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim> {
    const current = this.records.get(input.idempotencyKey);
    if (current) {
      if (current.digest !== input.payloadDigest || current.requestId !== input.requestId) {
        return { status: "CONFLICT" };
      }
      if (current.state === "COMPLETED" && current.observation) {
        return { status: "COMPLETED", observation: current.observation };
      }
      return { status: "IN_PROGRESS", providerRequestId: current.providerRequestId };
    }
    this.records.set(input.idempotencyKey, {
      digest: input.payloadDigest,
      requestId: input.requestId,
      providerRequestId: input.providerRequestId,
      state: "IN_PROGRESS",
      claimToken: "claim-token-1",
    });
    return { status: "ACQUIRED", claimToken: "claim-token-1" };
  }

  async complete(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    claimToken: string;
    observation: Awaited<ReturnType<ExecutionEngineDispatchProvider["dispatch"]>>;
  }): Promise<void> {
    const current = this.records.get(input.idempotencyKey);
    if (!current || current.digest !== input.payloadDigest ||
        current.claimToken !== input.claimToken || current.state !== "IN_PROGRESS") {
      throw new Error("LEDGER_FENCING_CONFLICT");
    }
    current.state = "COMPLETED";
    current.observation = input.observation;
  }

  async lookup(input: {
    idempotencyKey: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim | { status: "NOT_FOUND" }> {
    const current = this.records.get(input.idempotencyKey);
    if (!current) return { status: "NOT_FOUND" };
    if (current.providerRequestId !== input.providerRequestId) return { status: "CONFLICT" };
    if (current.state === "COMPLETED" && current.observation) {
      return { status: "COMPLETED", observation: current.observation };
    }
    return { status: "IN_PROGRESS", providerRequestId: current.providerRequestId };
  }
}

async function main(): Promise<void> {
  const registry = new ExecutionAdapterRegistry();
  let executions = 0;
  const adapter: ExecutionAdapter = {
    capability: "API",
    status: () => "AVAILABLE",
    canExecute: () => true,
    async execute(input) {
      executions += 1;
      return {
        id: "engine-result-1",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        output: { ok: true },
        evidenceIds: ["evidence-1"],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
    },
  };
  registry.register(adapter);
  const engine = new ExecutionEngine(registry);
  const ledger = new TestLedger();
  const provider = new ExecutionEngineDispatchProvider(engine, ledger);

  const first = await provider.dispatch(request, { idempotencyKey: "tenant-key-1", outboxId: "outbox-1" });
  assert(first.kind === "ACKNOWLEDGED", "engine completion was not acknowledged");
  assert(executions === 1, "first dispatch did not execute exactly once");

  const replay = await provider.dispatch(request, { idempotencyKey: "tenant-key-1", outboxId: "outbox-1" });
  assert(replay.kind === "ACKNOWLEDGED" && executions === 1,
    "same idempotency key replayed the side effect instead of returning stored result");

  const reconciled = await provider.lookupByIdempotencyKey("tenant-key-1");
  assert(reconciled.status === "SUCCEEDED" && reconciled.providerRequestId === first.providerRequestId,
    "completed execution could not be reconciled by its stable idempotency key");

  // A corrupted or mis-bound ledger row must never be replayed as a valid
  // result for this provider/idempotency key.
  const foreignOutcomeLedger: ExecutionInvocationLedger = {
    async claim() {
      return {
        status: "COMPLETED",
        observation: {
          kind: "ACKNOWLEDGED",
          provider: "another-provider",
          providerRequestId: "foreign-request",
          response: { ok: true },
        },
      };
    },
    async complete() {},
    async lookup() {
      return {
        status: "COMPLETED",
        observation: {
          kind: "ACKNOWLEDGED",
          provider: "another-provider",
          providerRequestId: "foreign-request",
          response: { ok: true },
        },
      };
    },
  };
  const foreignOutcomeProvider = new ExecutionEngineDispatchProvider(engine, foreignOutcomeLedger);
  const foreignReplayRejected = await foreignOutcomeProvider.dispatch(
    request,
    { idempotencyKey: "foreign-key", outboxId: "foreign-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID");
  assert(foreignReplayRejected, "foreign provider outcome was replayed as a trusted completion");
  const foreignReconciliation = await foreignOutcomeProvider.lookupByIdempotencyKey("foreign-key");
  assert(foreignReconciliation.status === "UNKNOWN" &&
    foreignReconciliation.reason === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID",
    "foreign provider outcome was exposed as successful reconciliation");

  const foreignRequestResultLedger: ExecutionInvocationLedger = {
    async claim() {
      return {
        status: "COMPLETED",
        observation: {
          kind: "ACKNOWLEDGED",
          provider: "happy-execution-engine:v1",
          providerRequestId: "happy-execution:foreign-request-result",
          response: {
            executionResultId: "foreign-execution-result",
            requestId: "different-task-request",
            evidenceIds: ["foreign-evidence"],
            completedAt: new Date().toISOString(),
          },
        },
      };
    },
    async complete() {},
    async lookup() { return { status: "NOT_FOUND" }; },
  };
  const foreignRequestResultProvider = new ExecutionEngineDispatchProvider(engine, foreignRequestResultLedger);
  const foreignRequestResultRejected = await foreignRequestResultProvider.dispatch(
    request,
    { idempotencyKey: "foreign-request-result", outboxId: "foreign-request-result-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID");
  assert(foreignRequestResultRejected,
    "completed ledger replay accepted an execution result for a different task request");

  const missingCompletionReplayLedger: ExecutionInvocationLedger = {
    async claim() {
      return {
        status: "COMPLETED",
        observation: {
          kind: "ACKNOWLEDGED",
          provider: "happy-execution-engine:v1",
          providerRequestId: "happy-execution:missing-completion-replay",
          response: {
            executionResultId: "result-missing-completion-replay",
            requestId: request.id,
            evidenceIds: [],
            completedAt: null,
          },
        },
      };
    },
    async complete() {},
    async lookup() { return { status: "NOT_FOUND" }; },
  };
  const missingCompletionReplayProvider = new ExecutionEngineDispatchProvider(engine, missingCompletionReplayLedger);
  const missingCompletionReplayRejected = await missingCompletionReplayProvider.dispatch(
    request,
    { idempotencyKey: "missing-completion-replay", outboxId: "missing-completion-replay-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID");
  assert(missingCompletionReplayRejected,
    "acknowledged ledger replay without a completion timestamp was trusted");

  const misboundInProgressLedger: ExecutionInvocationLedger = {
    async claim() { return { status: "IN_PROGRESS", providerRequestId: "another-request" }; },
    async complete() {},
    async lookup() { return { status: "IN_PROGRESS", providerRequestId: "another-request" }; },
  };
  const misboundInProgressProvider = new ExecutionEngineDispatchProvider(engine, misboundInProgressLedger);
  const misboundDispatchRejected = await misboundInProgressProvider.dispatch(
    request,
    { idempotencyKey: "misbound-key", outboxId: "misbound-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_IDEMPOTENCY_CONFLICT");
  assert(misboundDispatchRejected, "misbound in-progress invocation was treated as this request");
  const misboundLookup = await misboundInProgressProvider.lookupByIdempotencyKey("misbound-key");
  assert(misboundLookup.status === "UNKNOWN" &&
    misboundLookup.reason === "EXECUTION_LEDGER_REQUEST_ID_BINDING_INVALID",
    "misbound in-progress request was exposed as processing for this key");


  // A same-provider failure row with another provider request ID must not
  // be replayed as a trusted terminal result.
  const foreignFailureLedger: ExecutionInvocationLedger = {
    async claim() {
      return { status: "COMPLETED", observation: {
        kind: "DEFINITIVE_FAILURE", provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:some-other-key",
        code: "BLOCKED", message: "failure from another invocation",
      } };
    },
    async complete() {},
    async lookup() {
      return { status: "COMPLETED", observation: {
        kind: "DEFINITIVE_FAILURE", provider: "happy-execution-engine:v1",
        providerRequestId: "happy-execution:some-other-key",
        code: "BLOCKED", message: "failure from another invocation",
      } };
    },
  };
  const foreignFailureProvider = new ExecutionEngineDispatchProvider(engine, foreignFailureLedger);
  const foreignFailureReplayRejected = await foreignFailureProvider.dispatch(
    request, { idempotencyKey: "foreign-failure-key", outboxId: "foreign-failure-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID");
  assert(foreignFailureReplayRejected, "unbound same-provider failure was trusted during replay");
  const foreignFailureReconciliation = await foreignFailureProvider.lookupByIdempotencyKey("foreign-failure-key");
  assert(foreignFailureReconciliation.status === "UNKNOWN" &&
    foreignFailureReconciliation.reason === "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID",
    "unbound same-provider failure was exposed as a trusted failed outcome");

  let invalidEnvelopeCalls = 0;
  const invalidProvider = new ExecutionEngineDispatchProvider({
    async execute() {
      invalidEnvelopeCalls += 1;
      throw new Error("must not execute");
    },
  } as unknown as ExecutionEngine, new TestLedger());
  let rejected = false;
  try {
    await invalidProvider.dispatch({ ...request, approved: false }, { idempotencyKey: "invalid-key", outboxId: "outbox-invalid" });
  } catch {
    rejected = true;
  }
  assert(rejected && invalidEnvelopeCalls === 0,
    "unapproved execution envelope reached the execution engine");

  // A result from another request/capability (or malformed evidence)
  // cannot be persisted as this invocation's successful outcome.
  const misboundResultLedger = new TestLedger();
  let misboundResultExecutions = 0;
  const misboundResultProvider = new ExecutionEngineDispatchProvider({
    async execute(input: ExecutionRequest) {
      misboundResultExecutions += 1;
      return {
        id: "foreign-engine-result",
        requestId: "different-request-id",
        capability: input.capability,
        status: "COMPLETED",
        output: { secret: "must not be trusted" },
        evidenceIds: ["evidence-foreign"],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
    },
  } as unknown as ExecutionEngine, misboundResultLedger);
  const misboundResultRejected = await misboundResultProvider.dispatch(
    request, { idempotencyKey: "misbound-result-key", outboxId: "misbound-result-outbox" },
  ).then(() => false, (error) =>
    error instanceof Error && error.message === "EXECUTION_ENGINE_RESULT_BINDING_INVALID");
  assert(misboundResultRejected && misboundResultExecutions === 1,
    "a foreign execution result was acknowledged for this request");
  const misboundResultReconciliation = await misboundResultProvider.lookupByIdempotencyKey("misbound-result-key");
  assert(misboundResultReconciliation.status === "PROCESSING",
    "misbound engine result was persisted as a terminal outcome");

  const invalidEngineResults: readonly {
    readonly key: string;
    readonly result: (input: ExecutionRequest) => Record<string, unknown>;
  }[] = [
    {
      key: "wrong-capability-result",
      result: (input) => ({
        id: "result-wrong-capability",
        requestId: input.id,
        capability: "SHELL",
        status: "COMPLETED",
        evidenceIds: [],
      }),
    },
    {
      key: "malformed-evidence-result",
      result: (input) => ({
        id: "result-malformed-evidence",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        evidenceIds: ["evidence-valid", 42],
      }),
    },
    {
      key: "running-is-not-terminal",
      result: (input) => ({
        id: "result-still-running",
        requestId: input.id,
        capability: input.capability,
        status: "RUNNING",
        evidenceIds: [],
      }),
    },
    {
      key: "waiting-approval-is-not-terminal",
      result: (input) => ({
        id: "result-waiting-approval",
        requestId: input.id,
        capability: input.capability,
        status: "WAITING_APPROVAL",
        evidenceIds: [],
      }),
    },
    {
      key: "unknown-status-is-not-terminal",
      result: (input) => ({
        id: "result-unknown-status",
        requestId: input.id,
        capability: input.capability,
        status: "SUCCESS_MAYBE",
        evidenceIds: [],
      }),
    },
    {
      key: "malformed-failure-message",
      result: (input) => ({
        id: "result-malformed-failure",
        requestId: input.id,
        capability: input.capability,
        status: "FAILED",
        error: { trusted: false },
        evidenceIds: [],
      }),
    },
    {
      key: "duplicate-evidence-identifiers",
      result: (input) => ({
        id: "result-duplicate-evidence",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        evidenceIds: ["same-evidence", "same-evidence"],
      }),
    },
    {
      key: "missing-completion-timestamp",
      result: (input) => ({
        id: "result-missing-completion-time",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        evidenceIds: [],
        startedAt: "2026-12-01T10:00:00.000Z",
      }),
    },
    {
      key: "malformed-completion-timestamp",
      result: (input) => ({
        id: "result-invalid-completion-time",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        evidenceIds: [],
        startedAt: "2026-12-01T10:00:00.000Z",
        completedAt: "not-a-timestamp",
      }),
    },
    {
      key: "completion-before-start",
      result: (input) => ({
        id: "result-completion-before-start",
        requestId: input.id,
        capability: input.capability,
        status: "COMPLETED",
        evidenceIds: [],
        startedAt: "2026-12-01T10:01:00.000Z",
        completedAt: "2026-12-01T10:00:00.000Z",
      }),
    },
  ];
  for (const invalid of invalidEngineResults) {
    const invalidResultProvider = new ExecutionEngineDispatchProvider({
      async execute(input: ExecutionRequest) {
        return invalid.result(input) as unknown as Awaited<ReturnType<ExecutionEngine["execute"]>>;
      },
    } as unknown as ExecutionEngine, new TestLedger());
    const invalidResultRejected = await invalidResultProvider.dispatch(
      request, { idempotencyKey: invalid.key, outboxId: invalid.key + "-outbox" },
    ).then(() => false, (error) =>
      error instanceof Error && error.message === "EXECUTION_ENGINE_RESULT_BINDING_INVALID");
    assert(invalidResultRejected, `Malformed engine result was accepted: ${invalid.key}`);
    const invalidResultReconciliation = await invalidResultProvider.lookupByIdempotencyKey(invalid.key);
    assert(invalidResultReconciliation.status === "PROCESSING",
      `Malformed engine result was persisted as terminal: ${invalid.key}`);
  }

  // A crash after the side effect but before ledger completion leaves the
  // durable key IN_PROGRESS. A later worker must not execute it again.
  const crashLedger = new TestLedger();
  const crashRegistry = new ExecutionAdapterRegistry();
  let crashSideEffects = 0;
  crashRegistry.register({
    capability: "API",
    status: () => "AVAILABLE",
    canExecute: () => true,
    async execute(input) {
      crashSideEffects += 1;
      throw new Error("worker crashed after external side effect");
    },
  });
  const crashProvider = new ExecutionEngineDispatchProvider(new ExecutionEngine(crashRegistry), crashLedger);
  let crashObserved = false;
  try {
    await crashProvider.dispatch(request, { idempotencyKey: "crash-key", outboxId: "outbox-crash" });
  } catch {
    crashObserved = true;
  }
  assert(crashObserved && crashSideEffects === 1, "simulated ambiguous execution did not fail closed");
  let replayBlocked = false;
  try {
    await crashProvider.dispatch(request, { idempotencyKey: "crash-key", outboxId: "outbox-crash" });
  } catch {
    replayBlocked = true;
  }
  assert(replayBlocked && crashSideEffects === 1,
    "an IN_PROGRESS invocation was automatically replayed after an ambiguous crash");
  const crashReconciliation = await crashProvider.lookupByIdempotencyKey("crash-key");
  assert(crashReconciliation.status === "PROCESSING",
    "ambiguous in-progress execution was not exposed for reconciliation");

  const mismatch = await provider.dispatch(
    { ...request, input: { different: true } },
    { idempotencyKey: "tenant-key-1", outboxId: "outbox-1" },
  ).then(() => false, () => true);
  assert(mismatch, "same key with a different payload was not rejected");

  let failureExecutions = 0;
  const failedRegistry = new ExecutionAdapterRegistry();
  failedRegistry.register({
    capability: "API",
    status: () => "AVAILABLE",
    canExecute: () => true,
    async execute(input) {
      failureExecutions += 1;
      return {
        id: "engine-failed-1",
        requestId: input.id,
        capability: input.capability,
        status: "BLOCKED",
        error: "   ",
        evidenceIds: [],
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
      };
    },
  });
  const failedProvider = new ExecutionEngineDispatchProvider(new ExecutionEngine(failedRegistry), new TestLedger());
  const failed = await failedProvider.dispatch(request, { idempotencyKey: "failed-key", outboxId: "outbox-failed" });
  assert(failed.kind === "DEFINITIVE_FAILURE" &&
    failed.providerRequestId === "happy-execution:failed-key" &&
    failed.kind === "DEFINITIVE_FAILURE" &&
    failed.message === "Execution ended with status BLOCKED." && failureExecutions === 1,
    "non-completed engine result was not persisted with its stable provider request ID");
  const failedReplay = await failedProvider.dispatch(
    request, { idempotencyKey: "failed-key", outboxId: "outbox-failed" },
  );
  assert(failedReplay.kind === "DEFINITIVE_FAILURE" &&
    failedReplay.providerRequestId === failed.providerRequestId && failureExecutions === 1,
    "bound definitive failure was not safely replayed from the invocation ledger");
  const failedReconciliation = await failedProvider.lookupByIdempotencyKey("failed-key");
  assert(failedReconciliation.status === "FAILED" &&
    failedReconciliation.providerRequestId === failed.providerRequestId,
    "bound definitive failure was not safely exposed to provider reconciliation");

  console.log("Execution Engine dispatch provider contract tests: PASS");
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
