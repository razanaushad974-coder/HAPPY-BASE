import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { runAwsEcsPostgresHappyWorkerProcess } from "../../../core/mission/aws-ecs-postgres-happy-worker";

const workerFactorySource = readFileSync(
  "src/core/mission/aws-ecs-postgres-happy-worker.ts",
  "utf8",
);
assert.match(workerFactorySource, /const workerOwnerId = randomUUID\(\);/);
assert.equal(
  [...workerFactorySource.matchAll(/ownerId: workerOwnerId/g)].length,
  2,
  "Task enqueue and pending-outbox polls must share the worker-instance owner.",
);
assert.doesNotMatch(workerFactorySource, /ownerId: randomUUID\(\)/);

async function main(): Promise<void> {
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
