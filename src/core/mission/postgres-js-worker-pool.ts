import postgres from "postgres";
import type {
  PgClientLike,
  PgPoolLike,
  PgQueryResult,
} from "../persistence/adapters/postgres-tenant-adapter";
import type {
  NodePostgresPoolOptions,
  ClosablePgPool,
} from "./aws-worker-postgres-pool";

interface PostgresJsReservedConnection {
  unsafe<Row extends Record<string, unknown>[]>(sql: string, parameters?: unknown[]): Promise<Row>;
  release(): void;
}

interface PostgresJsPool {
  reserve(): Promise<PostgresJsReservedConnection>;
  end(options?: { timeout?: number }): Promise<void>;
}

type PostgresJsFactory = (options: Record<string, unknown>) => PostgresJsPool;

/**
 * Adapts the dependency-free postgres.js driver to HAPPY's narrow PgPoolLike
 * contract. Each broker transaction owns one reserved connection, and TLS
 * certificate validation is mandatory.
 */
export class PostgresJsWorkerPool implements ClosablePgPool {
  private readonly sql: PostgresJsPool;
  private endPromise: Promise<void> | null = null;

  constructor(options: NodePostgresPoolOptions) {
    if (
      !options || options.ssl?.rejectUnauthorized !== true ||
      !options.ssl.ca.includes("-----BEGIN CERTIFICATE-----") ||
      !options.ssl.ca.includes("-----END CERTIFICATE-----")
    ) throw new TypeError("POSTGRES_JS_WORKER_TLS_CONFIGURATION_INVALID");

    const factory = postgres as unknown as PostgresJsFactory;
    this.sql = factory({
      host: options.host,
      port: options.port,
      database: options.database,
      username: options.user,
      password: options.password,
      ssl: { rejectUnauthorized: true, ca: options.ssl.ca },
      connect_timeout: Math.ceil(options.connectionTimeoutMillis / 1_000),
      idle_timeout: Math.ceil(options.idleTimeoutMillis / 1_000),
      max: options.max,
      connection: { application_name: options.application_name },
      onnotice: () => undefined,
    });
  }

  async connect(): Promise<PgClientLike> {
    if (this.endPromise) throw new Error("POSTGRES_JS_WORKER_POOL_CLOSED");
    const reserved = await this.sql.reserve();
    let released = false;
    return {
      query: async <Row = Record<string, unknown>>(
        sql: string,
        values?: readonly unknown[],
      ): Promise<PgQueryResult<Row>> => {
        if (released) throw new Error("POSTGRES_JS_WORKER_CONNECTION_RELEASED");
        const rows = await reserved.unsafe<Record<string, unknown>[]>(
          sql,
          values ? [...values] : [],
        );
        const count = (rows as unknown as { count?: number }).count;
        return {
          rows: rows as unknown as Row[],
          rowCount: typeof count === "number" ? count : rows.length,
        };
      },
      release: () => {
        if (released) return;
        released = true;
        reserved.release();
      },
    };
  }

  end(): Promise<void> {
    if (!this.endPromise) this.endPromise = this.sql.end({ timeout: 5 });
    return this.endPromise;
  }
}
