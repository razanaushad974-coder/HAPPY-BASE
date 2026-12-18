import { createAwsEcsPostgresHappyWorker, runAwsEcsPostgresHappyWorkerProcess } from "../../../core/mission/aws-ecs-postgres-happy-worker";
import type { AwsEcsPostgresWorkerRuntime } from "../../../core/mission/aws-ecs-postgres-worker-runtime";
import type { AsyncTenantPersistenceAdapter } from "../../../core/persistence/async-tenant-repository";

async function main(): Promise<void> {
  let runtimeClosed = 0;
  const runtime = {
    dependencies: {
      identityProvider: null,
      principalRegistry: null,
      databaseBroker: null,
      createExecutionInvocationLedger() {
        throw new Error("Ledger must be created only for a tenant-scoped dispatch.");
      },
    },
    tenantPersistence: {} as AsyncTenantPersistenceAdapter,
    async close() {
      runtimeClosed += 1;
    },
  } as unknown as AwsEcsPostgresWorkerRuntime;
  const composed = createAwsEcsPostgresHappyWorker({ runtime });
  await composed.close();
  if (runtimeClosed !== 1) {
    throw new Error("AI-only AWS worker composition did not close its runtime exactly once.");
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
