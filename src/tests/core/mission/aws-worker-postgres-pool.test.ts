import type { PgClientLike } from "../../../core/persistence/adapters/postgres-tenant-adapter";
import {
  createVerifiedAwsWorkerPostgresPool,
  type ClosablePgPool,
  type NodePostgresPoolOptions,
} from "../../../core/mission/aws-worker-postgres-pool";

const config = {
  host: "db.example.invalid",
  port: 5432,
  database: "postgres",
  user: "happy_worker_staging_ai",
  poolerTenantId: "kcbbfwtvkjepvtbmbrse",
  password: "runtime-secret",
  tlsCaCertificate: "-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----",
  expectedLoginRole: "happy_worker_staging_ai",
};

async function main(): Promise<void> {
  const capturedOptions: NodePostgresPoolOptions[] = [];
  let releases = 0;
  let ended = false;
  class GoodPool implements ClosablePgPool {
    constructor(value: NodePostgresPoolOptions) { capturedOptions.push(value); }
    async connect() {
      return {
        async query() {
          return { rows: [{ session_user: "happy_worker_staging_ai", current_user: "happy_worker_staging_ai" }], rowCount: 1 };
        },
        release() { releases += 1; },
      } as unknown as PgClientLike;
    }
    async end() { ended = true; }
  }

  const pool = await createVerifiedAwsWorkerPostgresPool(GoodPool, config);
  const options = capturedOptions[0];
  if (!pool || !options) throw new Error("Expected verified PostgreSQL pool.");
  if (options.ssl.rejectUnauthorized !== true || options.ssl.ca !== config.tlsCaCertificate) {
    throw new Error("TLS certificate verification was not enforced.");
  }
  if (options.user !== `${config.expectedLoginRole}.${config.poolerTenantId}` || releases !== 1 || ended) {
    throw new Error("Dedicated LOGIN probe did not complete correctly.");
  }

  let mismatchReleased = 0;
  let mismatchEnded = false;
  class WrongRolePool implements ClosablePgPool {
    constructor(_value: NodePostgresPoolOptions) {}
    async connect() {
      return {
        async query() {
          return { rows: [{ session_user: "postgres", current_user: "postgres" }], rowCount: 1 };
        },
        release() { mismatchReleased += 1; },
      } as unknown as PgClientLike;
    }
    async end() { mismatchEnded = true; }
  }
  let mismatchDenied = false;
  try {
    await createVerifiedAwsWorkerPostgresPool(WrongRolePool, config);
  } catch (error) {
    mismatchDenied = error instanceof Error && error.message === "WORKER_POOL_PRINCIPAL_MISMATCH";
  }
  if (!mismatchDenied || mismatchReleased !== 1 || !mismatchEnded) {
    throw new Error("Wrong database principal was not safely rejected and closed.");
  }

  let tlsConfigRejected = false;
  try {
    await createVerifiedAwsWorkerPostgresPool(GoodPool, { ...config, tlsCaCertificate: "" });
  } catch {
    tlsConfigRejected = true;
  }
  if (!tlsConfigRejected) throw new Error("Pool accepted missing TLS CA certificate.");

  let invalidTenantRejected = false;
  try {
    await createVerifiedAwsWorkerPostgresPool(GoodPool, { ...config, poolerTenantId: "wrong" });
  } catch {
    invalidTenantRejected = true;
  }
  if (!invalidTenantRejected) throw new Error("Pool accepted an invalid Supavisor tenant identifier.");

  let sharedRoleRejected = false;
  try {
    await createVerifiedAwsWorkerPostgresPool(GoodPool, { ...config, user: "service_role", expectedLoginRole: "service_role" });
  } catch {
    sharedRoleRejected = true;
  }
  if (!sharedRoleRejected) throw new Error("Pool accepted a shared service role.");

  let noLoginRoleRejected = false;
  try {
    await createVerifiedAwsWorkerPostgresPool(GoodPool, { ...config, user: "happy_worker_dispatch", expectedLoginRole: "happy_worker_dispatch" });
  } catch {
    noLoginRoleRejected = true;
  }
  if (!noLoginRoleRejected) throw new Error("Pool accepted the restricted NOLOGIN dispatch role as a LOGIN.");

  console.log("AWS worker PostgreSQL pool: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
