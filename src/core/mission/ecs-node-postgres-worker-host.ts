import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import type { ProviderStatusReader } from "./provider-dispatch-reconciliation";
import { runNodePostgresWorkerHost } from "./node-postgres-worker-host";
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
  | { readonly status: "NOT_CONNECTED"; readonly reason: "DATABASE_SECRET_UNAVAILABLE" }
  | { readonly status: "COMPLETED"; readonly process: NodeWorkerProcessResult };

/**
 * Final host composition seam: read the exact-ARN DB secret, construct a
 * single-connection pool, then invoke the existing bounded Node worker host.
 * The AWS runtime is injected so tests can prove fail-closed behavior without
 * contacting AWS or PostgreSQL. The pool factory must use the connection URL
 * as supplied (including its TLS mode) and must never log it.
 */
export async function runEcsNodePostgresWorkerHost(input: {
  readonly aws: EcsWorkerAwsRuntimePorts;
  readonly poolFactory: EcsWorkerPgPoolFactory;
  readonly expectedLoginRole: string;
  readonly signals: NodeWorkerSignalEmitter;
  readonly tenantPersistence: AsyncTenantPersistenceAdapter;
  readonly provider: IdempotentDispatchProvider;
  readonly reconciliationProvider?: ProviderStatusReader;
  readonly operation: NodeWorkerOperation;
  readonly maxTenants: number;
  readonly leaseMilliseconds?: number;
}): Promise<EcsNodePostgresWorkerHostResult> {
  if (!input || !input.aws || typeof input.aws.close !== "function" ||
      !input.aws.databaseSecretReader ||
      typeof input.aws.databaseSecretReader.readDatabaseUrl !== "function" ||
      !input.poolFactory || typeof input.poolFactory.create !== "function" ||
      !/^happy_worker_[a-z0-9_]{1,60}$/.test(input.expectedLoginRole) ||
      !Number.isSafeInteger(input.maxTenants) || input.maxTenants < 1 || input.maxTenants > 20 ||
      (input.leaseMilliseconds !== undefined &&
        (!Number.isSafeInteger(input.leaseMilliseconds) ||
         input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000))) {
    throw new TypeError("ECS Node worker host requires a trusted AWS runtime, dedicated worker LOGIN, bounded tenant count, and pool factory.");
  }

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
      !isTenantPersistenceAdapter(input.tenantPersistence) ||
      !isIdempotentDispatchProvider(input.provider) ||
      (input.reconciliationProvider !== undefined &&
        (!isProviderStatusReader(input.reconciliationProvider) ||
         input.reconciliationProvider.providerId !== input.provider.providerId)) ||
      !/^happy_worker_[a-z0-9_]{1,60}$/.test(input.expectedLoginRole) ||
      (input.operation !== "READY_TASK" && input.operation !== "PENDING_DISPATCH") ||
      !Number.isSafeInteger(input.maxTenants) || input.maxTenants < 1 || input.maxTenants > 20 ||
      (input.leaseMilliseconds !== undefined &&
        (!Number.isSafeInteger(input.leaseMilliseconds) ||
         input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000))
    ) {
      throw new TypeError("ECS worker startup requires complete tenant persistence, a verified idempotent provider, matching reconciliation, a trusted AWS runtime, and bounded worker settings.");
    }

  let pool: (PgPoolLike & NodeWorkerPoolLifecycle) | null = null;
  let poolEnded = false;
  try {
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
      tenantPersistence: input.tenantPersistence,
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

function isTenantPersistenceAdapter(value: unknown): value is AsyncTenantPersistenceAdapter {
  if (!value || typeof value !== "object") return false;
  const adapter = value as Record<string, unknown>;
  return ["get", "list", "create", "update", "delete", "transaction"]
    .every((method) => typeof adapter[method] === "function");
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
