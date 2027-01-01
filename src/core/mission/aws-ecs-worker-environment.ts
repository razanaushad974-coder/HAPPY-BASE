import type { AwsEcsPostgresWorkerRuntimeConfig } from "./aws-ecs-postgres-worker-runtime";

export interface AwsEcsWorkerEnvironment {
  readonly runtime: AwsEcsPostgresWorkerRuntimeConfig;
  readonly leaseMilliseconds: number;
  readonly idleDelayMilliseconds: number;
  readonly maximumTenantScopesPerPoll: number;
}

function required(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string {
  const value = environment[name];
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError("HAPPY_WORKER_CONFIGURATION_INVALID:" + name);
  }
  return value;
}

/** Reject deployment placeholders before any network client or worker is composed. */
function requiredSecret(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
): string {
  const value = required(environment, name);
  const normalized = value.trim();
  if (
    /^PENDING(?:_|$)/i.test(normalized) ||
    /^(?:CHANGE_ME|REPLACE_ME|TODO|CHANGEME)(?:_|$)/i.test(normalized) ||
    normalized === "REDACTED"
  ) {
    throw new TypeError("HAPPY_WORKER_SECRET_NOT_PROVISIONED:" + name);
  }
  return value;
}

function boundedInteger(
  environment: Readonly<Record<string, string | undefined>>,
  name: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number {
  const raw = environment[name];
  if (raw === undefined || raw === "") return fallback;
  if (!/^\d+$/.test(raw)) throw new TypeError("HAPPY_WORKER_CONFIGURATION_INVALID:" + name);
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < minimum || value > maximum) {
    throw new RangeError("HAPPY_WORKER_CONFIGURATION_INVALID:" + name);
  }
  return value;
}

/**
 * Loads a staging-only ECS worker profile. Execution capabilities are pinned
 * in code; no tenant/request environment variable can expand the worker's
 * authority. Secrets are read only from ECS-injected environment variables
 * and are never included in returned error messages.
 */
export function loadAwsEcsWorkerEnvironment(
  environment: Readonly<Record<string, string | undefined>> = process.env,
): AwsEcsWorkerEnvironment {
  const forbiddenAwsCredentials = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ];
  if (forbiddenAwsCredentials.some((name) => Boolean(environment[name]))) {
    throw new TypeError("HAPPY_WORKER_STATIC_AWS_CREDENTIALS_FORBIDDEN");
  }

  const region = required(environment, "AWS_REGION");
  if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) {
    throw new TypeError("HAPPY_WORKER_CONFIGURATION_INVALID:AWS_REGION");
  }
  const credentialsUri = required(environment, "AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
  if (!/^\/v2\/credentials\/[A-Za-z0-9_-]{16,256}$/.test(credentialsUri)) {
    throw new TypeError("HAPPY_WORKER_CONFIGURATION_INVALID:AWS_CONTAINER_CREDENTIALS_RELATIVE_URI");
  }

  const expectedAccountId = required(environment, "HAPPY_AWS_EXPECTED_ACCOUNT_ID");
  const expectedRoleArnPrefix = required(environment, "HAPPY_AWS_EXPECTED_ROLE_ARN_PREFIX");
  const expectedRoleId = required(environment, "HAPPY_AWS_EXPECTED_ROLE_ID");
  const principalSubject = required(environment, "HAPPY_WORKER_PRINCIPAL_SUBJECT");
  const workerEnvironment = required(environment, "HAPPY_WORKER_ENVIRONMENT");
  if (
    !/^\d{12}$/.test(expectedAccountId) ||
    !expectedRoleArnPrefix.startsWith("arn:aws:sts::" + expectedAccountId + ":assumed-role/") ||
    !expectedRoleArnPrefix.endsWith("/") ||
    !/^[A-Z0-9]{8,32}$/.test(expectedRoleId) ||
    !/^[a-zA-Z0-9:_-]{3,128}$/.test(principalSubject) ||
    workerEnvironment !== "staging"
  ) throw new TypeError("HAPPY_WORKER_STAGING_IDENTITY_CONFIGURATION_INVALID");

  const host = required(environment, "HAPPY_DB_HOST");
  if (!/^[a-z0-9.-]+$/.test(host) ||
      !(host.endsWith(".supabase.co") || host.endsWith(".pooler.supabase.com"))) {
    throw new TypeError("HAPPY_WORKER_CONFIGURATION_INVALID:HAPPY_DB_HOST");
  }
  const port = boundedInteger(environment, "HAPPY_DB_PORT", 5432, 5432, 5432);
  const database = required(environment, "HAPPY_DB_NAME");
  const user = required(environment, "HAPPY_DB_USER");
  const poolerTenantId = required(environment, "HAPPY_DB_POOLER_TENANT_ID");
  // This is the actual LOGIN identity. happy_worker_dispatch is deliberately NOLOGIN
  // and is only the inherited function-grant role; it must never be used to connect.
  if (database !== "postgres" || user !== "happy_worker_staging_ai") {
    throw new TypeError("HAPPY_WORKER_DEDICATED_DATABASE_LOGIN_REQUIRED");
  }
  if (!/^[a-z0-9]{20}$/.test(poolerTenantId)) {
    throw new TypeError("HAPPY_WORKER_POOLER_TENANT_ID_INVALID");
  }
  const password = requiredSecret(environment, "HAPPY_DB_PASSWORD");
  const tlsCaCertificate = requiredSecret(environment, "HAPPY_DB_TLS_CA_CERTIFICATE");
  if (
    !tlsCaCertificate.includes("-----BEGIN CERTIFICATE-----") ||
    !tlsCaCertificate.includes("-----END CERTIFICATE-----")
  ) throw new TypeError("HAPPY_WORKER_DATABASE_CA_CERTIFICATE_INVALID");

  const geminiApiKey = requiredSecret(environment, "GEMINI_API_KEY");

  return Object.freeze({
    runtime: Object.freeze({
      region,
      identity: Object.freeze({
        expectedAccountId,
        expectedAssumedRoleArnPrefix: expectedRoleArnPrefix,
        expectedRoleId,
        principalSubject,
        environment: workerEnvironment,
        capabilities: ["CONTROL", "VERIFY", "AI", "PERSIST"] as const,
      }),
      database: Object.freeze({
        host,
        port,
        database,
        user,
        poolerTenantId,
        password,
        tlsCaCertificate,
        expectedLoginRole: user,
        connectionTimeoutMillis: 5_000,
        idleTimeoutMillis: 10_000,
        maxConnections: 4,
      }),
    }),
    leaseMilliseconds: boundedInteger(environment, "HAPPY_WORKER_LEASE_MS", 60_000, 5_000, 300_000),
    idleDelayMilliseconds: boundedInteger(environment, "HAPPY_WORKER_IDLE_DELAY_MS", 2_000, 0, 300_000),
    maximumTenantScopesPerPoll: boundedInteger(environment, "HAPPY_WORKER_MAX_TENANT_SCOPES", 200, 1, 2_000),
  });
}
