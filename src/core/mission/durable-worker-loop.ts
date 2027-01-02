import type { ApprovedTaskEnqueueResult, DurableDispatchPollResult, DurableRecoveryPollResult } from "./durable-dispatch-worker-contract";
import type { WorkerRuntimeComposition } from "./worker-runtime-composition";

export type DurableWorkerIteration =
  | DurableDispatchPollResult
  | DurableRecoveryPollResult
  | WorkerRuntimeComposition
  | ApprovedTaskEnqueueResult
  | { readonly status: "NO_READY_TASK" }
  | { readonly status: "NO_ELIGIBLE_AI_TASK" }
  | { readonly status: "RECOVERY_DISCOVERY_FAILED" }
  | { readonly status: "SCHEDULER_CANDIDATE_LIMIT_REACHED"; readonly candidatesAttempted: number; readonly candidatesAvailable: number }
  | { readonly status: "NOT_CONNECTED"; readonly missing: "TENANT_PERSISTENCE" }
  | { readonly status: "SCHEDULER_SCAN_LIMIT_REACHED"; readonly missionsScanned: number; readonly tasksScanned: number };

export interface DurableWorkerLoopOptions {
  /** One bounded worker iteration. It must use the dedicated worker runtime. */
  readonly runOne: () => Promise<DurableWorkerIteration>;
  readonly signal: AbortSignal;
  readonly idleDelayMilliseconds?: number;
  readonly initialFailureBackoffMilliseconds?: number;
  readonly maximumFailureBackoffMilliseconds?: number;
  readonly maximumConsecutiveFailures?: number;
  /** Injectable for deterministic tests and host-specific shutdown behavior. */
  readonly sleep?: (milliseconds: number, signal: AbortSignal) => Promise<void>;
}

export type DurableWorkerLoopResult =
  | {
      readonly status: "STOPPED";
      readonly reason: "ABORTED" | "IDENTITY_OR_DATABASE_NOT_CONNECTED" | "WORKER_IDENTITY_DENIED";
      readonly iterations: number;
      readonly consecutiveFailures: number;
    }
  | {
      readonly status: "STOPPED";
      readonly reason: "SCHEDULER_CANDIDATE_LIMIT_REACHED";
      readonly iterations: number;
      readonly consecutiveFailures: number;
      readonly candidatesAttempted: number;
      readonly candidatesAvailable: number;
    }
  | {
      readonly status: "STOPPED";
      readonly reason: "SCHEDULER_SCAN_LIMIT_REACHED";
      readonly iterations: number;
      readonly consecutiveFailures: number;
      readonly missionsScanned: number;
      readonly tasksScanned: number;
    }
  | {
      readonly status: "STOPPED";
      readonly reason: "FAILURE_LIMIT_REACHED";
      readonly iterations: number;
      readonly consecutiveFailures: number;
      readonly lastFailure: string;
    };

function defaultSleep(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || milliseconds <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };

    // Subscribe before arming the timer, then re-check. This closes the
    // abort-between-check-and-subscribe race that could otherwise delay
    // graceful shutdown by the full idle/backoff interval.
    signal.addEventListener("abort", finish, { once: true });
    const timer = setTimeout(finish, milliseconds);
    if (signal.aborted) finish();
  });
}

function positiveInteger(value: number, minimum: number, maximum: number): boolean {
  return Number.isSafeInteger(value) && value >= minimum && value <= maximum;
}

function hasValidCapacityEvidence(result: DurableWorkerIteration): boolean {
  if (result.status === "SCHEDULER_CANDIDATE_LIMIT_REACHED") {
    return positiveInteger(result.candidatesAttempted, 1, Number.MAX_SAFE_INTEGER) &&
      positiveInteger(result.candidatesAvailable, result.candidatesAttempted, Number.MAX_SAFE_INTEGER);
  }
  if (result.status === "SCHEDULER_SCAN_LIMIT_REACHED") {
    return positiveInteger(result.missionsScanned, 0, Number.MAX_SAFE_INTEGER) &&
      positiveInteger(result.tasksScanned, 0, Number.MAX_SAFE_INTEGER) &&
      (result.missionsScanned > 0 || result.tasksScanned > 0);
  }
  return true;
}

/**
 * Host-agnostic durable worker loop for a dedicated worker process.
 *
 * Each call to runOne remains a single fenced database iteration. This loop
 * supplies only bounded polling/backoff and AbortSignal shutdown; it does not
 * create credentials, choose tenants, retry provider side effects, or bypass
 * the outbox/idempotency/reconciliation contract.
 */
export async function runDurableWorkerLoop(
  options: DurableWorkerLoopOptions,
): Promise<DurableWorkerLoopResult> {
  // Validate the runtime boundary before dereferencing options. JavaScript callers
  // and untyped adapters can still pass null despite the TypeScript signature.
  const idleDelay = options?.idleDelayMilliseconds ?? 2_000;
  const initialBackoff = options?.initialFailureBackoffMilliseconds ?? 500;
  const maximumBackoff = options?.maximumFailureBackoffMilliseconds ?? 30_000;
  const maximumFailures = options?.maximumConsecutiveFailures ?? 8;
  const sleep = options?.sleep ?? defaultSleep;

  if (
    !options || typeof options.runOne !== "function" ||
    !options.signal || typeof options.signal.aborted !== "boolean" ||
    !positiveInteger(idleDelay, 0, 300_000) ||
    !positiveInteger(initialBackoff, 1, 300_000) ||
    !positiveInteger(maximumBackoff, initialBackoff, 300_000) ||
    !positiveInteger(maximumFailures, 1, 100) ||
    typeof sleep !== "function"
  ) {
    throw new TypeError("DURABLE_WORKER_LOOP_CONFIGURATION_INVALID");
  }

  let iterations = 0;
  let consecutiveFailures = 0;
  let lastFailure = "WORKER_ITERATION_FAILED";

  while (!options.signal.aborted) {
    let result: DurableWorkerIteration;
    try {
      result = await options.runOne();
      iterations += 1;
    } catch {
      iterations += 1;
      consecutiveFailures += 1;
      lastFailure = "WORKER_ITERATION_THROWN";
      if (consecutiveFailures >= maximumFailures) {
        return { status: "STOPPED", reason: "FAILURE_LIMIT_REACHED", iterations, consecutiveFailures, lastFailure };
      }
      const delay = Math.min(maximumBackoff, initialBackoff * (2 ** (consecutiveFailures - 1)));
      await sleep(delay, options.signal);
      continue;
    }

    // Treat an invalid runtime payload as a bounded worker failure. The
    // TypeScript contract cannot protect this process from malformed adapter
    // implementations or untyped JavaScript integrations at runtime.
    if (!result || typeof result !== "object" || typeof (result as { readonly status?: unknown }).status !== "string" ||
        !hasValidCapacityEvidence(result)) {
      consecutiveFailures += 1;
      lastFailure = "WORKER_ITERATION_RESULT_INVALID";
      if (consecutiveFailures >= maximumFailures) {
        return { status: "STOPPED", reason: "FAILURE_LIMIT_REACHED", iterations, consecutiveFailures, lastFailure };
      }
      const delay = Math.min(maximumBackoff, initialBackoff * (2 ** (consecutiveFailures - 1)));
      await sleep(delay, options.signal);
      continue;
    }

    if (result.status === "NOT_CONNECTED") {
      return { status: "STOPPED", reason: "IDENTITY_OR_DATABASE_NOT_CONNECTED", iterations, consecutiveFailures };
    }
    if (result.status === "SCHEDULER_CANDIDATE_LIMIT_REACHED") {
      return {
        status: "STOPPED",
        reason: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
        iterations,
        consecutiveFailures,
        candidatesAttempted: result.candidatesAttempted,
        candidatesAvailable: result.candidatesAvailable,
      };
    }
    if (result.status === "SCHEDULER_SCAN_LIMIT_REACHED") {
      return {
        status: "STOPPED",
        reason: "SCHEDULER_SCAN_LIMIT_REACHED",
        iterations,
        consecutiveFailures,
        missionsScanned: result.missionsScanned,
        tasksScanned: result.tasksScanned,
      };
    }
    if (result.status === "DENIED") {
      return { status: "STOPPED", reason: "WORKER_IDENTITY_DENIED", iterations, consecutiveFailures };
    }
    if (result.status === "NO_PENDING_DISPATCH" || result.status === "NO_READY_TASK" ||
        result.status === "NO_ELIGIBLE_AI_TASK" ||
        result.status === "NO_RECOVERABLE_DISPATCH" || result.status === "RECONCILIATION_REQUIRED") {
      consecutiveFailures = 0;
      await sleep(idleDelay, options.signal);
      continue;
    }
    if (result.status === "PROCESSED") {
      consecutiveFailures = 0;
      continue;
    }

    if (
      result.status === "CLAIM_FAILED" ||
      result.status === "LEASE_RENEWAL_FAILED" ||
      result.status === "OUTCOME_PERSISTENCE_FAILED" ||
      result.status === "RECOVERY_DISCOVERY_FAILED" ||
      result.status === "RECOVERY_CLAIM_FAILED" ||
      result.status === "RECOVERY_CONFIGURATION_INVALID" ||
      result.status === "RECOVERY_BUSY"
    ) {
      consecutiveFailures += 1;
      lastFailure = result.status;
      if (consecutiveFailures >= maximumFailures) {
        return { status: "STOPPED", reason: "FAILURE_LIMIT_REACHED", iterations, consecutiveFailures, lastFailure };
      }
      const delay = Math.min(maximumBackoff, initialBackoff * (2 ** (consecutiveFailures - 1)));
      await sleep(delay, options.signal);
      continue;
    }

    // COMPOSITION_AVAILABLE alone is not a dispatch result. Treat it as a
    // configuration/programming error rather than spinning on a false success.
    consecutiveFailures += 1;
    lastFailure = "WORKER_ITERATION_RETURNED_COMPOSITION_ONLY";
    if (consecutiveFailures >= maximumFailures) {
      return { status: "STOPPED", reason: "FAILURE_LIMIT_REACHED", iterations, consecutiveFailures, lastFailure };
    }
    const delay = Math.min(maximumBackoff, initialBackoff * (2 ** (consecutiveFailures - 1)));
    await sleep(delay, options.signal);
  }

  return { status: "STOPPED", reason: "ABORTED", iterations, consecutiveFailures };
}
