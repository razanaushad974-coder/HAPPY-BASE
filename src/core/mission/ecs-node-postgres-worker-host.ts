import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import { runNodePostgresWorkerHost } from "./node-postgres-worker-host";
import { PostgresWorkerDatabaseSessionProvider } from "./postgres-worker-database-session";
import { PostgresWorkerTenantPersistenceAdapter } from "./postgres-worker-tenant-persistence-adapter";
import type { NodePostgresWorkerRuntimeConfig } from "./node-postgres-happy-worker";
import type { NodeWorkerOperation } from "./node-worker-scheduler";
import type {
  NodeWorkerPoolLifecycle,
  NodeWorkerProcessResult,
  NodeWorkerSignalEmitter,
} from "./node-worker-process";
import type { TrustedWorkerIdentityResolver } from "./durable-dispatch-worker-contract";

export interface EcsWorkerAwsRuntimePorts {
  readonly identityProvider: TrustedWorkerIdentityResolver;
  readonly databaseSecretReader: { readDatabaseUrl(): Promise<string | null> };
  close(): void;
}
export interface EcsWorkerPgPoolFactory {
  create(input: {
    readonly connectionString: string;
    readonly max: 1;
    readonly connectionTimeoutMillis: 5_000;
    readonly idleTimeoutMillis: 10_000;
  }): PgPoolLike & NodeWorkerPoolLifecycle;
}
export type EcsNodePostgresWorkerHostResult =
  | { readonly status: "NOT_CONNECTED"; readonly reason: "WORKER_IDENTITY_UNAVAILABLE" | "DATABASE_SECRET_UNAVAILABLE" }
  | { readonly status: "DENIED"; readonly reason: "WORKER_IDENTITY_DENIED" }
  | { readonly status: "COMPLETED"; readonly process: NodeWorkerProcessResult };

/**
 * Final host composition seam: read the exact-ARN DB secret, construct a
 * single-connection pool, then invoke the existing bounded Node worker host.
 * Startup validates the trusted identity, dedicated LOGIN, and provider contracts before
 * reading the database secret or opening PostgreSQL. It wires the fixed worker RPC
 * persistence adapter to the same bounded pool. The AWS runtime and pool
 * are closed on all exits, including failed dependency validation.
 */
export async function runEcsNodePostgresWorkerHost(input: {
  readonly aws: EcsWorkerAwsRuntimePorts;
  readonly poolFactory: EcsWorkerPgPoolFactory;
  readonly expectedLoginRole: string;
  readonly signals: NodeWorkerSignalEmitter;
  readonly provider: IdempotentDispatchProvider;
  readonly reconciliationProvider?: ProviderStatusReader;
  readonly operation: NodeWorkerOperation;
  readonly maxTenants: number;
  readonly leaseMilliseconds?: number;
}): Promise<EcsNodePostgresWorkerHostResult> {
  let pool: (PgPoolLike & NodeWorkerPoolLifecycle) | null = null;
  let poolEnded = false;
  try {
    if (
      !input || !input.aws || typeof input.aws.close !== "function" ||
      !input.aws.identityProvider ||
      typeof input.aws.identityProvider.getVerifiedWorkerIdentity !== "function" ||
      !input.aws.databaseSecretReader ||
      typeof input.aws.databaseSecretReader.readDatabaseUrl !== "function" ||
      !input.poolFactory || typeof input.poolFactory.create !== "function" ||
      !input.signals || typeof input.signals.on !== "function" || typeof input.signals.off !== "function" ||
      !isIdempotentDispatchProvider(input.provider) ||
      (input.reconciliationProvider !== undefined &&
        (!isProviderStatusReader(input.reconciliationProvider) ||
         input.reconciliationProvider.providerId !== input.provider.providerId)) ||
      !/^happy_worker_[a-z0-9_]{1,48}$/.test(input.expectedLoginRole) ||
      input.expectedLoginRole === "happy_worker_dispatch" ||
      (input.operation !== "READY_TASK" && input.operation !== "PENDING_DISPATCH") ||
      !Number.isSafeInteger(input.maxTenants) || input.maxTenants < 1 || input.maxTenants > 20 ||
      (input.leaseMilliseconds !== undefined &&
        (!Number.isSafeInteger(input.leaseMilliseconds) ||
         input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000))
    ) {
      throw new TypeError("ECS worker startup requires a trusted AWS runtime, dedicated worker login, idempotent provider, matching reconciliation, and bounded worker settings.");
    }

    // Attest the platform workload before touching the database credential.
    // The scheduler deliberately obtains a fresh attestation again before each
    // tenant-grant scan; this preflight only prevents unauthenticated secret access.
    let identityResolution;
    try {
      identityResolution = await input.aws.identityProvider.getVerifiedWorkerIdentity();
    } catch {
      identityResolution = { status: "DENIED" as const };
    }
    if (identityResolution.status !== "VERIFIED") {
      if (identityResolution.status === "NOT_CONNECTED") {
        return { status: "NOT_CONNECTED", reason: "WORKER_IDENTITY_UNAVAILABLE" };
      }
      return { status: "DENIED", reason: "WORKER_IDENTITY_DENIED" };
    }

    const connectionString = await input.aws.databaseSecretReader.readDatabaseUrl();
    if (typeof connectionString !== "string" || !connectionString.trim()) {
      return { status: "NOT_CONNECTED", reason: "DATABASE_SECRET_UNAVAILABLE" };
    }
    pool = input.poolFactory.create({
      connectionString,
      max: 1,
      connectionTimeoutMillis: 5_000,
      idleTimeoutMillis: 10_000,
    });
    if (!pool || typeof pool.connect !== "function" || typeof pool.end !== "function") {
      throw new TypeError("ECS PostgreSQL pool factory returned an invalid pool.");
    }

    const managedPool: PgPoolLike & NodeWorkerPoolLifecycle = {
      connect: () => pool!.connect(),
      async end() {
        if (poolEnded) return;
        poolEnded = true;
        await pool!.end();
      },
    };
    const workerSessions = new PostgresWorkerDatabaseSessionProvider(managedPool, {
      expectedLoginRole: input.expectedLoginRole,
      statementTimeoutMs: 15_000,
      idleTransactionTimeoutMs: 30_000,
    });
    const tenantPersistence = new PostgresWorkerTenantPersistenceAdapter(workerSessions);
    const runtime: NodePostgresWorkerRuntimeConfig & {
      readonly pool: PgPoolLike & NodeWorkerPoolLifecycle;
    } = {
      identityProvider: input.aws.identityProvider,
      pool: managedPool,
      expectedLoginRole: input.expectedLoginRole,
      statementTimeoutMs: 15_000,
      idleTransactionTimeoutMs: 30_000,
    };
    const process = await runNodePostgresWorkerHost({
      runtime,
      signals: input.signals,
      tenantPersistence,
      provider: input.provider,
      ...(input.reconciliationProvider ? { reconciliationProvider: input.reconciliationProvider } : {}),
      operation: input.operation,
      maxTenants: input.maxTenants,
      ...(input.leaseMilliseconds !== undefined ? { leaseMilliseconds: input.leaseMilliseconds } : {}),
    });
    return { status: "COMPLETED", process };
  } finally {
    if (pool && !poolEnded) {
      poolEnded = true;
      await pool.end();
    }
    if (input?.aws && typeof input.aws.close === "function") input.aws.close();
  }
}


function isIdempotentDispatchProvider(value: unknown): value is IdempotentDispatchProvider {
  if (!value || typeof value !== "object") return false;
  const provider = value as Record<string, unknown>;
  return typeof provider.providerId === "string" && provider.providerId.trim().length > 0 &&
    provider.supportsIdempotencyKeys === true && typeof provider.dispatch === "function";
}

function isProviderStatusReader(value: unknown): value is ProviderStatusReader {
  if (!value || typeof value !== "object") return false;
  const provider = value as Record<string, unknown>;
  return typeof provider.providerId === "string" && provider.providerId.trim().length > 0 &&
    provider.supportsIdempotencyKeys === true && typeof provider.lookupByIdempotencyKey === "function";
}
