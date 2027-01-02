import type { ApprovedTaskEnqueueResult, DurableDispatchPollResult, DurableRecoveryPollResult } from "./durable-dispatch-worker-contract";
import type { WorkerRuntimeComposition } from "./worker-runtime-composition";
import { runDurableWorkerLoop, type DurableWorkerIteration, type DurableWorkerLoopOptions, type DurableWorkerLoopResult } from "./durable-worker-loop";
import type { WorkerTenantScope } from "./worker-database-broker";

export type WorkerTenantScopeSourceResult = readonly WorkerTenantScope[] | Extract<WorkerRuntimeComposition, { readonly status: "NOT_CONNECTED" | "DENIED" }>;

export interface WorkerTenantScopeSource {
  /**
   * Operator-controlled source of tenant work selectors for this worker
   * principal. It must not be populated from an HTTP/user request.
   * Each subsequent broker RPC independently re-checks the live tenant grant.
   */
  listAuthorizedTenantScopes(): Promise<WorkerTenantScopeSourceResult>;
}

export interface OneDispatchWorker extends Partial<WorkerTenantScopeSource> {
  /** Recovery is always checked before new PENDING work. */
  runOneRecoveredDispatch?(scope: WorkerTenantScope): Promise<WorkerRuntimeComposition | DurableRecoveryPollResult>;
  runOnePendingDispatch(scope: WorkerTenantScope): Promise<WorkerRuntimeComposition | DurableDispatchPollResult>;
  /** Finds and runs one dependency-ready durable mission task after outbox recovery is checked. */
  runOneReadyTask?(scope: WorkerTenantScope): Promise<WorkerRuntimeComposition | DurableDispatchPollResult | ApprovedTaskEnqueueResult | { status: "NO_READY_TASK" } | { status: "NO_ELIGIBLE_AI_TASK" } | { status: "NOT_CONNECTED"; missing: "TENANT_PERSISTENCE" } | { status: "SCHEDULER_SCAN_LIMIT_REACHED"; missionsScanned: number; tasksScanned: number } | { status: "SCHEDULER_CANDIDATE_LIMIT_REACHED"; candidatesAttempted: number; candidatesAvailable: number }>;
}

export interface HappyWorkerProcessOptions extends Omit<DurableWorkerLoopOptions, "runOne"> {
  readonly worker: OneDispatchWorker;
  readonly tenantScopes?: WorkerTenantScopeSource;
  readonly maximumTenantScopesPerPoll?: number;
}

function isTenantScopeArray(value: WorkerTenantScopeSourceResult): value is readonly WorkerTenantScope[] {
  return Array.isArray(value);
}

function validateTenantScopes(
  scopes: readonly WorkerTenantScope[],
  maximum: number,
): readonly WorkerTenantScope[] {
  if (!Array.isArray(scopes) || scopes.length > maximum) {
    throw new TypeError("WORKER_TENANT_SCOPE_SOURCE_INVALID");
  }
  const seen = new Set<string>();
  const copy: WorkerTenantScope[] = [];
  for (const scope of scopes) {
    if (
      !scope || typeof scope !== "object" ||
      typeof scope.workerPrincipalId !== "string" || !scope.workerPrincipalId.trim() ||
      typeof scope.organizationId !== "string" || !scope.organizationId.trim() ||
      typeof scope.workspaceId !== "string" || !scope.workspaceId.trim() ||
      typeof scope.userId !== "string" || !scope.userId.trim()
    ) {
      throw new TypeError("WORKER_TENANT_SCOPE_SOURCE_INVALID");
    }
    const key = [scope.workerPrincipalId, scope.organizationId, scope.workspaceId, scope.userId].join("\u0000");
    if (seen.has(key)) throw new TypeError("WORKER_TENANT_SCOPE_SOURCE_DUPLICATE");
    seen.add(key);
    copy.push(Object.freeze({
      workerPrincipalId: scope.workerPrincipalId,
      organizationId: scope.organizationId,
      workspaceId: scope.workspaceId,
      userId: scope.userId,
    }));
  }
  return Object.freeze(copy);
}

/**
 * Backward-compatible option type for existing Vercel deployments.
 */
export type VercelHappyWorkerProcessOptions = HappyWorkerProcessOptions;

/**
 * Runs the concrete one-shot worker as a long-lived,
 * host-controlled process. Tenant discovery is deliberately injected from an
 * operator-owned grant index; every tenant operation still passes through
 * the dedicated worker LOGIN role, live identity registry and tenant-grant
 * RPCs. Scopes are processed serially and bounded per poll.
 */
export function runHappyWorkerProcess(
  options: HappyWorkerProcessOptions,
): Promise<DurableWorkerLoopResult> {
  const tenantScopes = options.tenantScopes ?? options.worker;
  const listAuthorizedTenantScopes = tenantScopes.listAuthorizedTenantScopes;
  if (typeof listAuthorizedTenantScopes !== "function") {
    throw new TypeError("WORKER_TENANT_SCOPE_SOURCE_NOT_CONFIGURED");
  }
  const maximumScopes = options.maximumTenantScopesPerPoll ?? 200;
  if (!Number.isSafeInteger(maximumScopes) || maximumScopes < 1 || maximumScopes > 2_000) {
    throw new RangeError("maximumTenantScopesPerPoll must be between 1 and 2,000.");
  }

  // Rotate the first tenant on every completed dispatch so a continuously busy
  // early tenant cannot starve later authorized tenants across worker polls.
  let nextTenantScopeIndex = 0;

  return runDurableWorkerLoop({
    signal: options.signal,
    ...(options.idleDelayMilliseconds !== undefined ? { idleDelayMilliseconds: options.idleDelayMilliseconds } : {}),
    ...(options.initialFailureBackoffMilliseconds !== undefined ? { initialFailureBackoffMilliseconds: options.initialFailureBackoffMilliseconds } : {}),
    ...(options.maximumFailureBackoffMilliseconds !== undefined ? { maximumFailureBackoffMilliseconds: options.maximumFailureBackoffMilliseconds } : {}),
    ...(options.maximumConsecutiveFailures !== undefined ? { maximumConsecutiveFailures: options.maximumConsecutiveFailures } : {}),
    ...(options.sleep ? { sleep: options.sleep } : {}),
    runOne: async () => {
      const discovered = await listAuthorizedTenantScopes.call(tenantScopes);
      if (!isTenantScopeArray(discovered)) return discovered;
      const scopes = validateTenantScopes(discovered, maximumScopes);
      if (scopes.length === 0) return { status: "NO_PENDING_DISPATCH" };

      const startIndex = nextTenantScopeIndex % scopes.length;
      for (let offset = 0; offset < scopes.length; offset += 1) {
        const index = (startIndex + offset) % scopes.length;
        let recoveryResult: DurableRecoveryPollResult | WorkerRuntimeComposition | undefined;
        if (options.worker.runOneRecoveredDispatch) {
          recoveryResult = await options.worker.runOneRecoveredDispatch(scopes[index]);
          if (recoveryResult.status === "NOT_CONNECTED" || recoveryResult.status === "DENIED") return recoveryResult;
          if (recoveryResult.status === "PROCESSED" || recoveryResult.status === "RECOVERY_CLAIM_FAILED" ||
              recoveryResult.status === "RECOVERY_DISCOVERY_FAILED" ||
              recoveryResult.status === "RECOVERY_CONFIGURATION_INVALID" ||
              recoveryResult.status === "RECOVERY_BUSY") {
            nextTenantScopeIndex = (index + 1) % scopes.length;
            return recoveryResult;
          }
        }

        let result: DurableWorkerIteration | ApprovedTaskEnqueueResult | { status: "NO_READY_TASK" } | { status: "NO_ELIGIBLE_AI_TASK" } | { status: "SCHEDULER_CANDIDATE_LIMIT_REACHED"; candidatesAttempted: number; candidatesAvailable: number } | { status: "NOT_CONNECTED"; missing: "TENANT_PERSISTENCE" } | { status: "SCHEDULER_SCAN_LIMIT_REACHED"; missionsScanned: number; tasksScanned: number } =
          await options.worker.runOnePendingDispatch(scopes[index]);
        if (result.status === "NOT_CONNECTED" || result.status === "DENIED") return result;
        // Recovery runs before the pending queue. If it found a reconciliation-
        // only outbox, retain that signal but still allow unrelated PENDING work.
        if (result.status === "NO_PENDING_DISPATCH" && options.worker.runOneReadyTask) {
          result = await options.worker.runOneReadyTask(scopes[index]);
        }
        if (result.status === "NOT_CONNECTED" || result.status === "DENIED") return result;
        if (result.status !== "NO_PENDING_DISPATCH" && result.status !== "NO_READY_TASK") {
          nextTenantScopeIndex = (index + 1) % scopes.length;
          return result;
        }
        if (recoveryResult?.status === "RECONCILIATION_REQUIRED") {
          nextTenantScopeIndex = (index + 1) % scopes.length;
          return recoveryResult;
        }
      }

      // Rotate even on an idle pass: newly arriving work does not always wait
      // behind the same tenant if the grant list changes between polls.
      nextTenantScopeIndex = (startIndex + 1) % scopes.length;
      return { status: "NO_PENDING_DISPATCH" };
    },
  });
}

/** Backward-compatible entry point for Vercel-hosted workers. */
export const runVercelHappyWorkerProcess = runHappyWorkerProcess;
