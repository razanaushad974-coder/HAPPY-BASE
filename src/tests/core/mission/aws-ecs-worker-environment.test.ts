import assert from "node:assert/strict";
import { loadAwsEcsWorkerEnvironment } from "../../../core/mission/aws-ecs-worker-environment";

const validEnvironment: Record<string, string> = {
  AWS_REGION: "ap-southeast-2",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/0123456789abcdef",
  HAPPY_AWS_EXPECTED_ACCOUNT_ID: "388439401318",
  HAPPY_AWS_EXPECTED_ROLE_ARN_PREFIX: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/",
  HAPPY_AWS_EXPECTED_ROLE_ID: "AROAXXXXXXXXXXXXXXXX",
  HAPPY_WORKER_PRINCIPAL_SUBJECT: "aws:happy-staging-worker",
  HAPPY_WORKER_ENVIRONMENT: "staging",
  HAPPY_DB_HOST: "db.kcbbfwtvkjepvtbmbrse.supabase.co",
  HAPPY_DB_PORT: "5432",
  HAPPY_DB_NAME: "postgres",
  HAPPY_DB_USER: "happy_worker_staging_ai",
  HAPPY_DB_POOLER_TENANT_ID: "kcbbfwtvkjepvtbmbrse",
  HAPPY_DB_PASSWORD: "test-password-with-spaces ",
  HAPPY_DB_TLS_CA_CERTIFICATE: "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n",
  GEMINI_API_KEY: "test-gemini-api-key",
};

function rejected(environment: Record<string, string>): boolean {
  try {
    loadAwsEcsWorkerEnvironment(environment);
    return false;
  } catch {
    return true;
  }
}

const loaded = loadAwsEcsWorkerEnvironment(validEnvironment);
assert.equal(loaded.runtime.region, "ap-southeast-2");
assert.equal(loaded.runtime.identity.environment, "staging");
assert.deepEqual(loaded.runtime.identity.capabilities, ["CONTROL", "VERIFY", "AI", "PERSIST"]);
assert.equal(loaded.runtime.database.user, "happy_worker_staging_ai");
assert.equal(loaded.runtime.database.poolerTenantId, "kcbbfwtvkjepvtbmbrse");
assert.equal(loaded.runtime.database.expectedLoginRole, "happy_worker_staging_ai");
assert.equal(loaded.runtime.database.password, validEnvironment.HAPPY_DB_PASSWORD);
assert.equal(loaded.leaseMilliseconds, 60_000);
assert.equal(loaded.idleDelayMilliseconds, 2_000);
assert.equal(loaded.maximumTenantScopesPerPoll, 200);

assert.equal(rejected({ ...validEnvironment, HAPPY_WORKER_ENVIRONMENT: "production" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_USER: "service_role" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_USER: "happy_worker_dispatch" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_POOLER_TENANT_ID: "invalid" }), true);
assert.equal(rejected(Object.fromEntries(Object.entries(validEnvironment).filter(([key]) => key !== "HAPPY_DB_POOLER_TENANT_ID"))), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_PORT: "6543" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_HOST: "example.com" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_AWS_EXPECTED_ROLE_ID: "not-a-role-id" }), true);
assert.equal(rejected({ ...validEnvironment, GEMINI_API_KEY: "" }), true);
assert.equal(rejected({ ...validEnvironment, AWS_ACCESS_KEY_ID: "static-key" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_TLS_CA_CERTIFICATE: "not-a-certificate" }), true);

// Deployment placeholders must fail before the DB pool or AI provider is constructed.
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_PASSWORD: "PENDING_USER_SUPPLIED" }), true);
assert.equal(rejected({ ...validEnvironment, HAPPY_DB_TLS_CA_CERTIFICATE: "PENDING_USER_SUPPLIED" }), true);
assert.equal(rejected({ ...validEnvironment, GEMINI_API_KEY: "PENDING_USER_SUPPLIED" }), true);
assert.equal(rejected({ ...validEnvironment, GEMINI_API_KEY: "CHANGE_ME" }), true);

assert.equal(rejected({ ...validEnvironment, HAPPY_WORKER_LEASE_MS: "300001" }), true);

console.log("AWS ECS worker environment: PASS");
