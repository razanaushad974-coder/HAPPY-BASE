import { createHash, createHmac } from "node:crypto";
import type { AwsStsCallerIdentity, AwsStsGetCallerIdentity } from "./aws-sts-worker-identity";

interface EcsTaskRoleCredentials {
  readonly AccessKeyId?: string;
  readonly SecretAccessKey?: string;
  readonly Token?: string;
  readonly Expiration?: string;
}

export interface EcsTaskRoleStsOptions {
  readonly region: string;
  /** Test seam only; production must use global fetch and process.env. */
  readonly fetcher?: typeof fetch;
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => Date;
  readonly timeoutMilliseconds?: number;
}

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function hmac(key: Buffer | string, value: string): Buffer {
  return createHmac("sha256", key).update(value, "utf8").digest();
}

function xmlValue(xml: string, tag: string): string | null {
  const match = xml.match(new RegExp("<" + tag + ">([^<]+)</" + tag + ">"));
  if (!match) return null;
  return match[1]
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function assertEcsTaskRoleEnvironment(environment: Readonly<Record<string, string | undefined>>): string {
  const forbidden = [
    "AWS_ACCESS_KEY_ID",
    "AWS_SECRET_ACCESS_KEY",
    "AWS_SESSION_TOKEN",
    "AWS_WEB_IDENTITY_TOKEN_FILE",
    "AWS_ROLE_ARN",
    "AWS_CONTAINER_CREDENTIALS_FULL_URI",
    "AWS_PROFILE",
    "AWS_SHARED_CREDENTIALS_FILE",
  ];
  if (forbidden.some((key) => Boolean(environment[key]))) {
    throw new Error("AWS_ECS_TASK_ROLE_CREDENTIAL_SOURCE_AMBIGUOUS");
  }
  const relativeUri = environment.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  if (
    typeof relativeUri !== "string" ||
    !/^\/v2\/credentials\/[A-Za-z0-9_-]{16,256}$/.test(relativeUri)
  ) throw new Error("AWS_ECS_TASK_ROLE_CREDENTIALS_NOT_AVAILABLE");
  return relativeUri;
}

function signStsRequest(input: {
  readonly accessKeyId: string;
  readonly secretAccessKey: string;
  readonly sessionToken: string;
  readonly region: string;
  readonly timestamp: string;
}): { readonly url: string; readonly headers: HeadersInit } {
  const date = input.timestamp.slice(0, 8);
  const host = "sts." + input.region + ".amazonaws.com";
  const url = "https://" + host + "/?Action=GetCallerIdentity&Version=2011-06-15";
  const canonicalQuery = "Action=GetCallerIdentity&Version=2011-06-15";
  const canonicalHeaders =
    "host:" + host + "\n" +
    "x-amz-date:" + input.timestamp + "\n" +
    "x-amz-security-token:" + input.sessionToken + "\n";
  const signedHeaders = "host;x-amz-date;x-amz-security-token";
  const canonicalRequest = [
    "GET",
    "/",
    canonicalQuery,
    canonicalHeaders,
    signedHeaders,
    sha256(""),
  ].join("\n");
  const scope = date + "/" + input.region + "/sts/aws4_request";
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    input.timestamp,
    scope,
    sha256(canonicalRequest),
  ].join("\n");
  const dateKey = hmac("AWS4" + input.secretAccessKey, date);
  const regionKey = hmac(dateKey, input.region);
  const serviceKey = hmac(regionKey, "sts");
  const signingKey = hmac(serviceKey, "aws4_request");
  const signature = createHmac("sha256", signingKey).update(stringToSign, "utf8").digest("hex");
  const authorization =
    "AWS4-HMAC-SHA256 Credential=" + input.accessKeyId + "/" + scope +
    ", SignedHeaders=" + signedHeaders + ", Signature=" + signature;
  return {
    url,
    headers: {
      "x-amz-date": input.timestamp,
      "x-amz-security-token": input.sessionToken,
      authorization,
    },
  };
}

/**
 * Resolves the ECS task-role credentials from the ECS agent's link-local
 * relative endpoint, then signs STS GetCallerIdentity with SigV4. It rejects
 * static/shared credential sources so an unrelated IAM user/profile cannot
 * silently become the worker identity.
 */
export function createEcsTaskRoleStsCallerIdentity(
  options: EcsTaskRoleStsOptions,
): AwsStsGetCallerIdentity {
  const region = options?.region;
  if (typeof region !== "string" || !/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region)) {
    throw new TypeError("AWS_ECS_STS_REGION_INVALID");
  }
  const environment = options.environment ?? process.env;
  const relativeUri = assertEcsTaskRoleEnvironment(environment);
  const fetcher = options.fetcher ?? fetch;
  const now = options.now ?? (() => new Date());
  const timeoutMs = options.timeoutMilliseconds ?? 5_000;
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 250 || timeoutMs > 30_000) {
    throw new TypeError("AWS_ECS_STS_TIMEOUT_INVALID");
  }

  return async (): Promise<AwsStsCallerIdentity> => {
    const timestampDate = now();
    if (!(timestampDate instanceof Date) || !Number.isFinite(timestampDate.getTime())) {
      throw new Error("AWS_ECS_STS_CLOCK_INVALID");
    }
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), timeoutMs);
    try {
      const credentialResponse = await fetcher(
        "http://169.254.170.2" + relativeUri,
        { method: "GET", redirect: "error", signal: abort.signal },
      );
      if (!credentialResponse.ok) throw new Error("AWS_ECS_TASK_ROLE_CREDENTIALS_UNAVAILABLE");
      const credentials = await credentialResponse.json() as EcsTaskRoleCredentials;
      const expiresAt = typeof credentials.Expiration === "string"
        ? Date.parse(credentials.Expiration)
        : Number.NaN;
      if (
        typeof credentials.AccessKeyId !== "string" || !credentials.AccessKeyId ||
        typeof credentials.SecretAccessKey !== "string" || !credentials.SecretAccessKey ||
        typeof credentials.Token !== "string" || !credentials.Token ||
        !Number.isFinite(expiresAt) || expiresAt <= timestampDate.getTime() + 30_000
      ) throw new Error("AWS_ECS_TASK_ROLE_CREDENTIALS_INVALID");

      const timestamp = timestampDate.toISOString().replace(/[:-]|\.\d{3}/g, "");
      const signed = signStsRequest({
        accessKeyId: credentials.AccessKeyId,
        secretAccessKey: credentials.SecretAccessKey,
        sessionToken: credentials.Token,
        region,
        timestamp,
      });
      const stsResponse = await fetcher(signed.url, {
        method: "GET",
        headers: signed.headers,
        redirect: "error",
        signal: abort.signal,
      });
      const xml = await stsResponse.text();
      if (!stsResponse.ok || /<!DOCTYPE|<!ENTITY/i.test(xml)) {
        throw new Error("AWS_STS_GET_CALLER_IDENTITY_FAILED");
      }
      const account = xmlValue(xml, "Account");
      const arn = xmlValue(xml, "Arn");
      const userId = xmlValue(xml, "UserId");
      if (!account || !arn || !userId) throw new Error("AWS_STS_IDENTITY_RESPONSE_INVALID");
      return Object.freeze({ account, arn, userId });
    } finally {
      clearTimeout(timer);
    }
  };
}
