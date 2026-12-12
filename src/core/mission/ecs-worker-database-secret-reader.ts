/**
 * Exact-ARN, fail-closed boundary for retrieving a Node worker PostgreSQL URL.
 *
 * The AWS SDK Secrets Manager client is deliberately injected so this module
 * cannot silently select credentials, region, or secret IDs. Production
 * composition must use the ECS task-role default credential provider chain
 * and grant GetSecretValue for this exact ARN only.
 */
export interface SecretsManagerJsonClient {
  getSecretValue(input: {
    readonly secretId: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly secretString?: string | null }>;
}

export interface EcsWorkerDatabaseSecretReaderConfig {
  /** One complete staging secret ARN; wildcards and secret names are rejected. */
  readonly secretArn: string;
  /** Exact database hostnames approved for this environment; no wildcards. */
  readonly allowedDatabaseHosts: readonly string[];
  readonly requestTimeoutMs?: number;
}

/**
 * Returns a validated PostgreSQL TLS connection URL, or null on every
 * configuration, authorization, transport, timeout, and payload failure.
 * Secret contents are never included in thrown errors or log output.
 */
export class EcsWorkerDatabaseSecretReader {
  constructor(
    private readonly client: SecretsManagerJsonClient,
    private readonly config: EcsWorkerDatabaseSecretReaderConfig,
  ) {}

  async readDatabaseUrl(): Promise<string | null> {
    if (!this.isConfigured()) return null;

    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      timer = setTimeout(() => controller.abort(), timeoutMs);
      const result = await this.client.getSecretValue({
        secretId: this.config.secretArn,
        signal: controller.signal,
      });
      if (controller.signal.aborted) return null;
      const value = result?.secretString;
      return typeof value === "string" &&
        isApprovedPostgresTlsUrl(value, this.config.allowedDatabaseHosts)
        ? value
        : null;
    } catch {
      return null;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private isConfigured(): boolean {
    if (!this.client || typeof this.client.getSecretValue !== "function" ||
        !this.config || typeof this.config !== "object") return false;
    const arn = this.config.secretArn;
    const timeoutMs = this.config.requestTimeoutMs ?? 5_000;
    const hosts = this.config.allowedDatabaseHosts;
    return typeof arn === "string" &&
      /^arn:aws:secretsmanager:[a-z0-9-]+:\d{12}:secret:[A-Za-z0-9/_+=.@-]+-[A-Za-z0-9]{6}$/.test(arn) &&
      Array.isArray(hosts) && hosts.length > 0 &&
      hosts.every((host) => typeof host === "string" &&
        host === host.trim().toLowerCase() &&
        /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/.test(host) && !host.includes("..")) &&
      new Set(hosts).size === hosts.length &&
      Number.isSafeInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 15_000;
  }
}

function isApprovedPostgresTlsUrl(value: string, allowedHosts: readonly string[]): boolean {
  if (!value || value.length > 16_384 || value.trim() !== value ||
      /[\r\n\0]/.test(value)) return false;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") ||
        !parsed.hostname || !parsed.username || !parsed.password ||
        !allowedHosts.includes(parsed.hostname.toLowerCase()) ||
        (parsed.port !== "5432" && parsed.port !== "6543")) return false;
    const sslModes = parsed.searchParams.getAll("sslmode");
    if (sslModes.length !== 1) return false;
    const sslMode = sslModes[0];
    return sslMode === "require" || sslMode === "verify-ca" || sslMode === "verify-full";
  } catch {
    return false;
  }
}
