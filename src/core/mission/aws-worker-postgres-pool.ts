import type {
  PgClientLike,
  PgPoolLike,
} from "../persistence/adapters/postgres-tenant-adapter";

export interface AwsWorkerPostgresPoolConfig {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  /** Supavisor shared-pooler tenant identifier (Supabase project ref). */
  readonly poolerTenantId: string;
  /** Secret value injected by the deployment secret manager at runtime. */
  readonly password: string;
  /** PEM certificate authority for the PostgreSQL server certificate chain. */
  readonly tlsCaCertificate: string;
  readonly expectedLoginRole: string;
  readonly connectionTimeoutMillis?: number;
  readonly idleTimeoutMillis?: number;
  readonly maxConnections?: number;
}

export interface NodePostgresPoolOptions {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
  readonly ssl: { readonly rejectUnauthorized: true; readonly ca: string };
  readonly connectionTimeoutMillis: number;
  readonly idleTimeoutMillis: number;
  readonly max: number;
  readonly application_name: "happy-ecs-worker";
}

export interface ClosablePgPool extends PgPoolLike {
  end(): Promise<void>;
}

export interface NodePostgresPoolConstructor {
  new (options: NodePostgresPoolOptions): ClosablePgPool;
}

export type WorkerPoolStartupErrorCode =
  | "WORKER_POOL_CONFIGURATION_INVALID"
  | "WORKER_POOL_PRINCIPAL_MISMATCH"
  | "WORKER_POOL_STARTUP_FAILED";

export class WorkerPoolStartupError extends Error {
  constructor(readonly code: WorkerPoolStartupErrorCode) {
    super(code);
    this.name = "WorkerPoolStartupError";
  }
}

function validateConfig(config: AwsWorkerPostgresPoolConfig): void {
  if (
    !config || typeof config !== "object" ||
    typeof config.host !== "string" || !config.host.trim() ||
    !Number.isSafeInteger(config.port) || config.port < 1 || config.port > 65_535 ||
    typeof config.database !== "string" || !config.database.trim() ||
    typeof config.user !== "string" || !/^happy_worker_[a-z0-9_]{1,48}$/.test(config.user) ||
    typeof config.poolerTenantId !== "string" || !/^[a-z0-9]{20}$/.test(config.poolerTenantId) ||
    config.user === "happy_worker_dispatch" ||
    config.user !== config.expectedLoginRole ||
    typeof config.password !== "string" || config.password.length < 1 ||
    typeof config.tlsCaCertificate !== "string" ||
    !config.tlsCaCertificate.includes("-----BEGIN CERTIFICATE-----") ||
    !config.tlsCaCertificate.includes("-----END CERTIFICATE-----")
  ) throw new WorkerPoolStartupError("WORKER_POOL_CONFIGURATION_INVALID");

  const connectionTimeout = config.connectionTimeoutMillis ?? 5_000;
  const idleTimeout = config.idleTimeoutMillis ?? 10_000;
  const max = config.maxConnections ?? 4;
  if (
    !Number.isSafeInteger(connectionTimeout) || connectionTimeout < 250 || connectionTimeout > 30_000 ||
    !Number.isSafeInteger(idleTimeout) || idleTimeout < 1_000 || idleTimeout > 60_000 ||
    !Number.isSafeInteger(max) || max < 1 || max > 10
  ) throw new WorkerPoolStartupError("WORKER_POOL_CONFIGURATION_INVALID");
}

/**
 * Creates a TLS-verifying node-postgres pool and performs a read-only startup
 * principal probe before returning it. The caller supplies the actual pg.Pool
 * constructor (production wiring imports pg; tests inject a fake constructor).
 * No SSL downgrade or service-role fallback is available.
 */
export async function createVerifiedAwsWorkerPostgresPool(
  Pool: NodePostgresPoolConstructor,
  config: AwsWorkerPostgresPoolConfig,
): Promise<ClosablePgPool> {
  validateConfig(config);
  if (typeof Pool !== "function") throw new WorkerPoolStartupError("WORKER_POOL_CONFIGURATION_INVALID");

  const pool = new Pool({
    host: config.host,
    port: config.port,
    database: config.database,
    // Supavisor extracts the tenant ID from the username suffix. The actual
    // PostgreSQL session_user remains the dedicated LOGIN role without suffix.
    user: `${config.user}.${config.poolerTenantId}`,
    password: config.password,
    ssl: { rejectUnauthorized: true, ca: config.tlsCaCertificate },
    connectionTimeoutMillis: config.connectionTimeoutMillis ?? 5_000,
    idleTimeoutMillis: config.idleTimeoutMillis ?? 10_000,
    max: config.maxConnections ?? 4,
    application_name: "happy-ecs-worker",
  });

  let client: PgClientLike | null = null;
  try {
    client = await pool.connect();
    const result = await client.query<{ session_user: string; current_user: string }>(
      "select session_user::text as session_user, current_user::text as current_user",
    );
    const principal = result.rows[0];
    if (
      !principal ||
      principal.session_user !== config.expectedLoginRole ||
      principal.current_user !== config.expectedLoginRole
    ) throw new WorkerPoolStartupError("WORKER_POOL_PRINCIPAL_MISMATCH");
    return pool;
  } catch (error) {
    if (client) {
      client.release();
      client = null;
    }
    try { await pool.end(); } catch { /* Preserve the startup failure. */ }
    if (error instanceof WorkerPoolStartupError) throw error;
    throw new WorkerPoolStartupError("WORKER_POOL_STARTUP_FAILED");
  } finally {
    if (client) client.release();
  }
}
