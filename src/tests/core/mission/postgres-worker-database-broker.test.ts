import type { PgQueryable } from "../../../core/persistence/adapters/postgres-tenant-adapter";
import { PostgresWorkerDatabaseBroker } from "../../../core/mission/postgres-worker-database-broker";

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
let transactionCount = 0;
let noPendingDispatch = false;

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
        } else if (sql.includes("happy_worker_append_dispatch_reconciliation_evidence(")) {
          rows = [{ evidence_id: "evidence-1" }];
        } else if (sql.includes("happy_worker_claim_dispatch_attempt(")) {
          rows = [{ status: "ACQUIRED", outbox_id: "outbox-1", attempt_id: "attempt-1", epoch: "3",
            claim_token: "claim-token-1", owner_id: "worker-instance-1", expires_at: "2026-11-22T00:05:00.000Z" }];
        } else if (sql.includes("happy_worker_mark_dispatch_provider_start_intent(")) {
          rows = [{ status: "COMMITTED", outbox_id: "outbox-1", attempt_id: "attempt-1", epoch: "3",
            claim_token: "claim-token-1", owner_id: "worker-instance-1", expires_at: "2026-11-22T00:05:00.000Z" }];
        } else if (sql.includes("happy_worker_heartbeat_dispatch_attempt(")) {
          rows = [{ status: "RECORDED" }];
        } else if (sql.includes("happy_worker_record_dispatch_attempt_outcome(")) {
          rows = [outboxRow];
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


async function verifyDispatchAttemptStatusMapping() {
  const tenantScope = {
    workerPrincipalId: "worker-principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };
  const fence = {
    outboxId: "outbox-1", attemptId: "attempt-1", epoch: 3,
    claimToken: "claim-token-1", ownerId: "worker-instance-1",
    expiresAt: "2026-11-22T00:05:00.000Z",
  };
  const brokerFor = (status: string) => new PostgresWorkerDatabaseBroker({
    async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
      const client: PgQueryable = {
        async query<Row>() {
          return { rows: [{ status }] as Row[], rowCount: 1 };
        },
      };
      return operation(client);
    },
  });
  for (const status of ["BUSY", "RECONCILIATION_ONLY", "DENIED"] as const) {
    const result = await brokerFor(status).claimDispatchAttempt({
      tenantScope, outboxId: "outbox-1", ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    });
    assert(result.status === status, `claimDispatchAttempt must preserve ${status}`);
  }
  for (const status of ["ALREADY_COMMITTED", "STALE", "EXPIRED", "RECONCILIATION_ONLY", "DENIED"] as const) {
    const result = await brokerFor(status).markDispatchProviderStartIntent({
      tenantScope, fence, providerId: "provider-1",
    });
    assert(result.status === status, `markDispatchProviderStartIntent must preserve ${status}`);
  }
  for (const status of ["RECORDED", "ALREADY_RECORDED", "STALE", "EXPIRED", "CONFLICT", "DENIED", "RECONCILIATION_REQUIRED", "TERMINAL"] as const) {
    const result = await brokerFor(status).heartbeatDispatchAttempt({
      tenantScope, fence, leaseMilliseconds: 30_000,
    });
    assert(result.status === status, `heartbeatDispatchAttempt must preserve ${status}`);
  }
}


async function verifyInvalidDispatchAttemptFencesFailBeforeTransaction() {
  const tenantScope = {
    workerPrincipalId: "worker-principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };
  const validFence = {
    outboxId: "outbox-1", attemptId: "attempt-1", epoch: 3,
    claimToken: "claim-token-1", ownerId: "worker-instance-1",
    expiresAt: "2026-11-22T00:05:00.000Z",
  };
  let transactions = 0;
  const broker = new PostgresWorkerDatabaseBroker({
    async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
      transactions += 1;
      const client: PgQueryable = {
        async query<Row>() { return { rows: [] as Row[], rowCount: 0 }; },
      };
      return operation(client);
    },
  });
  const invalidFences = [
    { ...validFence, epoch: 0 },
    { ...validFence, claimToken: " " },
    { ...validFence, expiresAt: "not-a-date" },
  ];
  for (const fence of invalidFences) {
    for (const invoke of [
      () => broker.markDispatchProviderStartIntent({ tenantScope, fence, providerId: "provider-1" }),
      () => broker.heartbeatDispatchAttempt({ tenantScope, fence, leaseMilliseconds: 30_000 }),
      () => broker.recordDispatchAttemptOutcome({
        tenantScope, fence, leaseId: "lease-1", ownerId: "worker-instance-1",
        fencingToken: 4, status: "AMBIGUOUS", outcome: { reason: "test" },
      }),
    ]) {
      let rejected = false;
      try { await invoke(); } catch { rejected = true; }
      assert(rejected, "invalid attempt fences must be rejected");
    }
  }
  assert(transactions === 0, "invalid attempt fences must fail before opening a database transaction");
}

async function verifyMalformedAttemptOutcomesFailBeforeTransaction() {
  const tenantScope = {
    workerPrincipalId: "worker-principal-1",
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  };
  const fence = {
    outboxId: "outbox-1", attemptId: "attempt-1", epoch: 3,
    claimToken: "claim-token-1", ownerId: "worker-instance-1",
    expiresAt: "2026-11-22T00:05:00.000Z",
  };
  let transactions = 0;
  const broker = new PostgresWorkerDatabaseBroker({
    async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
      transactions += 1;
      const client: PgQueryable = {
        async query<Row>() { return { rows: [outboxRow as Row], rowCount: 1 }; },
      };
      return operation(client);
    },
  });
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const invalidInputs = [
    { status: "UNRECOGNIZED", outcome: { reason: "bad-status" } },
    { status: "AMBIGUOUS", outcome: cyclic },
    { status: "AMBIGUOUS", outcome: { detail: "x".repeat(1_000_001) } },
  ];
  for (const invalid of invalidInputs) {
    let rejected = false;
    try {
      await broker.recordDispatchAttemptOutcome({
        tenantScope, fence, leaseId: "lease-1", ownerId: "worker-instance-1",
        fencingToken: 4, status: invalid.status as never, outcome: invalid.outcome as never,
      });
    } catch {
      rejected = true;
    }
    assert(rejected, "malformed, cyclic, or oversized dispatch attempt outcomes must be rejected");
  }
  assert(transactions === 0, "invalid dispatch attempt outcomes must fail before opening a database transaction");
}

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

  const outcome = await broker.recordDispatchOutcome({
    tenantScope, outboxId: "outbox-1", leaseId: "lease-1",
    ownerId: "worker-instance-1", fencingToken: 4,
    status: "AMBIGUOUS", outcome: { provider: "provider-1", status: "UNKNOWN" },
  });
  assert(outcome.outboxId === "outbox-1", "recordDispatchOutcome must return the persisted outbox");

  const attempt = await broker.claimDispatchAttempt({
    tenantScope, outboxId: "outbox-1", ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
  });
  assert(attempt.status === "ACQUIRED" && attempt.fence.attemptId === "attempt-1" &&
    attempt.fence.epoch === 3 && attempt.fence.claimToken === "claim-token-1",
    "claimDispatchAttempt must map a complete immutable attempt fence");

  if (attempt.status !== "ACQUIRED") throw new Error("expected an acquired dispatch attempt");
  const startIntent = await broker.markDispatchProviderStartIntent({
    tenantScope, fence: attempt.fence, providerId: "provider-1",
  });
  assert(startIntent.status === "COMMITTED" && startIntent.fence.claimToken === attempt.fence.claimToken,
    "provider start intent must return the exact committed fence");

  const attemptHeartbeat = await broker.heartbeatDispatchAttempt({
    tenantScope, fence: attempt.fence, leaseMilliseconds: 30_000,
  });
  assert(attemptHeartbeat.status === "RECORDED",
    "dispatch attempt heartbeat must map the durable status");

  const attemptOutcome = await broker.recordDispatchAttemptOutcome({
    tenantScope, fence: attempt.fence, leaseId: "lease-1", ownerId: "worker-instance-1",
    fencingToken: 4, status: "AMBIGUOUS", outcome: { reason: "provider-timeout" },
  });
  assert(attemptOutcome.outboxId === "outbox-1",
    "attempt outcome must return the transactionally updated outbox row");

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

  assert(transactionCount === 14 && calls.length === 14,
    "every fixed broker operation must execute in its own worker transaction");
  for (const call of calls) {
    const placeholders = [...call.sql.matchAll(/\$(\d+)/g)].map((match) => Number(match[1]));
    assert(placeholders.length === call.values.length,
      "SQL placeholder count must match the bound argument count");
    assert(call.sql.startsWith("select ") && call.sql.includes("private.happy_worker_"),
      "adapter must call only fixed private worker RPCs");
  }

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
  assert(rejected && transactionCount === 14,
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
    ["dispatch attempt fence", {
      status: "ACQUIRED", outbox_id: "outbox-1", attempt_id: "attempt-1",
      epoch: "0", claim_token: "claim-token-1", owner_id: "worker-instance-1",
      expires_at: "2026-11-22T00:05:00.000Z",
    }, (b: PostgresWorkerDatabaseBroker) => b.claimDispatchAttempt({
      tenantScope, outboxId: "outbox-1", ownerId: "worker-instance-1", leaseMilliseconds: 30_000,
    })],
    ["dispatch start intent status", { status: "UNKNOWN" },
      (b: PostgresWorkerDatabaseBroker) => b.markDispatchProviderStartIntent({
        tenantScope,
        fence: { outboxId: "outbox-1", attemptId: "attempt-1", epoch: 3,
          claimToken: "claim-token-1", ownerId: "worker-instance-1",
          expiresAt: "2026-11-22T00:05:00.000Z" },
        providerId: "provider-1",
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

  await verifyDispatchAttemptStatusMapping();
  await verifyInvalidDispatchAttemptFencesFailBeforeTransaction();
  await verifyMalformedAttemptOutcomesFailBeforeTransaction();
  console.log("PostgreSQL worker database broker contract: PASS");
}

void run();
