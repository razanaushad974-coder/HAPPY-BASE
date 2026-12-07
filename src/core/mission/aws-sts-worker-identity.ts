import type {
  TrustedWorkerCredentialSource,
  WorkerCredentialVerifier,
  VerifiedWorkerCredentialClaims,
  TrustedWorkerIdentityPolicy,
  WorkerCapability,
} from "./trusted-worker-identity";
import { TrustedWorkerIdentityProvider } from "./trusted-worker-identity";
import { createEcsTaskRoleStsCallerIdentity, type EcsTaskRoleStsOptions } from "./aws-ecs-task-role-sts";

/**
 * Minimal trusted result from AWS STS GetCallerIdentity. Production wiring
 * must implement this callback with AWS SDK STSClient + GetCallerIdentityCommand
 * using the ECS task-role credential provider chain. Never implement it by
 * reading caller-supplied account/ARN environment variables.
 */
export interface AwsStsCallerIdentity {
  readonly account: string;
  readonly arn: string;
  readonly userId: string;
}

export type AwsStsGetCallerIdentity = () => Promise<AwsStsCallerIdentity>;

export interface AwsStsWorkerIdentityConfig {
  /** Exact AWS account ID pinned by deployment configuration. */
  readonly expectedAccountId: string;
  /** Exact assumed-role ARN prefix, ending in slash before the session name. */
  readonly expectedAssumedRoleArnPrefix: string;
  readonly expectedRoleId: string;
  /** Stable, operator-registered principal subject; never taken from STS session name. */
  readonly principalSubject: string;
  readonly environment: string;
  readonly capabilities: readonly WorkerCapability[];
  readonly audience?: string;
  readonly credentialLifetimeSeconds?: number;
  readonly now?: () => number;
}

interface StsEnvelope {
  readonly account: string;
  readonly arn: string;
  readonly userId: string;
  readonly issuedAt: number;
  readonly tokenId: string;
}

/**
 * This source performs a fresh STS identity call for every identity resolution.
 * The callback is the trust boundary: wire it only to an AWS SDK STS client
 * configured with the ECS task-role credential provider chain.
 */
class AwsStsCredentialSource implements TrustedWorkerCredentialSource {
  constructor(private readonly getCallerIdentity: AwsStsGetCallerIdentity, private readonly now: () => number) {}

  async getCredential(): Promise<string | null> {
    const result = await this.getCallerIdentity();
    const now = this.now();
    if (!result || !Number.isFinite(now) || now < 0) return null;
    const account = typeof result.account === "string" ? result.account : "";
    const arn = typeof result.arn === "string" ? result.arn : "";
    const userId = typeof result.userId === "string" ? result.userId : "";
    if (!account || !arn || !userId) return null;
    const envelope: StsEnvelope = {
      account,
      arn,
      userId,
      issuedAt: Math.floor(now / 1000),
      tokenId: userId,
    };
    return JSON.stringify(envelope);
  }
}

/**
 * Validates the freshly obtained STS response against immutable deployment
 * policy, then adapts it to the existing TrustedWorkerIdentityProvider
 * attestation boundary. This is NOT a JWT verifier and must not be used with
 * arbitrary strings or request-provided STS-shaped objects.
 */
class AwsStsWorkerCredentialVerifier implements WorkerCredentialVerifier {
  constructor(
    private readonly config: AwsStsWorkerIdentityConfig,
    private readonly now: () => number,
  ) {}

  async verifyCredential(credential: string): Promise<VerifiedWorkerCredentialClaims | null> {
    try {
      const value: unknown = JSON.parse(credential);
      if (!value || typeof value !== "object") return null;
      const envelope = value as Partial<StsEnvelope>;
      const nowMs = this.now();
      if (!Number.isFinite(nowMs) || nowMs < 0) return null;
      const now = Math.floor(nowMs / 1000);
      const lifetime = this.config.credentialLifetimeSeconds ?? 60;
      if (
        !/^\d{12}$/.test(this.config.expectedAccountId) ||
        !this.config.expectedAssumedRoleArnPrefix.startsWith(
          "arn:aws:sts::" + this.config.expectedAccountId + ":assumed-role/",
        ) ||
        !/^[A-Z0-9]{8,32}$/.test(this.config.expectedRoleId) ||
        !this.config.expectedAssumedRoleArnPrefix.endsWith("/") ||
        typeof envelope.account !== "string" ||
        envelope.account !== this.config.expectedAccountId ||
        typeof envelope.arn !== "string" ||
        !envelope.arn.startsWith(this.config.expectedAssumedRoleArnPrefix) ||
        envelope.arn.slice(this.config.expectedAssumedRoleArnPrefix.length).includes("/") ||
        typeof envelope.userId !== "string" ||
        !envelope.userId.trim() ||
        !Number.isSafeInteger(envelope.issuedAt) ||
        envelope.issuedAt !== now ||
        typeof envelope.tokenId !== "string" ||
        envelope.tokenId !== envelope.userId ||
        !Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > 300 ||
        !this.config.principalSubject.trim() ||
        !this.config.environment.trim() ||
        this.config.capabilities.length === 0 ||
        new Set(this.config.capabilities).size !== this.config.capabilities.length
      ) return null;

      const sessionName = envelope.arn.slice(this.config.expectedAssumedRoleArnPrefix.length);
      const userIdParts = envelope.userId.split(":");
      if (!sessionName || !/^[A-Za-z0-9+=,.@_-]{2,64}$/.test(sessionName) || userIdParts.length !== 2 || userIdParts[0] !== this.config.expectedRoleId || userIdParts[1] !== sessionName) return null;

      return {
        issuer: "https://sts.amazonaws.com",
        subject: this.config.principalSubject,
        audience: this.config.audience ?? "happy-worker",
        issuedAt: now,
        notBefore: now,
        expiresAt: now + lifetime,
        tokenId: envelope.tokenId,
        environment: this.config.environment,
        capabilities: [...this.config.capabilities],
      };
    } catch {
      return null;
    }
  }
}

export interface AwsStsWorkerIdentityRuntime {
  readonly identityProvider: TrustedWorkerIdentityProvider;
  readonly policy: TrustedWorkerIdentityPolicy;
}

/**
 * Creates the AWS identity half of a worker runtime. It intentionally does
 * not create a PostgreSQL pool or start a worker process; those must be
 * composed separately after their own TLS and dedicated-LOGIN checks.
 */
function createAwsStsWorkerIdentityProvider(
  getCallerIdentity: AwsStsGetCallerIdentity,
  config: AwsStsWorkerIdentityConfig,
): AwsStsWorkerIdentityRuntime {
  if (typeof getCallerIdentity !== "function" || !config || typeof config !== "object") {
    throw new TypeError("AWS_STS_WORKER_IDENTITY_NOT_CONFIGURED");
  }
  const now = config.now ?? Date.now;
  const audience = config.audience ?? "happy-worker";
  const lifetime = config.credentialLifetimeSeconds ?? 60;
  if (
    !/^\d{12}$/.test(config.expectedAccountId) ||
    !config.expectedAssumedRoleArnPrefix.startsWith("arn:aws:sts::") ||
    !config.expectedAssumedRoleArnPrefix.includes(`:${config.expectedAccountId}:assumed-role/`) ||
    !config.expectedAssumedRoleArnPrefix.endsWith("/") ||
    !/^[A-Z0-9]{8,32}$/.test(config.expectedRoleId) ||
    !config.principalSubject.trim() ||
    !config.environment.trim() ||
    !audience.trim() ||
    !Number.isSafeInteger(lifetime) || lifetime < 1 || lifetime > 300 ||
    !Array.isArray(config.capabilities) || config.capabilities.length === 0 ||
    new Set(config.capabilities).size !== config.capabilities.length ||
    !config.capabilities.includes("CONTROL") || !config.capabilities.includes("VERIFY")
  ) throw new TypeError("AWS_STS_WORKER_IDENTITY_POLICY_INVALID");

  const policy: TrustedWorkerIdentityPolicy = {
    issuer: "https://sts.amazonaws.com",
    audience,
    environment: config.environment,
    allowedSubjects: [config.principalSubject],
    allowedCapabilities: [...config.capabilities],
    maxCredentialLifetimeSeconds: lifetime,
    clockSkewSeconds: 0,
  };
  const source = new AwsStsCredentialSource(getCallerIdentity, now);
  const verifier = new AwsStsWorkerCredentialVerifier(config, now);
  return Object.freeze({
    identityProvider: new TrustedWorkerIdentityProvider(source, verifier, policy, now),
    policy,
  });
}

/** Production-facing factory: the only credential source is ECS task-role credentials plus a SigV4 STS call. */
export function createEcsTaskRoleWorkerIdentityProvider(
  region: string,
  config: AwsStsWorkerIdentityConfig,
  stsTestSeam: Omit<EcsTaskRoleStsOptions, "region"> = {},
): AwsStsWorkerIdentityRuntime {
  const getCallerIdentity = createEcsTaskRoleStsCallerIdentity({ ...stsTestSeam, region });
  return createAwsStsWorkerIdentityProvider(getCallerIdentity, config);
}
