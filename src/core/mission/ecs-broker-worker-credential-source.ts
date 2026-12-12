import type { TrustedWorkerCredentialSource } from "./trusted-worker-identity";

/**
 * Minimal transport boundary for the ECS task-role -> identity-broker flow.
 *
 * The production implementation MUST sign each request with AWS SigV4 using
 * the ECS task-role credential provider chain and MUST send it to an HTTPS
 * endpoint whose edge enforces AWS_IAM authorization. Do not implement this
 * interface with a bearer token, unsigned fetch(), request headers supplied by
 * an application caller, or credentials from the ECS execution role.
 */
export interface AwsIamSignedJsonClient {
  postJson(input: {
    readonly url: string;
    readonly body: Readonly<Record<string, unknown>>;
    readonly signal: AbortSignal;
  }): Promise<{ readonly status: number; readonly body: unknown }>;
}

export interface EcsBrokerWorkerCredentialSourceConfig {
  /** Exact HTTPS challenge endpoint, pinned by deployment configuration. */
  readonly challengeUrl: string;
  /** Exact HTTPS credential-issuance endpoint, pinned by deployment configuration. */
  readonly credentialUrl: string;
  /** Short client-side deadline for each broker exchange. */
  readonly requestTimeoutMs?: number;
}

interface ChallengeResponse {
  challengeId: string;
  nonce: string;
  expiresAt: number;
}

interface CredentialResponse {
  credential: string;
}

/**
 * Obtains a short-lived HAPPY workload credential through a broker that
 * authenticates the ECS task role with AWS IAM/SigV4.
 *
 * This adapter intentionally does not assert an AWS principal, ECS task ARN,
 * environment, or capabilities. The broker derives the authenticated IAM
 * principal from SigV4 and makes all authorization decisions server-side.
 * The returned credential is still untrusted until the normal HAPPY
 * cryptographic verifier and TrustedWorkerIdentityProvider validate it.
 */
export class EcsBrokerWorkerCredentialSource implements TrustedWorkerCredentialSource {
  constructor(
    private readonly client: AwsIamSignedJsonClient,
    private readonly config: EcsBrokerWorkerCredentialSourceConfig,
  ) {}

  async getCredential(): Promise<string | null> {
    if (!this.isConfigured()) return null;

    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    try {
      timer = setTimeout(() => controller.abort(), timeoutMs);

      // The broker binds the challenge to the AWS principal authenticated by
      // SigV4. No principal ARN or role name is accepted from this client.
      const challengeResult = await this.client.postJson({
        url: this.config.challengeUrl,
        body: Object.freeze({ protocol: "happy-worker-identity-v1" }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || challengeResult.status !== 200) return null;

      const challenge = parseChallenge(challengeResult.body);
      if (!challenge || challenge.expiresAt <= Date.now()) return null;

      // The broker must atomically consume this nonce once, verify its expiry,
      // and derive identity from the SigV4-authenticated AWS principal.
      const credentialResult = await this.client.postJson({
        url: this.config.credentialUrl,
        body: Object.freeze({
          protocol: "happy-worker-identity-v1",
          challengeId: challenge.challengeId,
          nonce: challenge.nonce,
        }),
        signal: controller.signal,
      });
      if (controller.signal.aborted || credentialResult.status !== 200) return null;

      const response = parseCredential(credentialResult.body);
      return response?.credential ?? null;
    } catch {
      // Network errors, signing failures, timeouts, and malformed responses
      // are authorization failures. Never fall back to caller or user identity.
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private isConfigured(): boolean {
    if (!this.client || typeof this.client.postJson !== "function" ||
        !this.config || typeof this.config !== "object") return false;

    const validHttpsUrl = (value: unknown): value is string => {
      if (typeof value !== "string" || !value.trim()) return false;
      try {
        const parsed = new URL(value);
        return parsed.protocol === "https:" && !parsed.username && !parsed.password &&
          !parsed.hash;
      } catch {
        return false;
      }
    };

    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    return validHttpsUrl(this.config.challengeUrl) &&
      validHttpsUrl(this.config.credentialUrl) &&
      Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 15_000;
  }
}

function parseChallenge(value: unknown): ChallengeResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (
    typeof record.challengeId !== "string" || !record.challengeId.trim() ||
    typeof record.nonce !== "string" || record.nonce.length < 32 ||
    record.nonce.length > 512 ||
    !Number.isSafeInteger(record.expiresAt) || (record.expiresAt as number) < 0
  ) return null;
  return {
    challengeId: record.challengeId,
    nonce: record.nonce,
    expiresAt: record.expiresAt as number,
  };
}

function parseCredential(value: unknown): CredentialResponse | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const credential = (value as Record<string, unknown>).credential;
  if (typeof credential !== "string" || credential.length < 20 ||
      credential.length > 16_384 || credential.trim() !== credential) return null;
  return { credential };
}
