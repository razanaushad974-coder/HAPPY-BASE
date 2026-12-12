import {
  GetSecretValueCommand,
  SecretsManagerClient,
} from "@aws-sdk/client-secrets-manager";
import { defaultProvider } from "@aws-sdk/credential-provider-node";
import type { SecretsManagerJsonClient } from "./ecs-worker-database-secret-reader";
import { hasEcsTaskRoleCredentialEnvironment } from "./aws-ecs-worker-aws-sdk";

/** SDK-backed Secrets Manager transport restricted to ECS task-role credentials. */
export class AwsEcsSecretsManagerJsonClient implements SecretsManagerJsonClient {
  private readonly client: SecretsManagerClient;

  constructor(
    region: string,
    env: Readonly<Record<string, string | undefined>> = process.env,
  ) {
    if (!/^[a-z]{2}(?:-gov)?-[a-z]+-\d$/.test(region) ||
        !hasEcsTaskRoleCredentialEnvironment(env)) {
      throw new Error("ECS_TASK_ROLE_SECRETS_MANAGER_CONFIGURATION_REQUIRED");
    }
    this.client = new SecretsManagerClient({
      region,
      credentials: defaultProvider(),
      maxAttempts: 2,
    });
  }

  async getSecretValue(input: {
    readonly secretId: string;
    readonly signal: AbortSignal;
  }): Promise<{ readonly secretString?: string | null }> {
    const result = await this.client.send(
      new GetSecretValueCommand({ SecretId: input.secretId }),
      { abortSignal: input.signal },
    );
    return { secretString: result.SecretString ?? null };
  }

  destroy(): void {
    this.client.destroy();
  }
}
