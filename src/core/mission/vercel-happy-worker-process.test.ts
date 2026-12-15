import assert from "node:assert/strict";

import { runVercelHappyWorkerProcess } from "./vercel-happy-worker-process";
import type { WorkerTenantScope } from "./worker-database-broker";

const scopeA: WorkerTenantScope = {
  workerPrincipalId: "principal-a",
  organizationId: "org-a",
  workspaceId: "workspace-a",
  userId: "user-a",
};
const scopeB: WorkerTenantScope = {
  workerPrincipalId: "principal-a",
  organizationId: "org-b",
  workspaceId: "workspace-b",
  userId: "user-b",
};

async function main() {
  const controller = new AbortController();
  const visited: string[] = [];
  let calls = 0;
  const result = await runVercelHappyWorkerProcess({
    signal: controller.signal,
    worker: {
      async runOnePendingDispatch(scope) {
        visited.push(scope.organizationId);
        calls += 1;
        if (calls === 1) return { status: "NO_PENDING_DISPATCH" };
        controller.abort();
        return { status: "PROCESSED", outboxId: "outbox-1", result: { status: "RECORDED", outcome: "ACKNOWLEDGED" } };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeB]; } },
    sleep: async () => { throw new Error("successful dispatch must not idle before next poll"); },
  });
  assert.equal(result.status, "STOPPED");
  assert.equal(calls, 2, "tenant scan must stop after first processed dispatch");
  assert.deepEqual(visited, ["org-a", "org-b"], "tenant scopes must be processed sequentially");

  const fairnessController = new AbortController();
  const fairnessVisited: string[] = [];
  let fairnessCalls = 0;
  const fairness = await runVercelHappyWorkerProcess({
    signal: fairnessController.signal,
    worker: {
      async runOnePendingDispatch(scope) {
        fairnessVisited.push(scope.organizationId);
        fairnessCalls += 1;
        if (fairnessCalls === 2) fairnessController.abort();
        return {
          status: "PROCESSED",
          outboxId: `outbox-${fairnessCalls}`,
          result: { status: "RECORDED", outcome: "ACKNOWLEDGED" },
        };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeB]; } },
    sleep: async () => { throw new Error("processed work must immediately rotate to the next tenant"); },
  });
  assert.equal(fairness.status, "STOPPED");
  assert.deepEqual(
    fairnessVisited,
    ["org-a", "org-b"],
    "a continuously busy tenant must not starve the next authorized tenant",
  );

  const recoveryController = new AbortController();
  const recoveryOrder: string[] = [];
  const recovered = await runVercelHappyWorkerProcess({
    signal: recoveryController.signal,
    worker: {
      async runOneRecoveredDispatch() {
        recoveryOrder.push("recovery");
        recoveryController.abort();
        return {
          status: "PROCESSED",
          outboxId: "recovered-outbox",
          result: { status: "RECORDED", outcome: "ACKNOWLEDGED" },
        };
      },
      async runOnePendingDispatch() {
        recoveryOrder.push("pending");
        return { status: "NO_PENDING_DISPATCH" };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA]; } },
    sleep: async () => { throw new Error("recovered dispatch should continue without idle delay"); },
  });
  assert.equal(recovered.status, "STOPPED");
  assert.deepEqual(recoveryOrder, ["recovery"],
    "worker must run recovered dispatch before pending dispatch and stop after recovered work");

  const reconciliationController = new AbortController();
  const reconciliationOrder: string[] = [];
  const reconciliation = await runVercelHappyWorkerProcess({
    signal: reconciliationController.signal,
    idleDelayMilliseconds: 10,
    worker: {
      async runOneRecoveredDispatch() {
        reconciliationOrder.push("recovery");
        return { status: "RECONCILIATION_REQUIRED", outboxId: "started-outbox" };
      },
      async runOnePendingDispatch() {
        reconciliationOrder.push("pending");
        return { status: "NO_PENDING_DISPATCH" };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA]; } },
    sleep: async (milliseconds) => {
      assert.equal(milliseconds, 10);
      reconciliationController.abort();
    },
  });
  assert.equal(reconciliation.status, "STOPPED");
  if (reconciliation.status === "STOPPED") assert.equal(reconciliation.reason, "ABORTED");
  assert.deepEqual(reconciliationOrder, ["recovery", "pending"],
    "reconciliation-only outbox must not block unrelated pending queue checks");

  const readyController = new AbortController();
  const readyCalls: string[] = [];
  const readyTask = await runVercelHappyWorkerProcess({
    signal: readyController.signal,
    worker: {
      async runOnePendingDispatch(scope) {
        readyCalls.push(`outbox:${scope.organizationId}`);
        return { status: "NO_PENDING_DISPATCH" };
      },
      async runOneReadyTask(scope) {
        readyCalls.push(`ready:${scope.organizationId}`);
        readyController.abort();
        return {
          status: "PROCESSED",
          outboxId: "ready-task-outbox",
          result: { status: "RECORDED", outcome: "ACKNOWLEDGED" },
        };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA]; } },
    sleep: async () => { throw new Error("ready task should execute without an idle delay"); },
  });
  assert.equal(readyTask.status, "STOPPED");
  assert.deepEqual(
    readyCalls,
    ["outbox:org-a", "ready:org-a"],
    "worker must recover pending outbox work first, then discover a new ready mission task",
  );

  const ineligibleController = new AbortController();
  const ineligibleVisited: string[] = [];
  const ineligibleScan = await runVercelHappyWorkerProcess({
    signal: ineligibleController.signal,
    worker: {
      async runOnePendingDispatch(scope) {
        ineligibleVisited.push(`pending:${scope.organizationId}`);
        return { status: "NO_PENDING_DISPATCH" };
      },
      async runOneReadyTask(scope) {
        ineligibleVisited.push(`ready:${scope.organizationId}`);
        if (scope.organizationId === "org-a") {
          return { status: "NO_ELIGIBLE_AI_TASK" };
        }
        ineligibleController.abort();
        return {
          status: "PROCESSED",
          outboxId: "tenant-b-ready-task",
          result: { status: "RECORDED", outcome: "ACKNOWLEDGED" },
        };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeB]; } },
    sleep: async () => { throw new Error("tenant B work must not be hidden by tenant A's ineligible tasks"); },
  });
  assert.equal(ineligibleScan.status, "STOPPED");
  assert.deepEqual(
    ineligibleVisited,
    ["pending:org-a", "ready:org-a", "pending:org-b", "ready:org-b"],
    "NO_ELIGIBLE_AI_TASK for one tenant must not starve ready work in later authorized tenants",
  );

  const idleController = new AbortController();
  let idleSleeps = 0;
  const idle = await runVercelHappyWorkerProcess({
    signal: idleController.signal,
    idleDelayMilliseconds: 10,
    worker: { async runOnePendingDispatch() { return { status: "NO_PENDING_DISPATCH" }; } },
    tenantScopes: { async listAuthorizedTenantScopes() { return []; } },
    sleep: async (milliseconds) => {
      assert.equal(milliseconds, 10);
      idleSleeps += 1;
      idleController.abort();
    },
  });
  assert.equal(idle.status, "STOPPED");
  if (idle.status === "STOPPED") assert.equal(idle.reason, "ABORTED");
  assert.equal(idleSleeps, 1, "empty grant index must idle instead of hot-looping");

  const brokerSourceController = new AbortController();
  let brokerSourcePolls = 0;
  const brokerSource = await runVercelHappyWorkerProcess({
    signal: brokerSourceController.signal,
    worker: {
      async listAuthorizedTenantScopes() { return [scopeA]; },
      async runOnePendingDispatch() { brokerSourcePolls += 1; return { status: "NO_PENDING_DISPATCH" }; },
    },
    sleep: async () => { brokerSourceController.abort(); },
  });
  assert.equal(brokerSource.status, "STOPPED");
  assert.equal(brokerSourcePolls, 1,
    "worker should use its guarded database tenant-scope source when no external source is supplied");

  const denied = await runVercelHappyWorkerProcess({
    signal: new AbortController().signal,
    maximumConsecutiveFailures: 3,
    worker: { async runOnePendingDispatch() { return { status: "DENIED", reason: "PRINCIPAL_NOT_AUTHORIZED" }; } },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeB]; } },
    sleep: async () => { throw new Error("identity denial must stop immediately"); },
  });
  assert.equal(denied.status, "STOPPED");
  if (denied.status === "STOPPED") assert.equal(denied.reason, "WORKER_IDENTITY_DENIED");

  const duplicate = await runVercelHappyWorkerProcess({
    signal: new AbortController().signal,
    maximumConsecutiveFailures: 1,
    worker: { async runOnePendingDispatch() { throw new Error("must not dispatch invalid scopes"); } },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeA]; } },
    sleep: async () => undefined,
  });
  assert.equal(duplicate.status, "STOPPED");
  if (duplicate.status === "STOPPED") {
    assert.equal(duplicate.reason, "FAILURE_LIMIT_REACHED");
    assert.equal(duplicate.lastFailure, "WORKER_ITERATION_THROWN");
  }

  assert.throws(() => runVercelHappyWorkerProcess({
    signal: new AbortController().signal,
    maximumTenantScopesPerPoll: 0,
    worker: { async runOnePendingDispatch() { return { status: "NO_PENDING_DISPATCH" }; } },
    tenantScopes: { async listAuthorizedTenantScopes() { return []; } },
  }), /maximumTenantScopesPerPoll/);

  const candidateLimitController = new AbortController();
  let candidateLimitPendingCalls = 0;
  let candidateLimitReadyCalls = 0;
  let candidateLimitSleeps = 0;
  const candidateLimit = await runVercelHappyWorkerProcess({
    signal: candidateLimitController.signal,
    worker: {
      async runOnePendingDispatch() {
        candidateLimitPendingCalls += 1;
        return { status: "NO_PENDING_DISPATCH" };
      },
      async runOneReadyTask() {
        candidateLimitReadyCalls += 1;
        return {
          status: "SCHEDULER_CANDIDATE_LIMIT_REACHED",
          candidatesAttempted: 25,
          candidatesAvailable: 87,
        };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA, scopeB]; } },
    sleep: async () => { candidateLimitSleeps += 1; },
  });
  assert.equal(candidateLimit.status, "STOPPED");
  if (candidateLimit.status === "STOPPED") {
    assert.equal(candidateLimit.reason, "SCHEDULER_CANDIDATE_LIMIT_REACHED");
    assert.equal(candidateLimit.candidatesAttempted, 25);
    assert.equal(candidateLimit.candidatesAvailable, 87);
  }
  assert.equal(candidateLimitPendingCalls, 1,
    "candidate cap must stop before scanning another tenant's pending queue");
  assert.equal(candidateLimitReadyCalls, 1,
    "candidate cap must be surfaced after one bounded ready-task scan");
  assert.equal(candidateLimitSleeps, 0,
    "candidate cap is operator-visible stop, not an idle retry");

  const discoveryFailureController = new AbortController();
  let pendingAfterDiscoveryFailure = 0;
  let discoveryFailureSleeps = 0;
  const discoveryFailure = await runVercelHappyWorkerProcess({
    signal: discoveryFailureController.signal,
    maximumConsecutiveFailures: 1,
    worker: {
      async runOneRecoveredDispatch() {
        return { status: "RECOVERY_DISCOVERY_FAILED" };
      },
      async runOnePendingDispatch() {
        pendingAfterDiscoveryFailure += 1;
        return { status: "NO_PENDING_DISPATCH" };
      },
    },
    tenantScopes: { async listAuthorizedTenantScopes() { return [scopeA]; } },
    sleep: async () => { discoveryFailureSleeps += 1; },
  });
  assert.equal(discoveryFailure.status, "STOPPED");
  if (discoveryFailure.status === "STOPPED") {
    assert.equal(discoveryFailure.reason, "FAILURE_LIMIT_REACHED");
    assert.equal(discoveryFailure.lastFailure, "RECOVERY_DISCOVERY_FAILED");
  }
  assert.equal(pendingAfterDiscoveryFailure, 0,
    "failed recovery discovery must not allow the worker to start unrelated pending work");
  assert.equal(discoveryFailureSleeps, 0,
    "failure limit must stop immediately without retrying the failed recovery poll");

  console.log("Vercel HAPPY worker process tests: PASS");
}

void main();
