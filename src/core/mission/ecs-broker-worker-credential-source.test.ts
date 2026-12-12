import assert from "node:assert/strict";
import {
  EcsBrokerWorkerCredentialSource,
  type AwsIamSignedJsonClient,
} from "./ecs-broker-worker-credential-source";

async function main(): Promise<void> {
  const credential = "header.payload.signature";
  const calls: Array<{ url: string; body: Readonly<Record<string, unknown>> }> = [];
  const client: AwsIamSignedJsonClient = {
    async postJson(input) {
      calls.push({ url: input.url, body: input.body });
      if (input.url.endsWith("/challenge")) {
        return {
          status: 200,
          body: {
            challengeId: "challenge-123",
            nonce: "n".repeat(48),
            expiresAt: Date.now() + 30_000,
          },
        };
      }
      return { status: 200, body: { credential } };
    },
  };

  const source = new EcsBrokerWorkerCredentialSource(client, {
    challengeUrl: "https://identity.staging.example.test/v1/challenge",
    credentialUrl: "https://identity.staging.example.test/v1/credential",
  });
  assert.equal(await source.getCredential(), credential);
  assert.equal(calls.length, 2, "credential source must perform challenge then exchange");
  assert.deepEqual(calls[0].body, { protocol: "happy-worker-identity-v1" });
  assert.equal(calls[1].body.challengeId, "challenge-123");
  assert.equal(calls[1].body.nonce, "n".repeat(48));
  assert.equal("subject" in calls[1].body, false, "client must not assert an identity subject");
  assert.equal("capabilities" in calls[1].body, false, "client must not request its own capabilities");

  let malformedCalls = 0;
  const malformedClient: AwsIamSignedJsonClient = {
    async postJson() {
      malformedCalls += 1;
      return { status: 200, body: { challengeId: "bad", nonce: "short", expiresAt: Date.now() + 1000 } };
    },
  };
  const malformedSource = new EcsBrokerWorkerCredentialSource(malformedClient, {
    challengeUrl: "https://identity.staging.example.test/challenge",
    credentialUrl: "https://identity.staging.example.test/credential",
  });
  assert.equal(await malformedSource.getCredential(), null, "malformed challenge must fail closed");
  assert.equal(malformedCalls, 1, "malformed challenge must prevent credential exchange");

  const expiredSource = new EcsBrokerWorkerCredentialSource({
    async postJson() {
      return {
        status: 200,
        body: { challengeId: "expired", nonce: "x".repeat(48), expiresAt: Date.now() - 1 },
      };
    },
  }, {
    challengeUrl: "https://identity.staging.example.test/challenge",
    credentialUrl: "https://identity.staging.example.test/credential",
  });
  assert.equal(await expiredSource.getCredential(), null, "expired challenge must fail closed");

  const nonTlsSource = new EcsBrokerWorkerCredentialSource(client, {
    challengeUrl: "http://identity.staging.example.test/challenge",
    credentialUrl: "https://identity.staging.example.test/credential",
  });
  assert.equal(await nonTlsSource.getCredential(), null, "non-HTTPS broker endpoint must be rejected");

  const failedExchangeSource = new EcsBrokerWorkerCredentialSource({
    async postJson(input) {
      if (input.url.endsWith("/challenge")) {
        return {
          status: 200,
          body: { challengeId: "challenge", nonce: "z".repeat(48), expiresAt: Date.now() + 10_000 },
        };
      }
      return { status: 403, body: {} };
    },
  }, {
    challengeUrl: "https://identity.staging.example.test/challenge",
    credentialUrl: "https://identity.staging.example.test/credential",
  });
  assert.equal(await failedExchangeSource.getCredential(), null, "broker denial must fail closed");

  const malformedCredentialSource = new EcsBrokerWorkerCredentialSource({
    async postJson(input) {
      if (input.url.endsWith("/challenge")) {
        return {
          status: 200,
          body: { challengeId: "challenge", nonce: "z".repeat(48), expiresAt: Date.now() + 10_000 },
        };
      }
      return { status: 200, body: { credential: " " + credential } };
    },
  }, {
    challengeUrl: "https://identity.staging.example.test/challenge",
    credentialUrl: "https://identity.staging.example.test/credential",
  });
  assert.equal(await malformedCredentialSource.getCredential(), null, "malformed credential envelope must fail closed");

  console.log("ECS broker worker credential source contract tests: PASS");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
