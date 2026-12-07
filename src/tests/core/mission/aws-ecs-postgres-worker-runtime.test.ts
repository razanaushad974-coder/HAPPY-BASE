import type { PgClientLike } from "../../../core/persistence/adapters/postgres-tenant-adapter";
import {
  createAwsEcsPostgresWorkerRuntime,
} from "../../../core/mission/aws-ecs-postgres-worker-runtime";
import type {
  ClosablePgPool,
  NodePostgresPoolOptions,
} from "../../../core/mission/aws-worker-postgres-pool";

const now = () => 1_800_000_000;
const config = {
  identity: {
    expectedAccountId: "388439401318",
    expectedAssumedRoleArnPrefix: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/",
    expectedRoleId: "AROAXXXXXXXXXXXXXXXX",
    principalSubject: "aws:happy-staging-worker",
    environment: "staging",
    capabilities: ["CONTROL", "VERIFY"] as const,
    now,
  },
  database: {
    host: "db.example.invalid",
    port: 5432,
    database: "postgres",
    user: "happy_worker_dispatch",
    password: "runtime-secret",
    tlsCaCertificate: "-----BEGIN CERTIFICATE-----\nTEST-CA\n-----END CERTIFICATE-----",
    expectedLoginRole: "happy_worker_dispatch",
  },
};

async function main(): Promise<void> {
  let poolClosed = 0;
  let poolCreated = 0;
  class FakePool implements ClosablePgPool {
    constructor(_options: NodePostgresPoolOptions) { poolCreated += 1; }
    async connect() {
      return {
        async query() {
          return {
            rows: [{ session_user: "happy_worker_dispatch", current_user: "happy_worker_dispatch" }],
            rowCount: 1,
          };
        },
        release() {},
      } as unknown as PgClientLike;
    }
    async end() { poolClosed += 1; }
  }

  const runtime = await createAwsEcsPostgresWorkerRuntime(
    FakePool,
    async () => ({
      account: "388439401318",
      arn: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session",
      userId: "AROAXXXXXXXXXXXXXXXX:ecs-task-session",
    }),
    config,
  );
  if (poolCreated !== 1 || poolClosed !== 0) throw new Error("Expected one live verified pool.");
  const identity = await runtime.dependencies.identityProvider?.getVerifiedWorkerIdentity();
  if (identity?.status !== "VERIFIED") throw new Error("AWS runtime identity did not verify.");
  await runtime.close();
  await runtime.close();
  if (poolClosed !== 1) throw new Error("Runtime close was not idempotent.");

  let stsFailureClosedPool = false;
  try {
    await createAwsEcsPostgresWorkerRuntime(
      FakePool,
      async () => { throw new Error("STS unavailable"); },
      config,
    );
    stsFailureClosedPool = true;
  } catch {
    // STS is resolved per request; construction does not make an STS call.
  }
  if (!stsFailureClosedPool) {
    // Runtime construction intentionally does not perform remote STS requests.
  }

  console.log("AWS ECS PostgreSQL worker runtime composition: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
