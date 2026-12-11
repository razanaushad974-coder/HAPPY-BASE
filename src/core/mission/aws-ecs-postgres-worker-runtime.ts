import {
  createEcsTaskRoleWorkerIdentityProvider,
  type AwsStsWorkerIdentityConfig,
} from "./aws-sts-worker-identity";
import {
  createVerifiedAwsWorkerPostgresPool,
  type AwsWorkerPostgresPoolConfig,
  type ClosablePgPool,
  type NodePostgresPoolConstructor,
} from "./aws-worker-postgres-pool";
import { PostgresJsWorkerPool } from "./postgres-js-worker-pool";
import { PostgresWorkerDatabaseBroker } from "./postgres-worker-database-broker";
import { PostgresWorkerDatabaseSessionProvider } from "./postgres-worker-database-session";
import { PostgresWorkerTenantPersistenceAdapter } from "./postgres-worker-tenant-persistence-adapter";
import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import { PostgresExecutionInvocationLedger } from "./postgres-execution-invocation-ledger";
import type { WorkerTenantScope } from "./worker-database-broker";
import type { ExecutionInvocationLedger } from "./execution-engine-dispatch-provider";
import { PostgresWorkerPrincipalRegistry } from "./postgres-worker-principal-registry";
import type { WorkerRuntimeCompositionDependencies } from "./worker-runtime-composition";

/**
 * AWS ECS worker runtime composition. The STS callback must be a server-owned
 * SigV4 GetCallerIdentity operation using ECS task-role credentials; never
 * accept an identity payload or callback from a request, queue message, or
 * tenant-controlled configuration.
 */
export interface AwsEcsPostgresWorkerRuntimeConfig {
  readonly region: string;
  readonly identity: AwsStsWorkerIdentityConfig;
  readonly database: AwsWorkerPostgresPoolConfig;
}

export interface AwsEcsPostgresWorkerRuntime {
  readonly dependencies: WorkerRuntimeCompositionDependencies & {
    readonly createExecutionInvocationLedger: (scope: WorkerTenantScope) => ExecutionInvocationLedger;
  };
  readonly pool: ClosablePgPool;
  /** Uses the same verified dedicated-LOGIN sessions as the broker and ledger. */
  readonly tenantPersistence: AsyncTenantPersistenceAdapter;
  close(): Promise<void>;
}

/**
 * Builds a fail-closed AWS worker runtime using a task-role STS identity
 * resolver and a PostgreSQL pool whose TLS and LOGIN principal are checked
 * before the runtime is exposed to the worker process.
 */
export async function createAwsEcsPostgresWorkerRuntime(
  Pool: NodePostgresPoolConstructor,
  config: AwsEcsPostgresWorkerRuntimeConfig,
): Promise<AwsEcsPostgresWorkerRuntime> {
  if (!config || typeof config !== "object") {
    throw new TypeError("AWS_ECS_WORKER_RUNTIME_CONFIGURATION_INVALID");
  }
  const identity = createEcsTaskRoleWorkerIdentityProvider(config.region, config.identity);
  const startupIdentity = await identity.identityProvider.getVerifiedWorkerIdentity();
  if (startupIdentity.status !== "VERIFIED") throw new Error("AWS_ECS_WORKER_IDENTITY_NOT_VERIFIED");
  const pool = await createVerifiedAwsWorkerPostgresPool(Pool, config.database);
  try {
    const sessions = new PostgresWorkerDatabaseSessionProvider(pool, {
      expectedLoginRole: config.database.expectedLoginRole,
    });
    const dependencies = Object.freeze({
      identityProvider: identity.identityProvider,
      principalRegistry: new PostgresWorkerPrincipalRegistry(sessions),
      databaseBroker: new PostgresWorkerDatabaseBroker(sessions),
      createExecutionInvocationLedger: (scope: WorkerTenantScope) =>
        new PostgresExecutionInvocationLedger(sessions, scope),
    });
    let closed = false;
    return Object.freeze({
      dependencies,
      pool,
      tenantPersistence: new PostgresWorkerTenantPersistenceAdapter(sessions),
      close: async () => {
        if (closed) return;
        closed = true;
        await pool.end();
      },
    });
  } catch (error) {
    try { await pool.end(); } catch { /* Preserve composition failure. */ }
    throw error;
  }
}

/** Production constructor: uses the pinned postgres.js dependency and ECS task-role SigV4 identity source. */
export function createProductionAwsEcsPostgresWorkerRuntime(
  config: AwsEcsPostgresWorkerRuntimeConfig,
): Promise<AwsEcsPostgresWorkerRuntime> {
  return createAwsEcsPostgresWorkerRuntime(PostgresJsWorkerPool, config);
}
