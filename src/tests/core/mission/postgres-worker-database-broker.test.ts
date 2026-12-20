import type { PgQueryable } from "../../../core/persistence/adapters/postgres-tenant-adapter";
import { PostgresWorkerDatabaseBroker } from "../../../core/mission/postgres-worker-database-broker";
import { createExecutionIdempotencyKeyForBinding, createExecutionPayloadDigest } from "../../../core/mission/durable-scheduler-contract";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
let transactionCount = 0;
let noPendingDispatch = false;
let recoveryPayloadOverride: unknown | undefined;
let recoveryPayloadDigestOverride: string | undefined;
let recoveryIdempotencyKeyOverride: string | undefined;
let recoveryIdempotencyKeyMismatchOverride: string | undefined;
let recoveryCapabilityOverride: string | undefined;
let recoveryActionOverride: string | undefined;
const validRecoveryPayload = { id: "request-1", missionId: "mission-1", taskId: "task-1", capability: "FILE", action: "READ", input: { path: "report.txt" }, requiresApproval: true, approved: true, risk: "HIGH", createdAt: "2026-11-22T00:00:00.000Z" };
const validRecoveryPayloadDigest = createExecutionPayloadDigest(validRecoveryPayload as never);
const validRecoveryIdempotencyKey = createExecutionIdempotencyKeyForBinding(
  { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-1" },
  "mission-1", "task-1", 2, validRecoveryPayload as never,
);

const outboxRow = {
  outbox_id: "outbox-1",
  organization_id: "org-1",
  workspace_id: "workspace-1",
  user_id: "user-1",
  mission_id: "mission-1",
  task_id: "task-1",
  lease_id: "lease-1",
  fencing_token: "4",
  attempt: "2",
  execution_request_id: "request-1",
  idempotency_key: "idem-1",
  capability: "FILE",
  action: "READ",
  payload_digest: "sha256:" + "a".repeat(64),
  payload: { id: "request-1", nested: { immutable: true }, items: [{ value: "safe" }] },
  outcome: {},
  status: "PENDING" as const,
  created_at: "2026-11-22T00:00:00.000Z",
  updated_at: "2026-11-22T00:00:00.000Z",
};

const session = {
  async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
    transactionCount += 1;
    const client: PgQueryable = {
      async query<Row>(sql: string, values: readonly unknown[] = []) {
        calls.push({ sql, values });
        let rows: unknown[];
        if (sql.includes("happy_worker_list_authorized_tenant_scopes(")) {
          rows = [{ worker_principal_id: "worker-principal-1", organization_id: "org-1", workspace_id: "workspace-1", user_id: "user-1" }];
        } else if (sql.includes("happy_worker_claim_next_dispatch_outbox(") && noPendingDispatch) {
          rows = [];
        } else if (sql.includes("happy_worker_claim_mission_task(")) {
          rows = [{
            lease_id: "lease-1", attempt: "2", fencing_token: "4",
            expires_at: "2026-11-22T00:05:00.000Z", task_version: "9",
            execution_request: {
              id: "request-1", missionId: "mission-1", taskId: "task-1",
              capability: "FILE", action: "READ", input: { path: "report.txt", options: { recursive: true }, targets: [{ name: "report" }] },
              targetReference: null, requiresApproval: true, approved: true,
              risk: "HIGH", createdAt: "2026-11-22T00:00:00.000Z",
            },
          }];
        } else if (sql.includes("happy_worker_heartbeat_mission_task_lease(")) {
          rows = [{ expires_at: "2026-11-22T00:06:00.000Z" }];
        } else if (sql.includes("happy_worker_claim_dispatch_attempt(")) {
          rows = [{
            claim_status: "ACQUIRED", outbox_id: "outbox-1", attempt_id: "attempt-1",
            epoch: "1", claim_token: "claim-token-1", owner_id: "worker-instance-1",
            expires_at: "2026-11-22T00:05:00.000Z",
          }];
        } else if (sql.includes("happy_worker_mark_dispatch_provider_start_intent(")) {
          rows = [{
            intent_status: "COMMITTED", outbox_id: "outbox-1", attempt_id: "attempt-1",
            epoch: "1", claim_token: "claim-token-1", owner_id: "worker-instance-1",
            expires_at: "2026-11-22T00:05:00.000Z",
          }];
        } else if (sql.includes("happy_worker_heartbeat_dispatch_attempt(")) {
          rows = [{ heartbeat_status: "RECORDED" }];
        } else if (sql.includes("happy_worker_record_dispatch_attempt_outcome(")) {
          rows = [{ ...outboxRow, status: "ACKNOWLEDGED", outcome: { provider: "provider-1" } }];
        } else if (sql.includes("happy_worker_list_dispatch_recovery_candidates(")) {
          rows = [{
            candidate_status: "RECOVERY_CANDIDATE", outbox_id: "outbox-1",
            capability: recoveryCapabilityOverride ?? "FILE", action: recoveryActionOverride ?? "READ",
            mission_id: "mission-1", task_id: "task-1", execution_request_id: "request-1",
            lease_id: "lease-1", fencing_token: "4", attempt: "2",
            attempt_epoch: "1", attempt_expires_at: "2026-11-22T00:08:00.000Z",
            idempotency_key: recoveryIdempotencyKeyOverride ?? recoveryIdempotencyKeyMismatchOverride ?? validRecoveryIdempotencyKey, payload_digest: recoveryPayloadDigestOverride ?? validRecoveryPayloadDigest,
            payload: recoveryPayloadOverride ?? validRecoveryPayload,
          }];
        } else if (sql.includes("happy_worker_recover_dispatch_attempt(")) {
          rows = [{
            recovery_status: "RECOVERED", outbox_id: "outbox-1", attempt_id: "attempt-2",
            epoch: "2", claim_token: "claim-token-2", owner_id: "db-worker-login",
            expires_at: "2026-11-22T00:10:00.000Z", recovery_capability: "a".repeat(64),
            capability_expires_at: "2026-11-22T00:09:00.000Z",
          }];
        } else if (sql.includes("happy_worker_mark_recovered_provider_start_intent(")) {
          rows = [{
            intent_status: "COMMITTED", outbox_id: "outbox-1", attempt_id: "attempt-2",
            epoch: "2", claim_token: "claim-token-2", owner_id: "db-worker-login",
            expires_at: "2026-11-22T00:10:00.000Z",
          }];
        } else if (sql.includes("happy_worker_heartbeat_recovered_dispatch_attempt(")) {
          rows = [{ heartbeat_status: "RECORDED" }];
        } else if (sql.includes("happy_worker_record_recovered_dispatch_outcome(")) {
          rows = [{ ...outboxRow, status: "ACKNOWLEDGED", outcome: { provider: "provider-1" } }];
        } else if (sql.includes("happy_worker_append_dispatch_reconciliation_evidence(")) {
          rows = [{ evidence_id: "evidence-1" }];
        } else if (sql.includes("happy_worker_list_dispatch_reconciliation_evidence(")) {
          rows = [{
            evidence_id: "evidence-1", outbox_id: "outbox-1", idempotency_key: "idem-1",
            provider_id: "provider-1", observation_status: "UNKNOWN",
            observed_at: "2026-11-22T00:07:00.000Z", observation: { status: "UNKNOWN", details: { provider: "provider-1" } },
          }];
        } else {
          rows = [outboxRow];
        }
        return { rows: rows as Row[], rowCount: rows.length };
      },
    };
    return operation(client);
  },
};

async function run() {
  const broker = new PostgresWorkerDatabaseBroker(session);
  const tenantScope = {
    workerPrincipalId: "worker-principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };

  const authorizedScopes = await broker.listAuthorizedTenantScopes();
  assert(authorizedScopes.length === 1 && authorizedScopes[0].workerPrincipalId === "worker-principal-1" &&
    authorizedScopes[0].organizationId === "org-1" && Object.isFrozen(authorizedScopes),
    "tenant discovery must map a frozen list returned by the session_user-derived RPC");

  const lease = await broker.claimTask({
    tenantScope, missionId: "mission-1", taskId: "task-1",
    ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
  });
  assert(lease.leaseId === "lease-1" && lease.fencingToken === 4 && lease.taskVersion === 9,
    "claimTask must map the fenced lease result");
  assert(lease.executionRequest.id === "request-1" && lease.executionRequest.approved &&
    lease.executionRequest.requiresApproval && lease.executionRequest.risk === "HIGH",
    "claimTask must return only the exact approved execution envelope");
  const executionInput = lease.executionRequest.input as Record<string, unknown>;
  const executionOptions = executionInput.options as Record<string, unknown>;
  const executionTargets = executionInput.targets as Array<Record<string, unknown>>;
  assert(Object.isFrozen(executionInput) && Object.isFrozen(executionOptions) &&
    Object.isFrozen(executionTargets) && Object.isFrozen(executionTargets[0]),
    "execution input JSON must be copied and recursively frozen");

  const heartbeat = await broker.heartbeatLease({
    tenantScope, missionId: "mission-1", taskId: "task-1",
    leaseId: "lease-1", ownerId: "worker-instance-1",
    fencingToken: 4, leaseMilliseconds: 30_000,
  });
  assert(heartbeat === "2026-11-22T00:06:00.000Z", "heartbeat must return the normalized expiry");

  const dispatch = await broker.enqueueDispatch({
    tenantScope, missionId: "mission-1", taskId: "task-1",
    leaseId: "lease-1", ownerId: "worker-instance-1", fencingToken: 4,
    executionRequestId: "request-1", idempotencyKey: "idem-1",
    capability: "FILE", action: "READ",
    payloadDigest: "sha256:" + "a".repeat(64), payload: { id: "request-1" },
  });
  const dispatchNested = dispatch.payload.nested as Record<string, unknown>;
  const dispatchItems = dispatch.payload.items as Array<Record<string, unknown>>;
  assert(dispatch.outboxId === "outbox-1" && Object.isFrozen(dispatch.payload) &&
    Object.isFrozen(dispatchNested) && Object.isFrozen(dispatchItems) &&
    Object.isFrozen(dispatchItems[0]),
    "enqueueDispatch must return a recursively immutable typed outbox snapshot");
  assert(dispatch.payload !== outboxRow.payload &&
    dispatchNested !== outboxRow.payload.nested &&
    dispatchItems !== outboxRow.payload.items &&
    dispatchItems[0] !== outboxRow.payload.items[0] &&
    !Object.isFrozen(outboxRow.payload.nested),
    "database JSON must be defensively copied without freezing or sharing driver-owned objects");

  const nextDispatch = await broker.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" });
  assert(nextDispatch !== null && nextDispatch.outboxId === "outbox-1",
    "claimNextDispatch must atomically return the next eligible outbox row");

  const claimed = await broker.claimDispatch({
    tenantScope, outboxId: "outbox-1", leaseId: "lease-1",
    ownerId: "worker-instance-1", fencingToken: 4,
  });
  assert(claimed.outboxId === "outbox-1", "claimDispatch must return the claimed outbox");

  const attemptClaim = await broker.claimDispatchAttempt({
    tenantScope, outboxId: "outbox-1", ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
  });
  assert(attemptClaim.status === "ACQUIRED" && attemptClaim.fence.epoch === 1,
    "claimDispatchAttempt must return a validated monotonic attempt fence");
  const startIntent = await broker.markDispatchProviderStartIntent({
    tenantScope, fence: attemptClaim.fence, providerId: "provider-1",
  });
  assert(startIntent.status === "COMMITTED" && startIntent.fence.claimToken === "claim-token-1",
    "provider start intent must return the exact committed attempt fence");
  const attemptHeartbeat = await broker.heartbeatDispatchAttempt({
    tenantScope, fence: attemptClaim.fence, leaseMilliseconds: 30_000,
  });
  assert(attemptHeartbeat.status === "RECORDED",
    "attempt heartbeat must preserve the current dispatch fence");
  const attemptOutcome = await broker.recordDispatchAttemptOutcome({
    tenantScope, fence: attemptClaim.fence, leaseId: "lease-1",
    ownerId: "worker-instance-1", fencingToken: 4,
    status: "ACKNOWLEDGED", outcome: { provider: "provider-1" },
  });
  assert(attemptOutcome.status === "ACKNOWLEDGED",
    "attempt outcome must map the atomically persisted outbox result");

  const outcome = await broker.recordDispatchOutcome({
    tenantScope, outboxId: "outbox-1", leaseId: "lease-1",
    ownerId: "worker-instance-1", fencingToken: 4,
    status: "AMBIGUOUS", outcome: { provider: "provider-1", status: "UNKNOWN" },
  });
  assert(outcome.outboxId === "outbox-1", "recordDispatchOutcome must return the persisted outbox");


  const recoveryCandidates = await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  assert(recoveryCandidates.length === 1 && recoveryCandidates[0].outboxId === "outbox-1" &&
    recoveryCandidates[0].status === "RECOVERY_CANDIDATE" &&
    recoveryCandidates[0].executionRequestId === "request-1" &&
    recoveryCandidates[0].status === "RECOVERY_CANDIDATE" &&
    recoveryCandidates[0].attemptEpoch === 1 &&
    recoveryCandidates[0].request.id === "request-1" &&
    recoveryCandidates[0].leaseId === "lease-1" &&
    recoveryCandidates[0].fencingToken === 4 &&
    Object.isFrozen(recoveryCandidates) && Object.isFrozen(recoveryCandidates[0]),
    "recovery discovery must return a bounded immutable selector list");

  recoveryPayloadOverride = {
    id: "request-1", missionId: "foreign-mission", taskId: "task-1",
    capability: "FILE", action: "READ", input: { path: "report.txt" },
    requiresApproval: true, approved: true, risk: "HIGH",
    createdAt: "2026-11-22T00:00:00.000Z",
  };
  let foreignRecoveryRequestRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    foreignRecoveryRequestRejected = true;
  }
  assert(foreignRecoveryRequestRejected,
    "PostgreSQL recovery mapper must reject a persisted request bound to another mission");
  recoveryPayloadOverride = undefined;
  const taskMismatchPayload = {
    id: "request-1", missionId: "mission-1", taskId: "foreign-task",
    capability: "FILE", action: "READ", input: { path: "report.txt" },
    requiresApproval: true, approved: true, risk: "HIGH",
    createdAt: "2026-11-22T00:00:00.000Z",
  };
  recoveryPayloadOverride = taskMismatchPayload;
  let foreignRecoveryTaskRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    foreignRecoveryTaskRejected = true;
  }
  assert(foreignRecoveryTaskRejected,
    "PostgreSQL recovery mapper must reject a persisted request bound to another task");
  recoveryPayloadOverride = undefined;

  recoveryPayloadDigestOverride = "sha256:" + "d".repeat(64);
  let recoveryDigestMismatchRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    recoveryDigestMismatchRejected = true;
  }
  assert(recoveryDigestMismatchRejected,
    "PostgreSQL recovery mapper must reject a payload whose canonical digest differs from the persisted digest");
  recoveryPayloadDigestOverride = undefined;

  recoveryIdempotencyKeyOverride = "not-a-canonical-idempotency-key";
  let malformedRecoveryKeyRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    malformedRecoveryKeyRejected = true;
  }
  assert(malformedRecoveryKeyRejected,
    "PostgreSQL recovery mapper must reject malformed persisted idempotency keys");
  recoveryIdempotencyKeyOverride = undefined;

  recoveryIdempotencyKeyMismatchOverride = "happy-dispatch:v1:" + "c".repeat(64);
  let recoveryKeyBindingMismatchRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    recoveryKeyBindingMismatchRejected = true;
  }
  assert(recoveryKeyBindingMismatchRejected,
    "PostgreSQL recovery mapper must reject a well-formed idempotency key bound to another tenant or attempt");
  recoveryIdempotencyKeyMismatchOverride = undefined;

  recoveryCapabilityOverride = "DATABASE";
  let recoveryCapabilityMismatchRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    recoveryCapabilityMismatchRejected = true;
  }
  assert(recoveryCapabilityMismatchRejected,
    "PostgreSQL recovery mapper must reject a candidate capability that differs from its persisted request");
  recoveryCapabilityOverride = undefined;

  recoveryActionOverride = "WRITE";
  let recoveryActionMismatchRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    recoveryActionMismatchRejected = true;
  }
  assert(recoveryActionMismatchRejected,
    "PostgreSQL recovery mapper must reject a candidate action that differs from its persisted request");
  recoveryActionOverride = undefined;

  let postgresPayloadGetterInvoked = false;
  const hostilePostgresInput = Object.defineProperty({}, "path", {
    enumerable: true,
    get() {
      postgresPayloadGetterInvoked = true;
      throw new Error("POSTGRES_PAYLOAD_GETTER_INVOKED");
    },
  });
  recoveryPayloadOverride = {
    id: "request-1", missionId: "mission-1", taskId: "task-1",
    capability: "FILE", action: "READ", input: hostilePostgresInput,
    requiresApproval: true, approved: true, risk: "HIGH",
    createdAt: "2026-11-22T00:00:00.000Z",
  };
  let hostilePostgresPayloadRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    hostilePostgresPayloadRejected = true;
  }
  assert(hostilePostgresPayloadRejected && !postgresPayloadGetterInvoked,
    "PostgreSQL broker must reject accessor-backed JSON without invoking a getter");
  const cyclicPostgresInput: Record<string, unknown> = {};
  cyclicPostgresInput.self = cyclicPostgresInput;
  recoveryPayloadOverride = {
    id: "request-1", missionId: "mission-1", taskId: "task-1",
    capability: "FILE", action: "READ", input: cyclicPostgresInput,
    requiresApproval: true, approved: true, risk: "HIGH",
    createdAt: "2026-11-22T00:00:00.000Z",
  };
  let cyclicPostgresPayloadRejected = false;
  try {
    await broker.listRecoverableDispatches!({ tenantScope, limit: 10 });
  } catch {
    cyclicPostgresPayloadRejected = true;
  }
  assert(cyclicPostgresPayloadRejected,
    "PostgreSQL broker must reject cyclic JSON payloads before freezing or returning them");
  recoveryPayloadOverride = undefined;

  const recovered = await broker.recoverDispatchAttempt!({
    tenantScope, outboxId: "outbox-1", leaseMilliseconds: 30_000,
  });
  assert(recovered.status === "RECOVERED" && recovered.fence.epoch === 2 &&
    recovered.fence.ownerId === "db-worker-login" &&
    recovered.capability.token === "a".repeat(64) &&
    recovered.capability.expiresAt === "2026-11-22T00:09:00.000Z",
    "recovery claim must return a new attempt fence and one-time capability");

  const recoveredStart = await broker.markRecoveredProviderStartIntent!({
    tenantScope, fence: recovered.fence, capability: recovered.capability, providerId: "provider-1",
  });
  assert(recoveredStart.status === "COMMITTED" && recoveredStart.fence.epoch === 2,
    "recovered provider start must preserve the recovered fence");

  const recoveredHeartbeat = await broker.heartbeatRecoveredDispatchAttempt!({
    tenantScope, fence: recovered.fence, capability: recovered.capability, leaseMilliseconds: 30_000,
  });
  assert(recoveredHeartbeat.status === "RECORDED",
    "recovered heartbeat must use the one-time capability and current fence");

  const recoveredOutcome = await broker.recordRecoveredDispatchOutcome!({
    tenantScope, fence: recovered.fence, capability: recovered.capability,
    status: "ACKNOWLEDGED", outcome: { provider: "provider-1" },
  });
  assert(recoveredOutcome.status === "ACKNOWLEDGED",
    "recovered outcome must use its dedicated recovery-aware RPC");

  const evidenceId = await broker.appendReconciliationEvidence({
    tenantScope, outboxId: "outbox-1", evidenceId: "evidence-1",
    idempotencyKey: "idem-1", providerId: "provider-1",
    observedAt: "2026-11-22T00:07:00.000Z", status: "UNKNOWN",
    observation: { status: "UNKNOWN" },
  });
  assert(evidenceId === "evidence-1", "append evidence must return the persisted evidence ID");

  const evidence = await broker.listReconciliationEvidence({
    tenantScope, outboxId: "outbox-1", missionId: "mission-1",
    taskId: "task-1", executionRequestId: "request-1",
  });
  const evidenceDetails = evidence[0]?.observation.details as Record<string, unknown>;
  assert(evidence.length === 1 && evidence[0].evidenceId === "evidence-1" &&
    Object.isFrozen(evidence[0].observation) && Object.isFrozen(evidenceDetails),
    "list evidence must map recursively immutable scoped evidence rows");

  noPendingDispatch = true;
  const emptyQueue = await broker.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" });
  assert(emptyQueue === null, "an empty dispatch queue must return null without fabricating work");

  assert(calls.length > 0 && transactionCount === calls.length,
    "every fixed broker operation must execute in its own worker transaction");
  for (const call of calls) {
    const placeholders = [...call.sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
    assert(placeholders.length === call.values.length,
      "SQL placeholder count must match the bound argument count");
    assert(call.sql.startsWith("select ") && call.sql.includes("private.happy_worker_"),
      "adapter must call only fixed private worker RPCs");
  }

  const transactionCountBeforeInvalidScope = transactionCount;
  let rejected = false;
  try {
    await broker.claimTask({
      tenantScope: { ...tenantScope, userId: " " },
      missionId: "mission-1", taskId: "task-1",
      ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    });
  } catch {
    rejected = true;
  }
  assert(rejected && transactionCount === transactionCountBeforeInvalidScope,
    "invalid scope selectors must fail before opening a database transaction");

  const invalidRowSession = (row: unknown) => ({
    async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
      const client: PgQueryable = {
        async query<Row>() {
          return { rows: [row as Row], rowCount: 1 };
        },
      };
      return operation(client);
    },
  });
  for (const [label, badRow, invoke] of [
    ["outbox status", { ...outboxRow, status: "UNRECOGNIZED" }, (b: PostgresWorkerDatabaseBroker) =>
      b.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" })],
    ["evidence status", {
      evidence_id: "evidence-1", outbox_id: "outbox-1", idempotency_key: "idem-1",
      provider_id: "provider-1", observation_status: "UNRECOGNIZED",
      observed_at: "2026-11-22T00:07:00.000Z", observation: {},
    }, (b: PostgresWorkerDatabaseBroker) => b.listReconciliationEvidence({
      tenantScope, outboxId: "outbox-1", missionId: "mission-1",
      taskId: "task-1", executionRequestId: "request-1",
    })],
    ["outbox fencing token", { ...outboxRow, fencing_token: "0" }, (b: PostgresWorkerDatabaseBroker) =>
      b.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" })],
    ["outbox attempt", { ...outboxRow, attempt: "0" }, (b: PostgresWorkerDatabaseBroker) =>
      b.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" })],
    ["nested non-JSON payload", { ...outboxRow, payload: { nested: { invalid: Number.NaN } } }, (b: PostgresWorkerDatabaseBroker) =>
      b.claimNextDispatch({ tenantScope, ownerId: "worker-instance-1" })],
    ["lease fencing token", {
      lease_id: "lease-1", attempt: "2", fencing_token: "0",
      expires_at: "2026-11-22T00:05:00.000Z", task_version: "9",
      execution_request: {
        id: "request-1", missionId: "mission-1", taskId: "task-1",
        capability: "FILE", action: "READ", input: {},
        requiresApproval: true, approved: true, risk: "HIGH",
        createdAt: "2026-11-22T00:00:00.000Z",
      },
    }, (b: PostgresWorkerDatabaseBroker) => b.claimTask({
      tenantScope, missionId: "mission-1", taskId: "task-1",
      ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    })],
    ["lease execution request mission binding", {
      lease_id: "lease-1", attempt: "2", fencing_token: "4",
      expires_at: "2026-11-22T00:05:00.000Z", task_version: "9",
      execution_request: {
        id: "request-1", missionId: "foreign-mission", taskId: "task-1",
        capability: "FILE", action: "READ", input: {},
        requiresApproval: true, approved: true, risk: "HIGH",
        createdAt: "2026-11-22T00:00:00.000Z",
      },
    }, (b: PostgresWorkerDatabaseBroker) => b.claimTask({
      tenantScope, missionId: "mission-1", taskId: "task-1",
      ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    })],
    ["lease execution request task binding", {
      lease_id: "lease-1", attempt: "2", fencing_token: "4",
      expires_at: "2026-11-22T00:05:00.000Z", task_version: "9",
      execution_request: {
        id: "request-1", missionId: "mission-1", taskId: "foreign-task",
        capability: "FILE", action: "READ", input: {},
        requiresApproval: true, approved: true, risk: "HIGH",
        createdAt: "2026-11-22T00:00:00.000Z",
      },
    }, (b: PostgresWorkerDatabaseBroker) => b.claimTask({
      tenantScope, missionId: "mission-1", taskId: "task-1",
      ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    })],
  ] as const) {
    let malformedDenied = false;
    try {
      await invoke(new PostgresWorkerDatabaseBroker(invalidRowSession(badRow)));
    } catch {
      malformedDenied = true;
    }
    assert(malformedDenied, `Malformed database ${label} must fail closed.`);
  }

  console.log("PostgreSQL worker database broker contract: PASS");
}

void run();
