import { EcsBrokerWorkerCredentialSource } from "./ecs-broker-worker-credential-source";
import { AwsEcsSecretsManagerJsonClient } from "./aws-ecs-secrets-manager-client";
import { EcsSigV4JsonClient, type EcsSigV4JsonClientConfig } from "./aws-ecs-worker-aws-sdk";
import { EcsWorkerDatabaseSecretReader } from "./ecs-worker-database-secret-reader";
import { JwksOidcWorkerCredentialVerifier } from "./jwks-oidc-worker-credential-verifier";
import { TrustedWorkerIdentityProvider, type WorkerCapability } from "./trusted-worker-identity";

export interface EcsWorkerAwsRuntimeConfig {
  readonly region: string;
  readonly broker: {
    readonly challengeUrl: string;
    readonly credentialUrl: string;
    readonly allowedOrigins: readonly string[];
    readonly requestTimeoutMs?: number;
  };
  readonly identity: {
    readonly issuer: string;
    readonly audience: string;
    readonly jwksUri: string;
    readonly environment: string;
    readonly expectedSubject: string;
    readonly ownerId: string;
    readonly projectId: string;
    readonly capabilities: readonly WorkerCapability[];
    readonly maxTokenLifetimeSeconds?: number;
  };
  readonly database: {
    readonly secretArn: string;
    readonly allowedDatabaseHosts: readonly string[];
    readonly requestTimeoutMs?: number;
  };
}

/**
 * Composes the AWS task-role source, pinned broker JWKS verifier, strict HAPPY
 * workload identity provider, and exact-ARN database secret reader. It does
 * not start a worker, open a DB connection, or provision any AWS resource.
 */
export function createEcsWorkerAwsRuntime(config: EcsWorkerAwsRuntimeConfig): {
  readonly credentialSource: EcsBrokerWorkerCredentialSource;
  readonly credentialVerifier: JwksOidcWorkerCredentialVerifier;
  readonly identityProvider: TrustedWorkerIdentityProvider;
  readonly databaseSecretReader: EcsWorkerDatabaseSecretReader;
  readonly close: () => void;
} {
  const sigV4Config: EcsSigV4JsonClientConfig = {
    region: config.region,
    allowedBrokerOrigins: config.broker.allowedOrigins,
    requestTimeoutMs: config.broker.requestTimeoutMs,
  };
  const signedClient = new EcsSigV4JsonClient(sigV4Config);
  const secretsClient = new AwsEcsSecretsManagerJsonClient(config.region);
  const credentialSource = new EcsBrokerWorkerCredentialSource(signedClient, {
    challengeUrl: config.broker.challengeUrl,
    credentialUrl: config.broker.credentialUrl,
    requestTimeoutMs: config.broker.requestTimeoutMs,
  });
  const capabilities = [...new Set(config.identity.capabilities)];
  const maxTokenLifetimeSeconds = config.identity.maxTokenLifetimeSeconds ?? 300;
  const credentialVerifier = new JwksOidcWorkerCredentialVerifier({
    issuer: config.identity.issuer,
    audience: config.identity.audience,
    jwksUri: config.identity.jwksUri,
    environment: config.identity.environment,
    expectedSubject: config.identity.expectedSubject,
    expectedWorkloadClaims: {
      ownerId: config.identity.ownerId,
      projectId: config.identity.projectId,
      environment: config.identity.environment,
    },
    maxTokenLifetimeSeconds,
    capabilities,
  });
  const identityProvider = new TrustedWorkerIdentityProvider(
    credentialSource,
    credentialVerifier,
    {
      issuer: config.identity.issuer,
      audience: config.identity.audience,
      environment: config.identity.environment,
      allowedSubjects: [config.identity.expectedSubject],
      allowedCapabilities: capabilities,
      maxCredentialLifetimeSeconds: maxTokenLifetimeSeconds,
    },
  );
  const databaseSecretReader = new EcsWorkerDatabaseSecretReader(secretsClient, {
    secretArn: config.database.secretArn,
    allowedDatabaseHosts: config.database.allowedDatabaseHosts,
    requestTimeoutMs: config.database.requestTimeoutMs,
  });
  return {
    credentialSource,
    credentialVerifier,
    identityProvider,
    databaseSecretReader,
    close: () => secretsClient.destroy(),
  };
}
