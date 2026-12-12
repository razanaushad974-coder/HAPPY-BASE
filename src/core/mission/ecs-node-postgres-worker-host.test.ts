import assert from "node:assert/strict";
import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";
import type { WorkerIdentityResolution } from "./trusted-worker-identity";
import {
  runEcsNodePostgresWorkerHost,
  type EcsWorkerAwsRuntimePorts,
  type EcsWorkerPgPoolFactory,
} from "./ecs-node-postgres-worker-host";

async function main(): Promise<void> {
  let closed = 0;
  let poolCreated = 0;
  let secretReads = 0;
  let identityReads = 0;
  const unavailableAws: EcsWorkerAwsRuntimePorts = {
    identityProvider: {
      async getVerifiedWorkerIdentity() {
        identityReads += 1;
        return { status: "NOT_CONNECTED" };
      },
    },
    databaseSecretReader: { async readDatabaseUrl() { secretReads += 1; return null; } },
    close() { closed += 1; },
  };
  const unusedPoolFactory: EcsWorkerPgPoolFactory = {
    create() { poolCreated += 1; throw new Error("pool must not be created before identity and secret checks"); },
  };
  const provider: IdempotentDispatchProvider = {
    providerId: "ecs-host-test",
    supportsIdempotencyKeys: true,
    async dispatch() {
      return { kind: "ACKNOWLEDGED", provider: "ecs-host-test", providerRequestId: "unused", response: {} };
    },
  };
  const signals = { on() {}, off() {} };

  await assert.rejects(
    () => runEcsNodePostgresWorkerHost({
      aws: unavailableAws, poolFactory: unusedPoolFactory, expectedLoginRole: "postgres",
      signals, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
    }),
    /dedicated worker login/,
  );
  assert.equal(identityReads, 0, "invalid login configuration must fail before identity or secret access");
  assert.equal(secretReads, 0);
  assert.equal(closed, 1);

  await assert.rejects(
    () => runEcsNodePostgresWorkerHost({
      aws: unavailableAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_dispatch",
      signals,
      provider: { ...provider, supportsIdempotencyKeys: false } as unknown as IdempotentDispatchProvider,
      operation: "PENDING_DISPATCH", maxTenants: 1,
    }),
    /idempotent provider/,
  );
  assert.equal(secretReads, 0, "invalid provider must fail before secret access");
  assert.equal(closed, 2);

  const unavailable = await runEcsNodePostgresWorkerHost({
    aws: unavailableAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_staging_ai",
    signals, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
  });
  assert.deepEqual(unavailable, { status: "NOT_CONNECTED", reason: "WORKER_IDENTITY_UNAVAILABLE" });
  assert.equal(identityReads, 1);
  assert.equal(secretReads, 0, "missing trusted identity must prevent database secret reads");
  assert.equal(poolCreated, 0);
  assert.equal(closed, 3);

  let deniedClosed = 0;
  let deniedSecretReads = 0;
  const deniedAws: EcsWorkerAwsRuntimePorts = {
    identityProvider: { async getVerifiedWorkerIdentity() { return { status: "DENIED" }; } },
    databaseSecretReader: { async readDatabaseUrl() { deniedSecretReads += 1; return null; } },
    close() { deniedClosed += 1; },
  };
  const denied = await runEcsNodePostgresWorkerHost({
    aws: deniedAws, poolFactory: unusedPoolFactory, expectedLoginRole: "happy_worker_staging_ai",
    signals, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
  });
  assert.deepEqual(denied, { status: "DENIED", reason: "WORKER_IDENTITY_DENIED" });
  assert.equal(deniedSecretReads, 0, "denied identity must prevent database secret reads");
  assert.equal(deniedClosed, 1);

  let secondClosed = 0;
  let secondPoolClosed = 0;
  let connects = 0;
  let secretReadAfterPreflight = 0;
  let poolConfig: unknown;
  const pool: PgPoolLike & { end(): Promise<void> } = {
    async connect() { connects += 1; throw new Error("freshly denied identity must not open PostgreSQL"); },
    async end() { secondPoolClosed += 1; },
  };
  const verifiedThenUnavailable: EcsWorkerAwsRuntimePorts = {
    identityProvider: {
      async getVerifiedWorkerIdentity() {
        identityReads += 1;
        if (identityReads === 2) {
          return { status: "VERIFIED", identity: {} } as unknown as WorkerIdentityResolution;
        }
        return { status: "NOT_CONNECTED" };
      },
    },
    databaseSecretReader: {
      async readDatabaseUrl() {
        secretReadAfterPreflight += 1;
        return "postgresql://worker:secret@db.example:5432/happy?sslmode=verify-full";
      },
    },
    close() { secondClosed += 1; },
  };
  const poolFactory: EcsWorkerPgPoolFactory = {
    create(input) { poolConfig = input; return pool; },
  };
  const result = await runEcsNodePostgresWorkerHost({
    aws: verifiedThenUnavailable, poolFactory, expectedLoginRole: "happy_worker_staging_ai",
    signals, provider, operation: "PENDING_DISPATCH", maxTenants: 1,
  });
  assert.equal(result.status, "COMPLETED");
  if (result.status === "COMPLETED") {
    assert.equal(result.process.batch.status, "DENIED", "the scheduler must re-attest before its tenant scan");
  }
  assert.equal(secretReadAfterPreflight, 1, "the DB secret is read only after successful preflight");
  assert.equal((poolConfig as { max: number }).max, 1);
  assert.equal((poolConfig as { connectionTimeoutMillis: number }).connectionTimeoutMillis, 5_000);
  assert.equal(connects, 0, "a failed second attestation must not open PostgreSQL");
  assert.equal(secondPoolClosed, 1);
  assert.equal(secondClosed, 1);

  console.log("ECS Node PostgreSQL host identity-before-secret and dedicated-login tests passed.");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
