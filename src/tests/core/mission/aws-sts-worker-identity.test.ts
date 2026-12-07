import { createEcsTaskRoleWorkerIdentityProvider } from "../../../core/mission/aws-sts-worker-identity";

const now = () => 1_800_000_000;
const config = {
  expectedAccountId: "388439401318",
  expectedAssumedRoleArnPrefix: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/",
  expectedRoleId: "AROAXXXXXXXXXXXXXXXX",
  principalSubject: "aws:happy-staging-worker",
  environment: "staging",
  capabilities: ["CONTROL", "VERIFY"] as const,
  now,
};
const environment = {
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/0123456789abcdef0123456789abcdef",
};

function fetcher(identity: { account: string; arn: string; userId: string } | null): typeof fetch {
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

function create(identity: { account: string; arn: string; userId: string } | null) {
  return createEcsTaskRoleWorkerIdentityProvider("ap-southeast-2", config, {
    environment,
    fetcher: fetcher(identity),
    now: () => new Date(now() * 1000),
  }).identityProvider;
}

async function main(): Promise<void> {
  const valid = {
    account: "388439401318",
    arn: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session",
    userId: "AROAXXXXXXXXXXXXXXXX:ecs-task-session",
  };
  const accepted = await create(valid).getVerifiedWorkerIdentity();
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
    const denied = await create(invalid).getVerifiedWorkerIdentity();
    if (denied.status !== "DENIED") throw new Error("Unexpected STS identity accepted.");
  }

  const unavailable = await create(null).getVerifiedWorkerIdentity();
  if (unavailable.status !== "DENIED") throw new Error("STS outage did not fail closed.");

  let missingVerifyRejected = false;
  try {
    createEcsTaskRoleWorkerIdentityProvider("ap-southeast-2", {
      ...config,
      capabilities: ["CONTROL"],
    }, {
      environment,
      fetcher: fetcher(valid),
      now: () => new Date(now() * 1000),
    });
  } catch {
    missingVerifyRejected = true;
  }
  if (!missingVerifyRejected) throw new Error("AWS worker identity accepted missing VERIFY capability.");

  console.log("AWS STS worker identity: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
