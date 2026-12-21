import { randomUUID } from "node:crypto";
import type { TenantScope } from "../state/types";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import type { WorkerTenantScope } from "./worker-database-broker";
import { createAiOnlyExecutionEngine } from "../execution/ai-only-worker-engine";
import { ExecutionEngineDispatchProvider } from "./execution-engine-dispatch-provider";
import { MissionOrchestrator } from "./orchestrator";
import type { AwsEcsPostgresWorkerRuntime } from "./aws-ecs-postgres-worker-runtime";
import { runHappyWorkerProcess, type OneDispatchWorker } from "./vercel-happy-worker-process";
import type { DurableWorkerLoopResult } from "./durable-worker-loop";

export interface AwsEcsPostgresHappyWorkerInput {
  readonly runtime: AwsEcsPostgresWorkerRuntime;
  readonly reconciliationProvider?: ProviderStatusReader;
  readonly leaseMilliseconds?: number;
}

export interface AwsEcsPostgresHappyWorker {
  readonly worker: OneDispatchWorker;
  close(): Promise<void>;
}

/**
 * Connects the verified AWS runtime to HAPPY's existing MissionOrchestrator.
 * The worker constructs its own AI-only engine. Callers cannot inject a wider
 * ExecutionEngine or arbitrary dispatch provider that could run non-AI work
 * under the database AI-only capability grant.
 */
export function createAwsEcsPostgresHappyWorker(
  input: AwsEcsPostgresHappyWorkerInput,
): AwsEcsPostgresHappyWorker {
  if (!input?.runtime?.tenantPersistence ||
      typeof input.runtime.dependencies?.createExecutionInvocationLedger !== "function") {
    throw new TypeError("AWS_ECS_HAPPY_WORKER_DEPENDENCIES_INVALID");
  }
  const leaseMilliseconds = input.leaseMilliseconds ?? 60_000;
  if (!Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 5_000 || leaseMilliseconds > 300_000) {
    throw new RangeError("Worker lease must be between 5,000 and 300,000 milliseconds.");
  }

  const dependencies = input.runtime.dependencies;
  const orchestrator = new MissionOrchestrator(dependencies);
  // Pin the actual executable adapter set at the worker composition boundary,
  // not merely in the SQL task-capability predicate.
  const executionEngine = createAiOnlyExecutionEngine();
  const resolveProvider = (scope: WorkerTenantScope) => {
    const provider = new ExecutionEngineDispatchProvider(
      executionEngine,
      dependencies.createExecutionInvocationLedger(scope),
    );
    return { provider, reconciliationProvider: input.reconciliationProvider ?? provider };
  };

  const worker = Object.freeze({
    async listAuthorizedTenantScopes() {
      const composition = await orchestrator.prepareWorkerRuntimeOperation("list_authorized_tenant_scopes");
      if (composition.status !== "COMPOSITION_AVAILABLE") return composition;
      if (!composition.broker.listAuthorizedTenantScopes) {
        return { status: "NOT_CONNECTED" as const, missing: "DATABASE_BROKER" as const };
      }
      return composition.broker.listAuthorizedTenantScopes();
    },

    async runOneRecoveredDispatch(scope: WorkerTenantScope) {
      // Check trusted worker identity before constructing a provider or opening
      // a tenant-scoped invocation ledger. Disconnected runtimes must be inert.
      const readiness = await orchestrator.prepareWorkerRuntimeOperation("list_recoverable_dispatches");
      if (readiness.status !== "COMPOSITION_AVAILABLE") return readiness;
      const dispatch = resolveProvider(scope);
      return orchestrator.runNextRecoveredWorkerDispatch({
        tenantScope: scope,
        leaseMilliseconds,
        provider: dispatch.provider,
      });
    },

    async runOneReadyTask(scope: WorkerTenantScope) {
      const readiness = await orchestrator.prepareWorkerRuntimeOperation("claim_task");
      if (readiness.status !== "COMPOSITION_AVAILABLE") return readiness;
      const tenantScope: TenantScope = {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        userId: scope.userId,
      };
      const dispatch = resolveProvider(scope);
      return orchestrator.runNextReadyMissionTaskDispatch({
        persistence: input.runtime.tenantPersistence,
        scope: tenantScope,
        tenantScope: scope,
        ownerId: randomUUID(),
        leaseMilliseconds,
        provider: dispatch.provider,
        ...(dispatch.reconciliationProvider ? { reconciliationProvider: dispatch.reconciliationProvider } : {}),
      });
    },

    async runOnePendingDispatch(scope: WorkerTenantScope) {
      const readiness = await orchestrator.prepareWorkerRuntimeOperation("claim_next_dispatch");
      if (readiness.status !== "COMPOSITION_AVAILABLE") return readiness;
      const dispatch = resolveProvider(scope);
      return orchestrator.runNextWorkerDispatch({
        tenantScope: scope,
        ownerId: randomUUID(),
        leaseMilliseconds,
        provider: dispatch.provider,
        ...(dispatch.reconciliationProvider ? { reconciliationProvider: dispatch.reconciliationProvider } : {}),
      });
    },
  });

  return Object.freeze({ worker, close: () => input.runtime.close() });
}

/**
 * Host process runner with graceful SIGTERM/SIGINT handling. The shared
 * bounded tenant-rotation/outbox-first polling loop is reused unchanged.
 * Pool shutdown runs in finally, including failure-limit and identity-denial
 * exits; an in-flight dispatch remains bounded by the configured lease/timeout.
 */
export async function runAwsEcsPostgresHappyWorkerProcess(input: {
  readonly worker: AwsEcsPostgresHappyWorker;
  readonly idleDelayMilliseconds?: number;
  readonly initialFailureBackoffMilliseconds?: number;
  readonly maximumFailureBackoffMilliseconds?: number;
  readonly maximumConsecutiveFailures?: number;
  readonly maximumTenantScopesPerPoll?: number;
}): Promise<DurableWorkerLoopResult> {
  const controller = new AbortController();
  const onSignal = () => controller.abort();
  process.once("SIGTERM", onSignal);
  process.once("SIGINT", onSignal);
  try {
    return await runHappyWorkerProcess({
      worker: input.worker.worker,
      signal: controller.signal,
      ...(input.idleDelayMilliseconds !== undefined ? { idleDelayMilliseconds: input.idleDelayMilliseconds } : {}),
      ...(input.initialFailureBackoffMilliseconds !== undefined ? { initialFailureBackoffMilliseconds: input.initialFailureBackoffMilliseconds } : {}),
      ...(input.maximumFailureBackoffMilliseconds !== undefined ? { maximumFailureBackoffMilliseconds: input.maximumFailureBackoffMilliseconds } : {}),
      ...(input.maximumConsecutiveFailures !== undefined ? { maximumConsecutiveFailures: input.maximumConsecutiveFailures } : {}),
      ...(input.maximumTenantScopesPerPoll !== undefined ? { maximumTenantScopesPerPoll: input.maximumTenantScopesPerPoll } : {}),
    });
  } finally {
    process.removeListener("SIGTERM", onSignal);
    process.removeListener("SIGINT", onSignal);
    await input.worker.close();
  }
}
