import assert from "node:assert/strict";
import { parseEcsWorkerEnvironment } from "./ecs-worker-runtime-environment";

const valid = {
  AWS_REGION: "ap-northeast-1",
  HAPPY_WORKER_BROKER_CHALLENGE_URL: "https://broker.example/challenge",
  HAPPY_WORKER_BROKER_CREDENTIAL_URL: "https://broker.example/credential",
  HAPPY_WORKER_BROKER_JWKS_URI: "https://broker.example/jwks",
  HAPPY_WORKER_IDENTITY_ISSUER: "https://issuer.example/",
  HAPPY_WORKER_IDENTITY_AUDIENCE: "happy-staging-worker",
  HAPPY_WORKER_ENVIRONMENT: "staging",
  HAPPY_WORKER_IDENTITY_SUBJECT: "happy-ecs-worker",
  HAPPY_WORKER_OWNER_ID: "owner-staging",
  HAPPY_WORKER_PROJECT_ID: "happy-base-staging",
  HAPPY_WORKER_CAPABILITIES: "DATABASE,VERIFY",
  HAPPY_WORKER_DATABASE_SECRET_ARN: "arn:aws:secretsmanager:ap-northeast-1:123456789012:secret:happy/staging/postgres-worker-AbCdEf",
  HAPPY_WORKER_DATABASE_ALLOWED_HOSTS: "db.example.internal,db-ro.example.internal",
  HAPPY_WORKER_DATABASE_LOGIN_ROLE: "happy_worker_dispatch",
  HAPPY_WORKER_OPERATION: "PENDING_DISPATCH",
  HAPPY_WORKER_MAX_TENANTS: "5",
  HAPPY_WORKER_POLL_INTERVAL_MS: "5000",
  HAPPY_WORKER_MAX_BATCHES: "10",
};

const parsed = parseEcsWorkerEnvironment(valid);
assert.equal(parsed.status, "CONFIGURED");
if (parsed.status === "CONFIGURED") {
  assert.equal(parsed.config.aws.region, "ap-northeast-1");
  assert.deepEqual(parsed.config.aws.broker.allowedOrigins, ["https://broker.example"]);
  assert.deepEqual(parsed.config.aws.identity.capabilities, ["DATABASE", "VERIFY"]);
  assert.deepEqual(parsed.config.aws.database.allowedDatabaseHosts, [
    "db.example.internal", "db-ro.example.internal",
  ]);
  assert.equal(parsed.config.maxTenants, 5);
  assert.equal(parsed.config.pollIntervalMs, 5_000);
  assert.equal(parsed.config.maxBatches, 10);
}

function denied(overrides: Record<string, string | undefined>, expectedReason?: string): void {
  const result = parseEcsWorkerEnvironment({ ...valid, ...overrides });
  assert.equal(result.status, "NOT_CONFIGURED");
  if (expectedReason && result.status === "NOT_CONFIGURED") {
    assert.equal(result.reason, expectedReason);
  }
}

denied({ HAPPY_WORKER_BROKER_CREDENTIAL_URL: "https://evil.example/credential" }, "BROKER_ENDPOINT_ORIGIN_MISMATCH");
denied({ HAPPY_WORKER_BROKER_JWKS_URI: "http://broker.example/jwks" }, "INVALID_HTTPS_ENDPOINT");
denied({ HAPPY_WORKER_IDENTITY_SUBJECT: "user:123" }, "INVALID_WORKER_IDENTITY_SUBJECT");
denied({ HAPPY_WORKER_CAPABILITIES: "DATABASE,DATABASE" }, "INVALID_WORKER_CAPABILITIES");
denied({ HAPPY_WORKER_CAPABILITIES: "DATABASE,ROOT" }, "INVALID_WORKER_CAPABILITIES");
denied({ HAPPY_WORKER_DATABASE_SECRET_ARN: "arn:aws:secretsmanager:ap-southeast-2:123456789012:secret:happy/staging/postgres-worker-AbCdEf" }, "DATABASE_SECRET_REGION_OR_ARN_INVALID");
denied({ HAPPY_WORKER_DATABASE_ALLOWED_HOSTS: "*.example.com" }, "INVALID_DATABASE_HOST_ALLOWLIST");
denied({ HAPPY_WORKER_DATABASE_LOGIN_ROLE: "service_role" }, "INVALID_DATABASE_LOGIN_ROLE");
denied({ HAPPY_WORKER_OPERATION: "RUN_ALL" }, "INVALID_WORKER_OPERATION");
denied({ HAPPY_WORKER_MAX_TENANTS: "21" }, "WORKER_INTEGER_SETTING_OUT_OF_RANGE");
denied({ HAPPY_WORKER_POLL_INTERVAL_MS: "0" }, "WORKER_INTEGER_SETTING_OUT_OF_RANGE");
denied({ HAPPY_WORKER_MAX_BATCHES: "1.5" }, "INVALID_WORKER_INTEGER_SETTING");
denied({ HAPPY_WORKER_IDENTITY_ISSUER: "https://issuer.example/path" }, "INVALID_WORKER_IDENTITY_ISSUER");
denied({ HAPPY_WORKER_DATABASE_ALLOWED_HOSTS: "db.example.internal,db.example.internal" }, "INVALID_DATABASE_HOST_ALLOWLIST");

const missing = { ...valid };
delete (missing as Record<string, string | undefined>).HAPPY_WORKER_DATABASE_SECRET_ARN;
denied({ HAPPY_WORKER_DATABASE_SECRET_ARN: undefined });

console.log("ECS worker runtime environment fail-closed tests passed.");
