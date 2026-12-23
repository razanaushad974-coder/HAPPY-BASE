import { randomUUID } from "node:crypto";

import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { ExecutionEngine } from "../execution/engine";
import { ExecutionEngineDispatchProvider } from "./execution-engine-dispatch-provider";
import type { TenantScope } from "../state/types";
import {
  runNextRecoveredDispatch,
  type IdempotentDispatchProvider,
} from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import type { WorkerTenantScope } from "./worker-database-broker";
import {
  createVercelPostgresWorkerRuntimeDependencies,
  type VercelPostgresWorkerRuntimeConfig,
} from "./vercel-postgres-worker-runtime";
import { MissionOrchestrator } from "./orchestrator";

/**
 * Server-only one-shot worker entrypoint for a dedicated Vercel deployment.
 *
 * The host supplies the official Vercel OIDC token reader, a real pg.Pool
 * authenticated as happy_worker_*, tenant persistence, and an idempotent
 * provider adapter. Each invocation receives a fresh server-generated owner
 * ID and performs at most one durable task/dispatch iteration. Scheduling,
 * concurrency limits, shutdown, and secret provisioning belong to the host.
 *
 * This factory does not provision a database role, deploy RPCs, or claim that
 * the supplied pool is live; the session provider verifies session_user and
 * current_user on every broker transaction.
 */
export function createVercelPostgresHappyWorker(input: {
  readonly runtime: VercelPostgresWorkerRuntimeConfig;
  readonly tenantPersistence: AsyncTenantPersistenceAdapter;
  readonly executionEngine?: ExecutionEngine;
  readonly provider?: IdempotentDispatchProvider;
  readonly reconciliationProvider?: ProviderStatusReader;
  readonly leaseMilliseconds?: number;
}) {
  if (!!input.executionEngine === !!input.provider) {
    throw new TypeError("Supply exactly one of HAPPY ExecutionEngine or an external idempotent provider.");
  }
  const leaseMilliseconds = input.leaseMilliseconds ?? 60_000;
  if (!Number.isSafeInteger(leaseMilliseconds) ||
      leaseMilliseconds < 5_000 || leaseMilliseconds > 300_000) {
    throw new RangeError("Worker lease must be between 5,000 and 300,000 milliseconds.");
  }

  const dependencies = createVercelPostgresWorkerRuntimeDependencies(input.runtime);
  const orchestrator = new MissionOrchestrator(dependencies);
  const resolveProvider = (workerScope: WorkerTenantScope) => {
    if (input.executionEngine) {
      const provider = new ExecutionEngineDispatchProvider(
        input.executionEngine,
        dependencies.createExecutionInvocationLedger(workerScope),
      );
      return { provider, reconciliationProvider: input.reconciliationProvider ?? provider };
    }
    return { provider: input.provider!, reconciliationProvider: input.reconciliationProvider };
  };

  return Object.freeze({
    /** Reads the session_user-derived, active CONTROL tenant grants via the guarded broker. */
    async listAuthorizedTenantScopes() {
      const composition = await orchestrator.prepareWorkerRuntimeOperation("list_authorized_tenant_scopes");
      if (composition.status !== "COMPOSITION_AVAILABLE") return composition;
      if (!composition.broker.listAuthorizedTenantScopes) {
        return { status: "NOT_CONNECTED" as const, missing: "DATABASE_BROKER" as const };
      }
      return composition.broker.listAuthorizedTenantScopes();
    },

    /** Finds and runs one dependency-ready task; database claim remains authoritative. */
    runOneReadyTask(workerScope: WorkerTenantScope) {
      const scope: TenantScope = {
        organizationId: workerScope.organizationId,
        workspaceId: workerScope.workspaceId,
        userId: workerScope.userId,
      };
      const dispatch = resolveProvider(workerScope);
      return orchestrator.runNextReadyMissionTaskDispatch({
        persistence: input.tenantPersistence,
        scope,
        tenantScope: workerScope,
        ownerId: randomUUID(),
        leaseMilliseconds,
        provider: dispatch.provider,
        ...(dispatch.reconciliationProvider
          ? { reconciliationProvider: dispatch.reconciliationProvider }
          : {}),
      });
    },

    /** Performs one Model B recovery poll; it never renews the original task lease. */
    async runOneRecoveredDispatch(workerScope: WorkerTenantScope) {
      const composition = await orchestrator.prepareWorkerRuntimeOperation("list_recoverable_dispatches");
      if (composition.status !== "COMPOSITION_AVAILABLE") return composition;
      const broker = composition.broker;
      if (!broker.listRecoverableDispatches || !broker.recoverDispatchAttempt ||
          !broker.markRecoveredProviderStartIntent || !broker.heartbeatRecoveredDispatchAttempt ||
          !broker.recordRecoveredDispatchOutcome) {
        return { status: "NOT_CONNECTED" as const, missing: "DATABASE_BROKER" as const };
      }
      const dispatch = resolveProvider(workerScope);
      return runNextRecoveredDispatch({
        broker: broker as Required<Pick<typeof broker,
          "listRecoverableDispatches" | "recoverDispatchAttempt" |
          "markRecoveredProviderStartIntent" | "heartbeatRecoveredDispatchAttempt" |
          "recordRecoveredDispatchOutcome">>,
        tenantScope: workerScope,
        leaseMilliseconds,
        identityProvider: dependencies.identityProvider!,
        provider: dispatch.provider,
      });
    },

    /** Claims at most one already-enqueued outbox item for this tenant. */
    runOnePendingDispatch(workerScope: WorkerTenantScope) {
      const dispatch = resolveProvider(workerScope);
      return orchestrator.runNextWorkerDispatch({
        tenantScope: workerScope,
        ownerId: randomUUID(),
        leaseMilliseconds,
        provider: dispatch.provider,
        ...(dispatch.reconciliationProvider
          ? { reconciliationProvider: dispatch.reconciliationProvider }
          : {}),
      });
    },
  });
}
