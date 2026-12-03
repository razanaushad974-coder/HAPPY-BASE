import assert from "node:assert/strict";
import {
  EcsSigV4JsonClient,
  hasEcsTaskRoleCredentialEnvironment,
} from "./aws-ecs-worker-aws-sdk";
import { AwsEcsSecretsManagerJsonClient } from "./aws-ecs-secrets-manager-client";

const ecsEnv = {
  AWS_EC2_METADATA_DISABLED: "true",
  AWS_EC2_METADATA_DISABLED: "true",
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/0123456789abcdef",
};

assert.equal(hasEcsTaskRoleCredentialEnvironment(ecsEnv), true);
assert.equal(hasEcsTaskRoleCredentialEnvironment({}), false);
assert.equal(hasEcsTaskRoleCredentialEnvironment({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" }), false, "IMDS fallback must be explicitly disabled");
assert.equal(hasEcsTaskRoleCredentialEnvironment({ AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/abc" }), false, "IMDS fallback must be explicitly disabled");
assert.equal(hasEcsTaskRoleCredentialEnvironment({
  ...ecsEnv,
  AWS_ACCESS_KEY_ID: "static-key",
}), false);
assert.equal(hasEcsTaskRoleCredentialEnvironment({
  ...ecsEnv,
  AWS_SECRET_ACCESS_KEY: "static-secret",
}), false);
assert.equal(hasEcsTaskRoleCredentialEnvironment({
  ...ecsEnv,
  AWS_PROFILE: "default",
}), false);
assert.equal(hasEcsTaskRoleCredentialEnvironment({
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "https://attacker.example/credentials",
}), false);

assert.throws(
  () => new EcsSigV4JsonClient({
    region: "ap-northeast-1",
    allowedBrokerOrigins: ["https://broker.example"],
  }, {}),
  /ECS_TASK_ROLE_CREDENTIAL_ENVIRONMENT_REQUIRED/,
);
assert.throws(
  () => new EcsSigV4JsonClient({
    region: "ap-northeast-1",
    allowedBrokerOrigins: ["http://broker.example"],
  }, ecsEnv),
  /INVALID_ECS_SIGV4_CLIENT_CONFIG/,
);
const signedClient = new EcsSigV4JsonClient({
  region: "ap-northeast-1",
  allowedBrokerOrigins: ["https://broker.example"],
}, ecsEnv);

assert.throws(
  () => new AwsEcsSecretsManagerJsonClient("ap-northeast-1", {}),
  /ECS_TASK_ROLE_SECRETS_MANAGER_CONFIGURATION_REQUIRED/,
);
assert.throws(
  () => new AwsEcsSecretsManagerJsonClient("not-a-region", ecsEnv),
  /ECS_TASK_ROLE_SECRETS_MANAGER_CONFIGURATION_REQUIRED/,
);
const secretsClient = new AwsEcsSecretsManagerJsonClient("ap-northeast-1", ecsEnv);
secretsClient.destroy();

void signedClient;
console.log("ECS AWS SDK runtime composition guard tests passed.");
