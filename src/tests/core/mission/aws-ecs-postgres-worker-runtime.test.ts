import type { PgClientLike } from "../../../core/persistence/adapters/postgres-tenant-adapter";
import { createAwsEcsPostgresWorkerRuntime } from "../../../core/mission/aws-ecs-postgres-worker-runtime";
import type { ClosablePgPool, NodePostgresPoolOptions } from "../../../core/mission/aws-worker-postgres-pool";

const now = () => 1_800_000_000;
const config = {
  region: "ap-southeast-2",
  identity: {
    expectedAccountId: "388439401318",
    expectedAssumedRoleArnPrefix: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/",
    expectedRoleId: "AROAXXXXXXXXXXXXXXXX",
    principalSubject: "aws:happy-staging-worker",
    environment: "staging",
    capabilities: ["CONTROL", "VERIFY", "PERSIST"] as const,
    now,
  },
  database: {
    host: "db.example.invalid",
    port: 5432,
    database: "postgres",
    user: "happy_worker_staging_ai",
    poolerTenantId: "kcbbfwtvkjepvtbmbrse",
    password: "runtime-secret",
    tlsCaCertificate: "-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----",
    expectedLoginRole: "happy_worker_staging_ai",
  },
};

const validIdentity = {
  account: "388439401318",
  arn: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session",
  userId: "AROAXXXXXXXXXXXXXXXX:ecs-task-session",
};

async function withEcsEnvironment<T>(failSts: boolean, operation: () => Promise<T>): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalRelativeUri = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  const forbidden = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_PROFILE", "AWS_SHARED_CREDENTIALS_FILE"];
  const originalForbidden = new Map(forbidden.map((key) => [key, process.env[key]]));
  process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = "/v2/credentials/0123456789abcdef0123456789abcdef";
  for (const key of forbidden) delete process.env[key];
  globalThis.fetch = async (input) => {
    if (String(input).startsWith("http://169.254.170.2/")) {
      return new Response(JSON.stringify({
        AccessKeyId: "ASIAEXAMPLEACCESSKEY",
        SecretAccessKey: "example-secret-key",
        Token: "example-session-token",
        Expiration: "2030-01-01T00:00:00.000Z",
      }), { status: 200 });
    }
    if (failSts) throw new Error("STS unavailable");
    return new Response(
      "<GetCallerIdentityResponse><Account>" + validIdentity.account +
      "</Account><Arn>" + validIdentity.arn +
      "</Arn><UserId>" + validIdentity.userId + "</UserId></GetCallerIdentityResponse>",
      { status: 200 },
    );
  };
  try {
    return await operation();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalRelativeUri === undefined) delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    else process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = originalRelativeUri;
    for (const [key, value] of originalForbidden) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function main(): Promise<void> {
  let poolClosed = 0;
  let poolCreated = 0;
  const getPoolClosed = () => poolClosed;
  const getPoolCreated = () => poolCreated;
  class FakePool implements ClosablePgPool {
    constructor(_options: NodePostgresPoolOptions) { poolCreated += 1; }
    async connect() {
      return {
        async query(sql: string) {
          if (sql.includes("session_user::text")) {
            return {
              rows: [{ session_user: "happy_worker_staging_ai", current_user: "happy_worker_staging_ai" }],
              rowCount: 1,
            };
          }
          if (sql.includes("happy_worker_get_tenant_record")) {
            return {
              rows: [{
                organization_id: "11111111-1111-4111-8111-111111111111",
                workspace_id: "22222222-2222-4222-8222-222222222222",
                user_id: "33333333-3333-4333-8333-333333333333",
                entity_type: "PROJECT",
                record_id: "runtime-check",
                version: 1,
                data: { title: "runtime persistence" },
                created_at: "2026-12-08T00:00:00.000Z",
                updated_at: "2026-12-08T00:00:00.000Z",
              }],
              rowCount: 1,
            };
          }
          return { rows: [], rowCount: 0 };
        },
        release() {},
      } as unknown as PgClientLike;
    }
    async end() { poolClosed += 1; }
  }

  await withEcsEnvironment(false, async () => {
    const runtime = await createAwsEcsPostgresWorkerRuntime(FakePool, config);
    if (poolCreated !== 1 || poolClosed !== 0) throw new Error("Expected one live verified pool.");
    if (!runtime.tenantPersistence) throw new Error("AWS runtime did not wire worker tenant persistence.");
    const persisted = await runtime.tenantPersistence.get({
      organizationId: "11111111-1111-4111-8111-111111111111",
      workspaceId: "22222222-2222-4222-8222-222222222222",
      userId: "33333333-3333-4333-8333-333333333333",
    }, "PROJECT", "runtime-check");
    if (persisted?.id !== "runtime-check" || persisted.version !== 1) {
      throw new Error("AWS tenant persistence did not use the verified worker database session.");
    }
    const identity = await runtime.dependencies.identityProvider?.getVerifiedWorkerIdentity();
    if (identity?.status !== "VERIFIED") throw new Error("AWS runtime identity did not verify.");
    await runtime.close();
    await runtime.close();
    if (getPoolClosed() !== 1) throw new Error("Runtime close was not idempotent.");
  });

  await withEcsEnvironment(true, async () => {
    let startupDenied = false;
    try {
      await createAwsEcsPostgresWorkerRuntime(FakePool, config);
    } catch (error) {
      startupDenied = error instanceof Error && error.message === "AWS_ECS_WORKER_IDENTITY_NOT_VERIFIED";
    }
    if (!startupDenied || getPoolCreated() !== 1 || getPoolClosed() !== 1) {
      throw new Error("STS outage did not stop startup before opening the database pool.");
    }
  });

  console.log("AWS ECS PostgreSQL worker runtime composition: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
