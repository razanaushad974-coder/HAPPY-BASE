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

const stsEnvironment = {
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/0123456789abcdef0123456789abcdef",
};

function makeStsFetch(failCredentials = false): typeof fetch {
  return async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    if (url.startsWith("http://169.254.170.2/")) {
      if (failCredentials) throw new Error("ECS credentials unavailable");
      return new Response(JSON.stringify({
        AccessKeyId: "ASIAEXAMPLEACCESSKEY",
        SecretAccessKey: "example-secret-key",
        Token: "example-session-token",
        Expiration: "2030-01-01T00:00:00.000Z",
      }), { status: 200 });
    }
    const headers = new Headers(init?.headers);
    if (!headers.get("authorization")?.startsWith("AWS4-HMAC-SHA256 ")) {
      throw new Error("STS request was not SigV4 signed.");
    }
    if (!url.startsWith("https://sts.ap-southeast-2.amazonaws.com/")) {
      throw new Error("Unexpected STS endpoint.");
    }
    return new Response(
      "<GetCallerIdentityResponse><GetCallerIdentityResult><Arn>arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session</Arn><UserId>AROAXXXXXXXXXXXXXXXX:ecs-task-session</UserId><Account>388439401318</Account></GetCallerIdentityResult></GetCallerIdentityResponse>",
      { status: 200 },
    );
  };
}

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

  const runtime = await createAwsEcsPostgresWorkerRuntime(FakePool, config, {
    environment: stsEnvironment,
    fetcher: makeStsFetch(),
    now: () => new Date(now() * 1000),
  });
  if (poolCreated !== 1 || poolClosed !== 0) throw new Error("Expected one live verified pool.");
  const identity = await runtime.dependencies.identityProvider?.getVerifiedWorkerIdentity();
  if (identity?.status !== "VERIFIED") throw new Error("AWS runtime identity did not verify.");
  await runtime.close();
  await runtime.close();
  if (poolClosed !== 1) throw new Error("Runtime close was not idempotent.");

  const unavailableRuntime = await createAwsEcsPostgresWorkerRuntime(FakePool, config, {
    environment: stsEnvironment,
    fetcher: makeStsFetch(true),
    now: () => new Date(now() * 1000),
  });
  const denied = await unavailableRuntime.dependencies.identityProvider?.getVerifiedWorkerIdentity();
  if (denied?.status !== "DENIED") throw new Error("STS outage did not deny worker identity.");
  await unavailableRuntime.close();

  console.log("AWS ECS PostgreSQL worker runtime composition: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
