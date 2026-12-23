import { randomUUID } from "node:crypto";
import type { ExecutionEngine } from "../execution/engine";
import type { TenantScope } from "../state/types";
import { runNextRecoveredDispatch, type IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import type { WorkerTenantScope } from "./worker-database-broker";
import { ExecutionEngineDispatchProvider } from "./execution-engine-dispatch-provider";
import { MissionOrchestrator } from "./orchestrator";
import type { AwsEcsPostgresWorkerRuntime } from "./aws-ecs-postgres-worker-runtime";
import { runHappyWorkerProcess, type OneDispatchWorker } from "./vercel-happy-worker-process";
import type { DurableWorkerLoopResult } from "./durable-worker-loop";

export interface AwsEcsPostgresHappyWorkerInput {
  readonly runtime: AwsEcsPostgresWorkerRuntime;
  readonly executionEngine?: ExecutionEngine;
  readonly provider?: IdempotentDispatchProvider;
  readonly reconciliationProvider?: ProviderStatusReader;
  readonly leaseMilliseconds?: number;
}

export interface AwsEcsPostgresHappyWorker {
  readonly worker: OneDispatchWorker;
  close(): Promise<void>;
}

/**
 * Connects the verified AWS runtime to HAPPY's existing MissionOrchestrator.
 * Exactly one real ExecutionEngine or idempotent provider must be supplied;
 * this factory never installs a fake/default execution adapter.
 */
export function createAwsEcsPostgresHappyWorker(
  input: AwsEcsPostgresHappyWorkerInput,
): AwsEcsPostgresHappyWorker {
  if (!input?.runtime?.tenantPersistence || (!!input.executionEngine === !!input.provider)) {
    throw new TypeError("AWS_ECS_HAPPY_WORKER_DEPENDENCIES_INVALID");
  }
  const leaseMilliseconds = input.leaseMilliseconds ?? 60_000;
  if (!Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 5_000 || leaseMilliseconds > 300_000) {
    throw new RangeError("Worker lease must be between 5,000 and 300,000 milliseconds.");
  }

  const dependencies = input.runtime.dependencies;
  const orchestrator = new MissionOrchestrator(dependencies);
  const resolveProvider = (scope: WorkerTenantScope) => {
    if (input.executionEngine) {
      const provider = new ExecutionEngineDispatchProvider(
        input.executionEngine,
        dependencies.createExecutionInvocationLedger(scope),
      );
      return { provider, reconciliationProvider: input.reconciliationProvider ?? provider };
    }
    return { provider: input.provider!, reconciliationProvider: input.reconciliationProvider };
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


    /**
     * Checks Model B recovery before the pending queue. Recovery is fenced by
     * the dedicated worker broker and uses a one-time capability; it never
     * renews the original task lease or falls back to legacy dispatch.
     */
    async runOneRecoveredDispatch(scope: WorkerTenantScope) {
      const composition = await orchestrator.prepareWorkerRuntimeOperation("list_recoverable_dispatches");
      if (composition.status !== "COMPOSITION_AVAILABLE") return composition;
      const broker = composition.broker;
      if (!broker.listRecoverableDispatches || !broker.recoverDispatchAttempt ||
          !broker.markRecoveredProviderStartIntent || !broker.heartbeatRecoveredDispatchAttempt ||
          !broker.recordRecoveredDispatchOutcome) {
        return { status: "NOT_CONNECTED" as const, missing: "DATABASE_BROKER" as const };
      }
      const dispatch = resolveProvider(scope);
      const identityProvider = dependencies.identityProvider;
      if (!identityProvider) {
        return { status: "NOT_CONNECTED" as const, missing: "IDENTITY_PROVIDER" as const };
      }
      return runNextRecoveredDispatch({
        broker: broker as Required<Pick<typeof broker,
          "listRecoverableDispatches" | "recoverDispatchAttempt" |
          "markRecoveredProviderStartIntent" | "heartbeatRecoveredDispatchAttempt" |
          "recordRecoveredDispatchOutcome">>,
        tenantScope: scope,
        leaseMilliseconds,
        identityProvider,
        provider: dispatch.provider,
      });
    },

    runOneReadyTask(scope: WorkerTenantScope) {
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

    runOnePendingDispatch(scope: WorkerTenantScope) {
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
