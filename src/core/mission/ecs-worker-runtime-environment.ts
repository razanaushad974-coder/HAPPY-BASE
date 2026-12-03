import type { EcsWorkerAwsRuntimeConfig } from "./ecs-worker-aws-runtime-composition";
import type { NodeWorkerOperation } from "./node-worker-scheduler";
import type { WorkerCapability } from "./trusted-worker-identity";

export interface EcsWorkerProcessConfig {
  readonly aws: EcsWorkerAwsRuntimeConfig;
  readonly expectedLoginRole: string;
  readonly operation: NodeWorkerOperation;
  readonly maxTenants: number;
  readonly pollIntervalMs: number;
  readonly maxBatches: number;
}

export type EcsWorkerEnvironmentResult =
  | { readonly status: "CONFIGURED"; readonly config: EcsWorkerProcessConfig }
  | { readonly status: "NOT_CONFIGURED"; readonly reason: string };

const CAPABILITIES = new Set<WorkerCapability>([
  "CODE", "FILE", "API", "BROWSER", "SHELL", "DATABASE", "AI",
  "DEPLOYMENT", "PUBLISH", "AUTOMATION", "DEPLOY", "CONTROL", "VERIFY",
]);

/**
 * Parse deployment-owned ECS environment values without reading ambient
 * process state. Missing, malformed, cross-region, wildcard, or over-broad
 * values fail closed; this function never supplies staging/prod defaults.
 */
export function parseEcsWorkerEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): EcsWorkerEnvironmentResult {
  try {
    const required = (name: string): string => {
      const value = env[name];
      if (typeof value !== "string" || !value.trim() || value !== value.trim()) {
        throw new Error(`MISSING_OR_INVALID_${name}`);
      }
      return value;
    };
    const region = required("AWS_REGION");
    if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) throw new Error("INVALID_AWS_REGION");

    const challengeUrl = required("HAPPY_WORKER_BROKER_CHALLENGE_URL");
    const credentialUrl = required("HAPPY_WORKER_BROKER_CREDENTIAL_URL");
    const jwksUri = required("HAPPY_WORKER_BROKER_JWKS_URI");
    const challenge = parseHttpsEndpoint(challengeUrl, "/challenge");
    const credential = parseHttpsEndpoint(credentialUrl, "/credential");
    const jwks = parseHttpsEndpoint(jwksUri, "/jwks");
    if (challenge.origin !== credential.origin || challenge.origin !== jwks.origin) {
      throw new Error("BROKER_ENDPOINT_ORIGIN_MISMATCH");
    }

    const issuer = required("HAPPY_WORKER_IDENTITY_ISSUER");
    const issuerUrl = parseHttpsEndpoint(issuer);
    if (issuerUrl.pathname !== "/" || issuerUrl.search || issuerUrl.hash) {
      throw new Error("INVALID_WORKER_IDENTITY_ISSUER");
    }
    const audience = required("HAPPY_WORKER_IDENTITY_AUDIENCE");
    const environment = required("HAPPY_WORKER_ENVIRONMENT");
    if (!/^[a-z][a-z0-9-]{1,31}$/.test(environment)) throw new Error("INVALID_WORKER_ENVIRONMENT");
    const expectedSubject = required("HAPPY_WORKER_IDENTITY_SUBJECT");
    if (expectedSubject.startsWith("user:") || !/^[A-Za-z0-9._:/-]{3,255}$/.test(expectedSubject)) {
      throw new Error("INVALID_WORKER_IDENTITY_SUBJECT");
    }
    const ownerId = required("HAPPY_WORKER_OWNER_ID");
    const projectId = required("HAPPY_WORKER_PROJECT_ID");
    if (!/^[A-Za-z0-9._:-]{1,128}$/.test(ownerId) || !/^[A-Za-z0-9._:-]{1,128}$/.test(projectId)) {
      throw new Error("INVALID_WORKER_OWNER_OR_PROJECT");
    }

    const capabilities = parseCapabilities(required("HAPPY_WORKER_CAPABILITIES"));
    const secretArn = required("HAPPY_WORKER_DATABASE_SECRET_ARN");
    const secretMatch = secretArn.match(/^arn:aws:secretsmanager:([a-z0-9-]+):(\d{12}):secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/);
    if (!secretMatch || secretMatch[1] !== region) throw new Error("DATABASE_SECRET_REGION_OR_ARN_INVALID");
    const allowedDatabaseHosts = required("HAPPY_WORKER_DATABASE_ALLOWED_HOSTS")
      .split(",").map((host) => host.trim().toLowerCase());
    if (allowedDatabaseHosts.length === 0 || allowedDatabaseHosts.some((host) =>
      !host || host !== host.trim() || !/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) ||
      host.includes("..") || host.includes("*")) ||
      new Set(allowedDatabaseHosts).size !== allowedDatabaseHosts.length) {
      throw new Error("INVALID_DATABASE_HOST_ALLOWLIST");
    }

    const expectedLoginRole = required("HAPPY_WORKER_DATABASE_LOGIN_ROLE");
    if (!/^happy_worker_[a-z0-9_]{1,60}$/.test(expectedLoginRole)) {
      throw new Error("INVALID_DATABASE_LOGIN_ROLE");
    }
    const operation = required("HAPPY_WORKER_OPERATION");
    if (operation !== "READY_TASK" && operation !== "PENDING_DISPATCH") {
      throw new Error("INVALID_WORKER_OPERATION");
    }
    const maxTenants = parseBoundedInteger(required("HAPPY_WORKER_MAX_TENANTS"), 1, 20);
    const pollIntervalMs = parseBoundedInteger(required("HAPPY_WORKER_POLL_INTERVAL_MS"), 1_000, 60_000);
    const maxBatches = parseBoundedInteger(required("HAPPY_WORKER_MAX_BATCHES"), 1, 100);

    return {
      status: "CONFIGURED",
      config: {
        aws: {
          region,
          broker: {
            challengeUrl,
            credentialUrl,
            allowedOrigins: [challenge.origin],
            requestTimeoutMs: 5_000,
          },
          identity: {
            issuer,
            audience,
            jwksUri,
            environment,
            expectedSubject,
            ownerId,
            projectId,
            capabilities,
            maxTokenLifetimeSeconds: 300,
          },
          database: {
            secretArn,
            allowedDatabaseHosts,
            requestTimeoutMs: 5_000,
          },
        },
        expectedLoginRole,
        operation,
        maxTenants,
        pollIntervalMs,
        maxBatches,
      },
    };
  } catch (error) {
    const reason = error instanceof Error && /^[A-Z0-9_]+$/.test(error.message)
      ? error.message
      : "WORKER_ENVIRONMENT_INVALID";
    return { status: "NOT_CONFIGURED", reason };
  }
}

function parseHttpsEndpoint(value: string, expectedPath?: string): URL {
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash ||
      url.search || (expectedPath !== undefined && url.pathname !== expectedPath) ||
      (expectedPath === undefined && url.pathname !== "/")) {
    throw new Error("INVALID_HTTPS_ENDPOINT");
  }
  return url;
}

function parseCapabilities(value: string): readonly WorkerCapability[] {
  const values = value.split(",").map((item) => item.trim());
  if (!values.length || values.some((item) => !item || !CAPABILITIES.has(item as WorkerCapability)) ||
      new Set(values).size !== values.length) {
    throw new Error("INVALID_WORKER_CAPABILITIES");
  }
  return Object.freeze(values as WorkerCapability[]);
}

function parseBoundedInteger(value: string, min: number, max: number): number {
  if (!/^(0|[1-9]\d*)$/.test(value)) throw new Error("INVALID_WORKER_INTEGER_SETTING");
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) {
    throw new Error("WORKER_INTEGER_SETTING_OUT_OF_RANGE");
  }
  return parsed;
}
