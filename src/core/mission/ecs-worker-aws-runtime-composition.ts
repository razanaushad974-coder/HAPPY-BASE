import { EcsBrokerWorkerCredentialSource } from "./ecs-broker-worker-credential-source";
import { AwsEcsSecretsManagerJsonClient } from "./aws-ecs-secrets-manager-client";
import {
  EcsSigV4JsonClient,
  type EcsSigV4JsonClientConfig,
} from "./aws-ecs-worker-aws-sdk";
import {
  EcsWorkerDatabaseSecretReader,
  type EcsWorkerDatabaseSecretReaderConfig,
} from "./ecs-worker-database-secret-reader";

export interface EcsWorkerAwsRuntimeConfig {
  readonly region: string;
  readonly broker: {
    readonly challengeUrl: string;
    readonly credentialUrl: string;
    readonly allowedOrigins: readonly string[];
    readonly requestTimeoutMs?: number;
  };
  readonly database: {
    readonly secretArn: string;
    readonly allowedDatabaseHosts: readonly string[];
    readonly requestTimeoutMs?: number;
  };
}

/**
 * Creates only the AWS-backed identity and secret-reading ports. It does not
 * start a worker, connect to PostgreSQL, provision infrastructure, or grant
 * permissions. The ECS task role must be provisioned separately with the
 * exact API Gateway invoke and Secrets Manager GetSecretValue permissions.
 */
export function createEcsWorkerAwsRuntime(config: EcsWorkerAwsRuntimeConfig): {
  readonly credentialSource: EcsBrokerWorkerCredentialSource;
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
  const databaseSecretReader = new EcsWorkerDatabaseSecretReader(secretsClient, {
    secretArn: config.database.secretArn,
    allowedDatabaseHosts: config.database.allowedDatabaseHosts,
    requestTimeoutMs: config.database.requestTimeoutMs,
  });

  return {
    credentialSource,
    databaseSecretReader,
    close: () => secretsClient.destroy(),
  };
}
