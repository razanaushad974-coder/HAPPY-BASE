import { defaultProvider } from "@aws-sdk/credential-provider-node";
import { Hash } from "@smithy/hash-node";
import { HttpRequest } from "@smithy/protocol-http";
import { SignatureV4 } from "@smithy/signature-v4";
import type { SourceData } from "@smithy/types";

class Sha256 extends Hash {
  constructor(secret?: SourceData) {
    super("sha256", secret);
  }
}
import type { AwsIamSignedJsonClient } from "./ecs-broker-worker-credential-source";

/**
 * Production SigV4 transport for API Gateway endpoints protected by AWS_IAM.
 * It intentionally accepts only the ECS task-role credential endpoint and
 * rejects static/shared-profile credentials so the execution role or a
 * developer workstation cannot silently become the workload identity.
 */
export interface EcsSigV4JsonClientConfig {
  readonly region: string;
  readonly allowedBrokerOrigins: readonly string[];
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
}

export function hasEcsTaskRoleCredentialEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const relativeUri = env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  return typeof relativeUri === "string" &&
    /^\/v2\/credentials\/[A-Za-z0-9_-]+$/.test(relativeUri) &&
    !env.AWS_ACCESS_KEY_ID &&
    !env.AWS_SECRET_ACCESS_KEY &&
    !env.AWS_SESSION_TOKEN &&
    !env.AWS_PROFILE &&
    !env.AWS_DEFAULT_PROFILE &&
    !env.AWS_SHARED_CREDENTIALS_FILE &&
    !env.AWS_CONFIG_FILE &&
    !env.AWS_WEB_IDENTITY_TOKEN_FILE &&
    !env.AWS_ROLE_ARN &&
    !env.AWS_CONTAINER_CREDENTIALS_FULL_URI &&
    !env.AWS_SDK_LOAD_CONFIG &&
    env.AWS_EC2_METADATA_DISABLED === "true";
}

export class EcsSigV4JsonClient implements AwsIamSignedJsonClient {
  private readonly signer: SignatureV4;

  constructor(
    private readonly config: EcsSigV4JsonClientConfig,
    env: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    if (!hasEcsTaskRoleCredentialEnvironment(env)) {
      throw new Error("ECS_TASK_ROLE_CREDENTIAL_ENVIRONMENT_REQUIRED");
    }
    if (!isValidConfig(config)) {
      throw new Error("INVALID_ECS_SIGV4_CLIENT_CONFIG");
    }
    this.signer = new SignatureV4({
      credentials: defaultProvider(),
      region: config.region,
      service: "execute-api",
      sha256: Sha256,
    });
  }

  async postJson(input: {
    readonly url: string;
    readonly body: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<{ readonly status: number; readonly body: unknown }> {
    if (!this.isAllowedUrl(input.url) || input.signal.aborted) {
      throw new Error("ECS_BROKER_URL_OR_SIGNAL_REJECTED");
    }

    const serialized = JSON.stringify(input.body);
    if (Buffer.byteLength(serialized, "utf8") > 8_192) {
      throw new Error("ECS_BROKER_REQUEST_TOO_LARGE");
    }

    const url = new URL(input.url);
    const request = new HttpRequest({
      protocol: url.protocol,
      hostname: url.hostname,
      port: url.port ? Number(url.port) : undefined,
      method: "POST",
      path: url.pathname,
      headers: {
        host: url.host,
        "content-type": "application/json",
      },
      body: serialized,
    });

    const signed = await this.signer.sign(request);
    const response = await fetch(url, {
      method: "POST",
      headers: signed.headers as HeadersInit,
      body: serialized,
      signal: input.signal,
      redirect: "manual",
    });

    if (response.status >= 300 && response.status < 400) {
      throw new Error("ECS_BROKER_REDIRECT_REJECTED");
    }
    const declaredLength = Number(response.headers.get("content-length") ?? "0");
    const maxBytes = this.config.maxResponseBytes ?? 65_536;
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      throw new Error("ECS_BROKER_RESPONSE_TOO_LARGE");
    }

    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const reader = response.body?.getReader();
    if (reader) {
      try {
        while (true) {
          const chunk = await reader.read();
          if (chunk.done) break;
          totalBytes += chunk.value.byteLength;
          if (totalBytes > maxBytes) {
            await reader.cancel();
            throw new Error("ECS_BROKER_RESPONSE_TOO_LARGE");
          }
          chunks.push(chunk.value);
        }
      } finally {
        reader.releaseLock();
      }
    }
    const raw = Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString("utf8");
    let body: unknown = null;
    if (raw) {
      try {
        body = JSON.parse(raw) as unknown;
      } catch {
        throw new Error("ECS_BROKER_RESPONSE_NOT_JSON");
      }
    }
    return { status: response.status, body };
  }

  private isAllowedUrl(value: string): boolean {
    try {
      const url = new URL(value);
      return url.protocol === "https:" &&
        !url.username && !url.password && !url.hash && !url.search &&
        this.config.allowedBrokerOrigins.includes(url.origin);
    } catch {
      return false;
    }
  }
}

function isValidConfig(config: EcsSigV4JsonClientConfig): boolean {
  return !!config &&
    /^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(config.region) &&
    Array.isArray(config.allowedBrokerOrigins) &&
    config.allowedBrokerOrigins.length > 0 &&
    new Set(config.allowedBrokerOrigins).size === config.allowedBrokerOrigins.length &&
    config.allowedBrokerOrigins.every((origin) => {
      try {
        const parsed = new URL(origin);
        return parsed.protocol === "https:" && parsed.origin === origin &&
          !parsed.username && !parsed.password && !parsed.pathname.slice(1) &&
          !parsed.search && !parsed.hash;
      } catch {
        return false;
      }
    }) &&
    Number.isSafeInteger(config.requestTimeoutMs ?? 5_000) &&
    (config.requestTimeoutMs ?? 5_000) >= 100 &&
    (config.requestTimeoutMs ?? 5_000) <= 15_000 &&
    Number.isSafeInteger(config.maxResponseBytes ?? 65_536) &&
    (config.maxResponseBytes ?? 65_536) >= 1_024 &&
    (config.maxResponseBytes ?? 65_536) <= 65_536;
}
