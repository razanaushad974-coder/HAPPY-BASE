import assert from "node:assert/strict";
import {
  createWorkerInstanceOwnerIdentity,
  runAwsEcsPostgresHappyWorkerProcess,
} from "../../../core/mission/aws-ecs-postgres-happy-worker";

const ownerIdentity = createWorkerInstanceOwnerIdentity();
const taskClaimOwner = ownerIdentity.forTaskClaim();
const dispatchClaimOwner = ownerIdentity.forDispatchClaim();
assert.ok(taskClaimOwner.length > 0, "Worker owner identity must be non-empty.");
assert.equal(
  taskClaimOwner,
  dispatchClaimOwner,
  "Task enqueue and pending-outbox polls must share one worker-instance owner.",
);
assert.equal(Object.isFrozen(ownerIdentity), true, "Owner identity accessors must be immutable.");
const secondWorkerIdentity = createWorkerInstanceOwnerIdentity();
assert.notEqual(
  taskClaimOwner,
  secondWorkerIdentity.forTaskClaim(),
  "Separate worker instances must not share an owner identity.",
);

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
