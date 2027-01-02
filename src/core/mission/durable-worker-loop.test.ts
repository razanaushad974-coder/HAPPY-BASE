import assert from "node:assert/strict";

import { runDurableWorkerLoop } from "./durable-worker-loop";

async function main() {
  let nullOptionsError: unknown;
  try {
    await runDurableWorkerLoop(null as unknown as Parameters<typeof runDurableWorkerLoop>[0]);
  } catch (error) {
    nullOptionsError = error;
  }
  assert.ok(nullOptionsError instanceof TypeError);
  assert.equal((nullOptionsError as Error).message, "DURABLE_WORKER_LOOP_CONFIGURATION_INVALID",
    "null runtime configuration must fail with the documented validation error");

  const idleController = new AbortController();
  let idlePolls = 0;
  let idleSleeps = 0;
  const idleResult = await runDurableWorkerLoop({
    signal: idleController.signal,
    idleDelayMilliseconds: 25,
    runOne: async () => {
      idlePolls += 1;
      return { status: "NO_PENDING_DISPATCH" };
    },
    sleep: async (milliseconds, signal) => {
      assert.equal(milliseconds, 25, "idle polling must use the configured delay");
      assert.equal(signal.aborted, false);
      idleSleeps += 1;
      if (idleSleeps === 2) idleController.abort();
    },
  });
  assert.deepEqual(idleResult, {
    status: "STOPPED",
    reason: "ABORTED",
    iterations: 2,
    consecutiveFailures: 0,
  });
  assert.equal(idlePolls, 2, "worker must stop polling after graceful abort");

  // Exercise the real timer-backed sleep: an abort during a long idle
  // interval must wake the loop immediately rather than waiting for the timer.
  const realSleepController = new AbortController();
  const realSleepStartedAt = Date.now();
  const realSleepResult = await runDurableWorkerLoop({
    signal: realSleepController.signal,
    idleDelayMilliseconds: 60_000,
    runOne: async () => {
      setTimeout(() => realSleepController.abort(), 10);
      return { status: "NO_PENDING_DISPATCH" };
    },
  });
  assert.equal(realSleepResult.status, "STOPPED");
  if (realSleepResult.status === "STOPPED") assert.equal(realSleepResult.reason, "ABORTED");
  assert.ok(Date.now() - realSleepStartedAt < 2_000, "abort must interrupt the real idle timer promptly");

  const backoffController = new AbortController();
  const backoffs: number[] = [];
  let failures = 0;
  const backoffResult = await runDurableWorkerLoop({
    signal: backoffController.signal,
    initialFailureBackoffMilliseconds: 100,
    maximumFailureBackoffMilliseconds: 250,
    maximumConsecutiveFailures: 4,
    runOne: async () => {
      failures += 1;
      return { status: "CLAIM_FAILED" };
    },
    sleep: async (milliseconds) => { backoffs.push(milliseconds); },
  });
  assert.equal(backoffResult.status, "STOPPED");
  if (backoffResult.status === "STOPPED") {
    assert.equal(backoffResult.reason, "FAILURE_LIMIT_REACHED");
    assert.equal(backoffResult.consecutiveFailures, 4);
    assert.equal(backoffResult.lastFailure, "CLAIM_FAILED");
  }
  assert.deepEqual(backoffs, [100, 200, 250], "failure backoff must grow exponentially and remain capped");
  assert.equal(failures, 4, "worker must stop after the configured consecutive failure limit");

  const recoveryBackoffController = new AbortController();
  const recoveryBackoffs: number[] = [];
  const recoveryFailure = await runDurableWorkerLoop({
    signal: recoveryBackoffController.signal,
    initialFailureBackoffMilliseconds: 50,
    maximumFailureBackoffMilliseconds: 100,
    maximumConsecutiveFailures: 2,
    runOne: async () => ({ status: "RECOVERY_DISCOVERY_FAILED" }),
    sleep: async (milliseconds) => { recoveryBackoffs.push(milliseconds); },
  });
  assert.equal(recoveryFailure.status, "STOPPED");
  if (recoveryFailure.status === "STOPPED") {
    assert.equal(recoveryFailure.reason, "FAILURE_LIMIT_REACHED");
    assert.equal(recoveryFailure.lastFailure, "RECOVERY_DISCOVERY_FAILED");
    assert.equal(recoveryFailure.consecutiveFailures, 2);
  }
  assert.deepEqual(recoveryBackoffs, [50], "recovery discovery failures must use bounded exponential backoff");

  const malformedController = new AbortController();
  const malformed = await runDurableWorkerLoop({
    signal: malformedController.signal,
    maximumConsecutiveFailures: 1,
    runOne: async () => null as unknown as Awaited<ReturnType<NonNullable<Parameters<typeof runDurableWorkerLoop>[0]["runOne"]>>>,
    sleep: async () => { throw new Error("failure limit must stop before backoff"); },
  });
  assert.deepEqual(malformed, {
    status: "STOPPED",
    reason: "FAILURE_LIMIT_REACHED",
    iterations: 1,
    consecutiveFailures: 1,
    lastFailure: "WORKER_ITERATION_RESULT_INVALID",
  }, "malformed runtime adapter results must fail closed instead of crashing the worker process");

  const reconciliationController = new AbortController();
  let reconciliationPolls = 0;
  const reconciliation = await runDurableWorkerLoop({
    signal: reconciliationController.signal,
    runOne: async () => {
      reconciliationPolls += 1;
      return reconciliationPolls === 1
        ? { status: "RECONCILIATION_REQUIRED", outboxId: "outbox-ambiguous" }
        : { status: "NO_RECOVERABLE_DISPATCH" };
    },
    sleep: async (_milliseconds, signal) => {
      assert.equal(signal.aborted, false);
      if (reconciliationPolls === 2) reconciliationController.abort();
    },
  });
  assert.equal(reconciliation.status, "STOPPED");
  if (reconciliation.status === "STOPPED") {
    assert.equal(reconciliation.reason, "ABORTED");
    assert.equal(reconciliation.consecutiveFailures, 0);
  }
  assert.equal(reconciliationPolls, 2, "reconciliation-only records must not be replayed or counted as worker failures");

  const disconnectedController = new AbortController();
  let disconnectedSleeps = 0;
  const disconnected = await runDurableWorkerLoop({
    signal: disconnectedController.signal,
    runOne: async () => ({ status: "NOT_CONNECTED", missing: "DATABASE_BROKER" }),
    sleep: async () => { disconnectedSleeps += 1; },
  });
  assert.equal(disconnected.status, "STOPPED");
  if (disconnected.status === "STOPPED") {
    assert.equal(disconnected.reason, "IDENTITY_OR_DATABASE_NOT_CONNECTED");
  }
  assert.equal(disconnectedSleeps, 0, "disconnected worker must stop immediately, not retry without credentials");

  const deniedController = new AbortController();
  const denied = await runDurableWorkerLoop({
    signal: deniedController.signal,
    runOne: async () => ({ status: "DENIED", reason: "PRINCIPAL_NOT_AUTHORIZED" }),
    sleep: async () => { throw new Error("denied worker must not sleep or retry"); },
  });
  assert.equal(denied.status, "STOPPED");
  if (denied.status === "STOPPED") assert.equal(denied.reason, "WORKER_IDENTITY_DENIED");

  const capacityController = new AbortController();
  let capacitySleeps = 0;
  const capacity = await runDurableWorkerLoop({
    signal: capacityController.signal,
    runOne: async () => ({
      status: "SCHEDULER_SCAN_LIMIT_REACHED",
      missionsScanned: 200,
      tasksScanned: 1_000,
    }),
    sleep: async () => { capacitySleeps += 1; },
  });
  assert.deepEqual(capacity, {
    status: "STOPPED",
    reason: "SCHEDULER_SCAN_LIMIT_REACHED",
    iterations: 1,
    consecutiveFailures: 0,
    missionsScanned: 200,
    tasksScanned: 1_000,
  });
  assert.equal(capacitySleeps, 0, "truncated scheduler scans must stop immediately for operator action");

  const candidateLimitController = new AbortController();
  let candidateLimitSleeps = 0;
  const candidateLimit = await runDurableWorkerLoop({
    signal: candidateLimitController.signal,
    runOne: async () => ({
      status: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
      candidatesAttempted: 250,
      candidatesAvailable: 251,
    }),
    sleep: async () => { candidateLimitSleeps += 1; },
  });
  assert.deepEqual(candidateLimit, {
    status: "STOPPED",
    reason: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
    iterations: 1,
    consecutiveFailures: 0,
    candidatesAttempted: 250,
    candidatesAvailable: 251,
  }, "candidate truncation must stop with exact scheduler capacity evidence");
  assert.equal(candidateLimitSleeps, 0,
    "truncated candidate scans must stop immediately instead of idling or silently skipping candidates");

  const malformedCapacity = await runDurableWorkerLoop({
    signal: new AbortController().signal,
    maximumConsecutiveFailures: 1,
    runOne: async () => ({
      status: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
      candidatesAttempted: -1,
      candidatesAvailable: Number.NaN,
    }),
    sleep: async () => { throw new Error("invalid capacity evidence must stop at the failure limit"); },
  });
  assert.deepEqual(malformedCapacity, {
    status: "STOPPED",
    reason: "FAILURE_LIMIT_REACHED",
    iterations: 1,
    consecutiveFailures: 1,
    lastFailure: "WORKER_ITERATION_RESULT_INVALID",
  }, "malformed scheduler capacity evidence must fail closed rather than be trusted");

  const malformedScanCapacity = await runDurableWorkerLoop({
    signal: new AbortController().signal,
    maximumConsecutiveFailures: 1,
    runOne: async () => ({
      status: "SCHEDULER_SCAN_LIMIT_REACHED",
      missionsScanned: 0,
      tasksScanned: -4,
    }),
    sleep: async () => { throw new Error("invalid scan evidence must stop at the failure limit"); },
  });
  assert.deepEqual(malformedScanCapacity, {
    status: "STOPPED",
    reason: "FAILURE_LIMIT_REACHED",
    iterations: 1,
    consecutiveFailures: 1,
    lastFailure: "WORKER_ITERATION_RESULT_INVALID",
  }, "negative or empty scan-capacity evidence must not be surfaced as trusted scheduler telemetry");

  const processedController = new AbortController();
  let processed = 0;
  const processedResult = await runDurableWorkerLoop({
    signal: processedController.signal,
    runOne: async () => {
      processed += 1;
      return processed === 3
        ? { status: "NO_PENDING_DISPATCH" }
        : { status: "PROCESSED", outboxId: `outbox-${processed}`, result: { status: "RECORDED", outcome: "ACKNOWLEDGED" } };
    },
    sleep: async (_milliseconds, signal) => { assert.equal(signal.aborted, false); processedController.abort(); },
  });
  assert.equal(processedResult.status, "STOPPED");
  if (processedResult.status === "STOPPED") assert.equal(processedResult.reason, "ABORTED");
  assert.equal(processed, 3, "successful dispatches should continue until idle or shutdown");

  for (const recoveryStatus of ["RECOVERY_CONFIGURATION_INVALID", "RECOVERY_BUSY"] as const) {
    const recoveryStatusResult = await runDurableWorkerLoop({
      signal: new AbortController().signal,
      maximumConsecutiveFailures: 1,
      runOne: async () => ({ status: recoveryStatus, outboxId: "recovery-outbox" }),
      sleep: async () => { throw new Error("recovery failure limit must stop before backoff"); },
    });
    assert.deepEqual(recoveryStatusResult, {
      status: "STOPPED",
      reason: "FAILURE_LIMIT_REACHED",
      iterations: 1,
      consecutiveFailures: 1,
      lastFailure: recoveryStatus,
    }, `${recoveryStatus} must be surfaced as its actual bounded recovery failure`);
  }

  console.log("Durable worker loop tests: PASS");
}

void main();
