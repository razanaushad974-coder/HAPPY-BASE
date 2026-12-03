import assert from "node:assert/strict";
import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import {
  runEcsNodePostgresWorkerHost,
  type EcsWorkerAwsRuntimePorts,
  type EcsWorkerPgPoolFactory,
} from "./ecs-node-postgres-worker-host";

async function main(): Promise<void> {
  let closed = 0;
  let poolCreated = 0;
  let secretReads = 0;
  const noSecretAws: EcsWorkerAwsRuntimePorts = {
    identityProvider: { async getVerifiedWorkerIdentity() { return { status: "NOT_CONNECTED" }; } },
    databaseSecretReader: { async readDatabaseUrl() { secretReads += 1; return null; } },
    close() { closed += 1; },
  };
  const unusedPoolFactory: EcsWorkerPgPoolFactory = {
    create() { poolCreated += 1; throw new Error("pool must not be created without a secret"); },
  };
  const provider: IdempotentDispatchProvider = {
    providerId: "ecs-host-test",
    supportsIdempotencyKeys: true,
    async dispatch() {
      return { kind: "ACKNOWLEDGED", provider: "ecs-host-test", providerRequestId: "unused", response: {} };
    },
  };
  // All six adapter operations exist, but are never invoked in this identity-denial test.
  const tenantPersistence = Object.fromEntries(
    ["get", "list", "create", "update", "delete", "transaction"].map((name) => [name, async () => {
      throw new Error("tenant persistence must not be used without verified workload identity");
    }]),
  ) as unknown as AsyncTenantPersistenceAdapter;
  const signals = { on() {}, off() {} };

  await assert.rejects(
    () => runEcsNodePostgresWorkerHost({
      aws: noSecretAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_dispatch",
      signals, tenantPersistence: {} as AsyncTenantPersistenceAdapter,
      provider, operation: "PENDING_DISPATCH", maxTenants: 1,
    }),
    /complete tenant persistence/,
  );
  assert.equal(secretReads, 0, "invalid persistence must be rejected before reading the database secret");
  assert.equal(closed, 1, "AWS clients must close when dependency validation fails");

  await assert.rejects(
    () => runEcsNodePostgresWorkerHost({
      aws: noSecretAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_dispatch",
      signals, tenantPersistence,
      provider: { ...provider, supportsIdempotencyKeys: false } as unknown as IdempotentDispatchProvider,
      operation: "PENDING_DISPATCH", maxTenants: 1,
    }),
    /idempotent provider/,
  );
  assert.equal(secretReads, 0, "a non-idempotent provider must be rejected before secret access");
  assert.equal(closed, 2, "AWS clients must close when provider validation fails");

  const missing = await runEcsNodePostgresWorkerHost({
    aws: noSecretAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_dispatch",
    signals, tenantPersistence, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
  });
  assert.deepEqual(missing, { status: "NOT_CONNECTED", reason: "DATABASE_SECRET_UNAVAILABLE" });
  assert.equal(poolCreated, 0);
  assert.equal(closed, 3);
  assert.equal(secretReads, 1);

  let secondClosed = 0;
  let secondPoolClosed = 0;
  let connects = 0;
  let poolConfig: unknown;
  const pool: PgPoolLike & { end(): Promise<void> } = {
    async connect() { connects += 1; throw new Error("unverified identity must not open PostgreSQL"); },
    async end() { secondPoolClosed += 1; },
  };
  const aws: EcsWorkerAwsRuntimePorts = {
    identityProvider: { async getVerifiedWorkerIdentity() { return { status: "NOT_CONNECTED" }; } },
    databaseSecretReader: {
      async readDatabaseUrl() {
        return "postgresql://worker:secret@db.example:5432/happy?sslmode=verify-full";
      },
    },
    close() { secondClosed += 1; },
  };
  const poolFactory: EcsWorkerPgPoolFactory = {
    create(input) { poolConfig = input; return pool; },
  };
  const result = await runEcsNodePostgresWorkerHost({
    aws, poolFactory, expectedLoginRole: "happy_worker_dispatch", signals,
    tenantPersistence, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
  });
  assert.equal(result.status, "COMPLETED");
  if (result.status === "COMPLETED") {
    assert.equal(result.process.batch.status, "DENIED");
  }
  assert.equal((poolConfig as { max: number }).max, 1);
  assert.equal((poolConfig as { connectionTimeoutMillis: number }).connectionTimeoutMillis, 5_000);
  assert.equal(connects, 0);
  assert.equal(secondPoolClosed, 1, "the bounded host must close the one-connection pool");
  assert.equal(secondClosed, 1, "the AWS SDK clients must close after the host returns");

  console.log("ECS Node PostgreSQL host composition fail-closed tests passed.");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
