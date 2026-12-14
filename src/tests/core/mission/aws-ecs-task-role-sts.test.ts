import { createEcsTaskRoleStsCallerIdentity } from "../../../core/mission/aws-ecs-task-role-sts";

const environment = {
  AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: "/v2/credentials/0123456789abcdef0123456789abcdef",
};

async function main(): Promise<void> {
  let stsCalls = 0;
  const identity = createEcsTaskRoleStsCallerIdentity({
    region: "ap-southeast-2",
    environment,
    now: () => new Date("2027-01-15T08:00:00.000Z"),
    fetcher: async (input, init) => {
      const url = String(input);
      if (url.startsWith("http://169.254.170.2/")) {
        return new Response(JSON.stringify({
          AccessKeyId: "ASIAEXAMPLEACCESSKEY",
          SecretAccessKey: "example-secret-key",
          Token: "example-session-token",
          Expiration: "2030-01-01T00:00:00.000Z",
        }), { status: 200 });
      }
      stsCalls += 1;
      const headers = new Headers(init?.headers);
      const authorization = headers.get("authorization") ?? "";
      if (!authorization.startsWith("AWS4-HMAC-SHA256 ") ||
          !authorization.includes("SignedHeaders=host;x-amz-date;x-amz-security-token")) {
        throw new Error("Expected AWS SigV4 authorization.");
      }
      if (headers.get("x-amz-security-token") !== "example-session-token") {
        throw new Error("Expected task-role session token.");
      }
      return new Response(
        "<GetCallerIdentityResponse><Account>388439401318</Account><Arn>arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/session</Arn><UserId>AROAXXXXXXXXXXXXXXXX:session</UserId></GetCallerIdentityResponse>",
        { status: 200 },
      );
    },
  });
  const result = await identity();
  if (result.account !== "388439401318" || stsCalls !== 1) {
    throw new Error("ECS task-role STS identity request failed.");
  }

  let staticCredentialsRejected = false;
  try {
    createEcsTaskRoleStsCallerIdentity({
      region: "ap-southeast-2",
      environment: { ...environment, AWS_ACCESS_KEY_ID: "caller-key" },
    });
  } catch {
    staticCredentialsRejected = true;
  }
  if (!staticCredentialsRejected) throw new Error("Static AWS credentials were not rejected.");

  let fullUriRejected = false;
  try {
    createEcsTaskRoleStsCallerIdentity({
      region: "ap-southeast-2",
      environment: {
        AWS_CONTAINER_CREDENTIALS_RELATIVE_URI: environment.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI,
        AWS_CONTAINER_CREDENTIALS_FULL_URI: "https://attacker.example/credentials",
      },
    });
  } catch {
    fullUriRejected = true;
  }
  if (!fullUriRejected) throw new Error("Caller-controlled full credentials URI was not rejected.");

  let malformedRegionRejected = false;
  try {
    createEcsTaskRoleStsCallerIdentity({ region: "https://attacker.example", environment });
  } catch {
    malformedRegionRejected = true;
  }
  if (!malformedRegionRejected) throw new Error("Untrusted STS endpoint region was not rejected.");

  let expiredCredentialsRejected = false;
  const expired = createEcsTaskRoleStsCallerIdentity({
    region: "ap-southeast-2",
    environment,
    now: () => new Date("2027-01-15T08:00:00.000Z"),
    fetcher: async () => new Response(JSON.stringify({
      AccessKeyId: "ASIAEXAMPLEACCESSKEY",
      SecretAccessKey: "example-secret-key",
      Token: "example-session-token",
      Expiration: "2027-01-15T08:00:01.000Z",
    }), { status: 200 }),
  });
  try {
    await expired();
  } catch {
    expiredCredentialsRejected = true;
  }
  if (!expiredCredentialsRejected) throw new Error("Expired task-role credentials were accepted.");

  console.log("ECS task-role SigV4 STS client: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
