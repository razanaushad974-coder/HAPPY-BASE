import { createAwsStsWorkerIdentityProvider } from "../../../core/mission/aws-sts-worker-identity";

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

const valid = {
  account: "388439401318",
  arn: "arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/ecs-task-session",
  userId: "AROAXXXXXXXXXXXXXXXX:ecs-task-session",
};

async function main(): Promise<void> {
  const provider = createAwsStsWorkerIdentityProvider(async () => valid, config).identityProvider;
  const accepted = await provider.getVerifiedWorkerIdentity();
  if (accepted.status !== "VERIFIED" || accepted.identity.principal !== config.principalSubject) {
    throw new Error("Expected exact STS task role identity to be verified.");
  }

  const cases = [
    { ...valid, account: "000000000000" },
    { ...valid, arn: "arn:aws:sts::388439401318:assumed-role/OtherRole/ecs-task-session" },
    { ...valid, userId: "AROAOTHERROLEID000000:ecs-task-session" },
    { ...valid, arn: "arn:aws:iam::388439401318:user/operator" },
    { ...valid, userId: "AROAXXXXXXXXXXXXXXXX:another-session" },
  ];
  for (const invalid of cases) {
    const denied = await createAwsStsWorkerIdentityProvider(async () => invalid, config)
      .identityProvider.getVerifiedWorkerIdentity();
    if (denied.status !== "DENIED") throw new Error("Unexpected STS identity accepted.");
  }

  let stsFailedClosed = false;
  const failed = createAwsStsWorkerIdentityProvider(async () => { throw new Error("STS unavailable"); }, config);
  stsFailedClosed = (await failed.identityProvider.getVerifiedWorkerIdentity()).status === "DENIED";
  if (!stsFailedClosed) throw new Error("STS outage did not fail closed.");

  let missingVerifyRejected = false;
  try {
    createAwsStsWorkerIdentityProvider(async () => valid, { ...config, capabilities: ["CONTROL"] });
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
