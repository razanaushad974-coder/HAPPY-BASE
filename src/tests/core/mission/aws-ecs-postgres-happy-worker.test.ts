import { createAwsEcsPostgresHappyWorker, runAwsEcsPostgresHappyWorkerProcess } from "../../../core/mission/aws-ecs-postgres-happy-worker";
import { TrustedWorkerIdentityProvider } from "../../../core/mission/trusted-worker-identity";
import type { AwsEcsPostgresWorkerRuntime } from "../../../core/mission/aws-ecs-postgres-worker-runtime";
import type { WorkerDatabaseBroker, WorkerTenantScope } from "../../../core/mission/worker-database-broker";

async function main(): Promise<void> {

  const now = 1_800_000_000_000;
  const subject = "aws:happy-staging-worker";
  const identityProvider = new TrustedWorkerIdentityProvider(
    { async getCredential() { return "trusted-test-credential"; } },
    { async verifyCredential() {
      return {
        issuer: "https://sts.amazonaws.com",
        subject,
        audience: "happy-worker",
        issuedAt: Math.floor(now / 1000),
        notBefore: Math.floor(now / 1000),
        expiresAt: Math.floor(now / 1000) + 60,
        tokenId: "test-worker-token",
        environment: "staging",
        capabilities: ["CONTROL", "VERIFY"],
      };
    } },
    {
      issuer: "https://sts.amazonaws.com",
      audience: "happy-worker",
      environment: "staging",
      allowedSubjects: [subject],
      allowedCapabilities: ["CONTROL", "VERIFY"],
      maxCredentialLifetimeSeconds: 60,
      clockSkewSeconds: 0,
    },
    () => now,
  );
  let recoveryDiscoveryCalls = 0;
  const rawBroker = {
    async listRecoverableDispatches() {
      recoveryDiscoveryCalls += 1;
      return [];
    },
    async recoverDispatchAttempt() { throw new Error("No candidate should be claimed."); },
    async markRecoveredProviderStartIntent() { throw new Error("No candidate should start."); },
    async heartbeatRecoveredDispatchAttempt() { throw new Error("No candidate should heartbeat."); },
    async recordRecoveredDispatchOutcome() { throw new Error("No candidate should record an outcome."); },
  } as unknown as WorkerDatabaseBroker;
  const runtime = {
    tenantPersistence: {},
    dependencies: {
      identityProvider,
      principalRegistry: {
        async findByIssuerSubjectEnvironment() {
          return {
            principalId: "staging-worker-principal",
            issuer: "https://sts.amazonaws.com",
            subject,
            audience: "happy-worker",
            environment: "staging",
            enabled: true,
            capabilities: ["CONTROL", "VERIFY"],
          };
        },
      },
      databaseBroker: rawBroker,
      createExecutionInvocationLedger() { return {}; },
    },
    async close() {},
  } as unknown as AwsEcsPostgresWorkerRuntime;
  const recoveredWorker = createAwsEcsPostgresHappyWorker({
    runtime,
    provider: {
      providerId: "test-idempotent-provider",
      supportsIdempotencyKeys: true,
      async dispatch() {
        throw new Error("Provider must not be called when recovery discovery is empty.");
      },
    },
  });
  if (typeof recoveredWorker.worker.runOneRecoveredDispatch !== "function") {
    throw new Error("AWS ECS worker must expose Model B recovered-dispatch polling.");
  }
  const recovery = await recoveredWorker.worker.runOneRecoveredDispatch({
    workerPrincipalId: "staging-worker-principal",
    organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    userId: "33333333-3333-4333-8333-333333333333",
  } satisfies WorkerTenantScope);
  if (recovery.status !== "NO_RECOVERABLE_DISPATCH" || recoveryDiscoveryCalls !== 1) {
    throw new Error("AWS ECS worker did not execute the guarded Model B recovery discovery path.");
  }


  let closed = 0;
  let polls = 0;
  const worker = {
    worker: {
      async listAuthorizedTenantScopes() {
        polls += 1;
        return [];
      },
      async runOnePendingDispatch() {
        return { status: "NO_PENDING_DISPATCH" as const };
      },
    },
    async close() {
      closed += 1;
    },
  };

  const running = runAwsEcsPostgresHappyWorkerProcess({
    worker,
    idleDelayMilliseconds: 5,
    maximumConsecutiveFailures: 3,
  });
  setImmediate(() => {
    process.emit("SIGTERM");
  });
  const result = await running;
  if (result.status !== "STOPPED" || result.reason !== "ABORTED") {
    throw new Error("AWS worker did not stop on SIGTERM.");
  }
  if (closed !== 1 || polls < 1) {
    throw new Error("AWS worker did not poll and close exactly once.");
  }

  console.log("AWS ECS HAPPY worker process shutdown: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
