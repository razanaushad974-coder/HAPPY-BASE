import assert from "node:assert/strict";
import {
  EcsWorkerDatabaseSecretReader,
  type SecretsManagerJsonClient,
} from "./ecs-worker-database-secret-reader";

async function main(): Promise<void> {
  const secretArn = "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:happy/staging/worker-db-AbCdEf";
  const databaseUrl = "postgresql://happy_worker_dispatch:encoded%2Fsecret@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?sslmode=require";
  const calls: Array<{ secretId: string }> = [];
  const client: SecretsManagerJsonClient = {
    async getSecretValue(input) {
      calls.push({ secretId: input.secretId });
      return { secretString: databaseUrl };
    },
  };

  const reader = new EcsWorkerDatabaseSecretReader(client, { secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"] });
  assert.equal(await reader.readDatabaseUrl(), databaseUrl);
  assert.deepEqual(calls, [{ secretId: secretArn }], "reader must request only the pinned ARN");

  const wrongArnReader = new EcsWorkerDatabaseSecretReader(client, {
    secretArn: "arn:aws:secretsmanager:ap-southeast-1:123456789012:secret:happy/staging/*",
    allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"],
  });
  assert.equal(await wrongArnReader.readDatabaseUrl(), null, "wildcard ARN must be rejected");
  assert.equal(calls.length, 1, "invalid configuration must not call Secrets Manager");

  const insecureClient: SecretsManagerJsonClient = {
    async getSecretValue() {
      return { secretString: "postgresql://user:password@db.example.test/postgres?sslmode=disable" };
    },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(insecureClient, { secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"] }).readDatabaseUrl(),
    null,
    "non-TLS PostgreSQL URL must be rejected",
  );

  const wrongHostClient: SecretsManagerJsonClient = {
    async getSecretValue() {
      return { secretString: "postgresql://user:password@attacker.example.test:6543/postgres?sslmode=require" };
    },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(wrongHostClient, {
      secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"],
    }).readDatabaseUrl(),
    null,
    "database hostname must match the exact environment allowlist",
  );

  const duplicateSslModeClient: SecretsManagerJsonClient = {
    async getSecretValue() {
      return { secretString: "postgresql://user:password@aws-0-ap-southeast-1.pooler.supabase.com:6543/postgres?sslmode=require&sslmode=disable" };
    },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(duplicateSslModeClient, {
      secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"],
    }).readDatabaseUrl(),
    null,
    "duplicate SSL mode parameters must be rejected",
  );

  const malformedClient: SecretsManagerJsonClient = {
    async getSecretValue() { return { secretString: "{not-a-database-url}" }; },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(malformedClient, { secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"] }).readDatabaseUrl(),
    null,
    "malformed payload must fail closed",
  );

  const deniedClient: SecretsManagerJsonClient = {
    async getSecretValue() { throw new Error("secret access denied"); },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(deniedClient, { secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"] }).readDatabaseUrl(),
    null,
    "access denial must fail closed",
  );

  const missingClient: SecretsManagerJsonClient = {
    async getSecretValue() { return { secretString: null }; },
  };
  assert.equal(
    await new EcsWorkerDatabaseSecretReader(missingClient, { secretArn, allowedDatabaseHosts: ["aws-0-ap-southeast-1.pooler.supabase.com"] }).readDatabaseUrl(),
    null,
    "missing secret must fail closed",
  );

  console.log("ECS worker database secret reader contract tests: PASS");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
