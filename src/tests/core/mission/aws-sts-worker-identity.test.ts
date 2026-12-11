import { createEcsTaskRoleWorkerIdentityProvider } from "../../../core/mission/aws-sts-worker-identity";

const now = () => 1_800_000_000;
const config = {
  expectedAccountId: "388439401318",
  expectedAssumedRoleArnPrefix: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/",
  expectedRoleId: "AROAXXXXXXXXXXXXXXXX",
  principalSubject: "aws:happy-staging-worker",
  environment: "staging",
  capabilities: ["CONTROL", "VERIFY", "PERSIST"] as const,
  now,
};

function mockFetch(identity: { account: string; arn: string; userId: string } | null): typeof fetch {
  return async (input) => {
    if (String(input).startsWith("http://169.254.170.2/")) {
      return new Response(JSON.stringify({
        AccessKeyId: "ASIAEXAMPLEACCESSKEY",
        SecretAccessKey: "example-secret-key",
        Token: "example-session-token",
        Expiration: "2030-01-01T00:00:00.000Z",
      }), { status: 200 });
    }
    if (!identity) throw new Error("STS unavailable");
    return new Response(
      "<GetCallerIdentityResponse><Account>" + identity.account +
      "</Account><Arn>" + identity.arn +
      "</Arn><UserId>" + identity.userId + "</UserId></GetCallerIdentityResponse>",
      { status: 200 },
    );
  };
}

async function withEcsEnvironment<T>(
  identity: { account: string; arn: string; userId: string } | null,
  operation: () => Promise<T>,
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const originalRelativeUri = process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
  const forbidden = ["AWS_ACCESS_KEY_ID", "AWS_SECRET_ACCESS_KEY", "AWS_SESSION_TOKEN", "AWS_WEB_IDENTITY_TOKEN_FILE", "AWS_ROLE_ARN", "AWS_CONTAINER_CREDENTIALS_FULL_URI", "AWS_PROFILE", "AWS_SHARED_CREDENTIALS_FILE"];
  const originalForbidden = new Map(forbidden.map((key) => [key, process.env[key]]));
  process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = "/v2/credentials/0123456789abcdef0123456789abcdef";
  for (const key of forbidden) delete process.env[key];
  globalThis.fetch = mockFetch(identity);
  try {
    return await operation();
  } finally {
    globalThis.fetch = originalFetch;
    if (originalRelativeUri === undefined) delete process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI;
    else process.env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI = originalRelativeUri;
    for (const [key, value] of originalForbidden) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

async function resolve(identity: { account: string; arn: string; userId: string } | null) {
  return withEcsEnvironment(identity, async () =>
    createEcsTaskRoleWorkerIdentityProvider("ap-southeast-2", config)
      .identityProvider.getVerifiedWorkerIdentity(),
  );
}

async function main(): Promise<void> {
  const valid = {
    account: "388439401318",
    arn: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session",
    userId: "AROAXXXXXXXXXXXXXXXX:ecs-task-session",
  };
  const accepted = await resolve(valid);
  if (accepted.status !== "VERIFIED" || accepted.identity.principal !== config.principalSubject) {
    throw new Error("Expected exact ECS task role identity to be verified.");
  }

  const cases = [
    { ...valid, account: "000000000000" },
    { ...valid, arn: "arn:aws:sts::388439401318:assumed-role/OtherRole/ecs-task-session" },
    { ...valid, userId: "AROAOTHERROLEID000000:ecs-task-session" },
    { ...valid, arn: "arn:aws:iam::388439401318:user/operator" },
    { ...valid, userId: "AROAXXXXXXXXXXXXXXXX:another-session" },
  ];
  for (const invalid of cases) {
    const denied = await resolve(invalid);
    if (denied.status !== "DENIED") throw new Error("Unexpected STS identity accepted.");
  }

  const unavailable = await resolve(null);
  if (unavailable.status !== "DENIED") throw new Error("STS outage did not fail closed.");

  let missingPersistRejected = false;
  await withEcsEnvironment(valid, async () => {
    try {
      createEcsTaskRoleWorkerIdentityProvider("ap-southeast-2", {
        ...config,
        capabilities: ["CONTROL", "VERIFY"],
      });
    } catch {
      missingPersistRejected = true;
    }
  });
  if (!missingPersistRejected) throw new Error("AWS worker identity accepted missing PERSIST capability.");

  console.log("AWS STS worker identity: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
