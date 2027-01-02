import assert from "node:assert/strict";

import { createVercelPostgresHappyWorker } from "./vercel-postgres-happy-worker";
import type { PgPoolLike } from "../persistence/adapters/postgres-tenant-adapter";
import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { IdempotentDispatchProvider } from "./durable-dispatch-worker-contract";

const provider: IdempotentDispatchProvider = {
  providerId: "test-provider",
  supportsIdempotencyKeys: true,
  async dispatch() {
    return {
      kind: "ACKNOWLEDGED",
      provider: "test-provider",
      providerRequestId: "request-1",
      response: {},
    };
  },
};

const runtime = {
  tokenReader: async () => "test-only-token",
  jwks: {
    issuer: "https://oidc.example.test",
    audience: "happy-worker",
    jwksUri: "https://oidc.example.test/.well-known/jwks.json",
    environment: "preview",
    expectedSubject: "owner/project/worker",
    expectedWorkloadClaims: {
      ownerId: "owner",
      projectId: "project",
      environment: "preview",
    },
    maxTokenLifetimeSeconds: 300,
    capabilities: ["CONTROL", "VERIFY"] as const,
  },
  database: {
    pool: {} as unknown as PgPoolLike,
    expectedLoginRole: "happy_worker_preview",
  },
};

const tenantPersistence = {} as unknown as AsyncTenantPersistenceAdapter;

assert.throws(
  () => createVercelPostgresHappyWorker({
    runtime,
    tenantPersistence,
    provider,
    leaseMilliseconds: 4_999,
  }),
  /Worker lease must be between/,
);

assert.throws(
  () => createVercelPostgresHappyWorker({ runtime, tenantPersistence }),
  /Supply exactly one of HAPPY ExecutionEngine or an external idempotent provider\./,
  "worker must fail closed when no dispatch provider is configured",
);

assert.throws(
  () => createVercelPostgresHappyWorker({
    runtime,
    tenantPersistence,
    executionEngine: {} as never,
    provider,
  }),
  /Supply exactly one of HAPPY ExecutionEngine or an external idempotent provider\./,
  "worker must reject ambiguous dual-provider configuration",
);

const worker = createVercelPostgresHappyWorker({
  runtime,
  tenantPersistence,
  provider,
});

assert.equal(typeof worker.runOneReadyTask, "function");
assert.equal(typeof worker.runOnePendingDispatch, "function");
assert.equal(typeof worker.listAuthorizedTenantScopes, "function",
  "worker must expose guarded PostgreSQL-backed tenant scope discovery");

console.log("Vercel PostgreSQL HAPPY worker entrypoint: PASS");
