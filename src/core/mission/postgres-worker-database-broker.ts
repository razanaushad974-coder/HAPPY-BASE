import type { PgQueryable } from "../persistence/adapters/postgres-tenant-adapter";
import type { ExecutionRequest } from "../execution/types";
import { createExecutionIdempotencyKeyForBinding, createExecutionPayloadDigest } from "./durable-scheduler-contract";
import type {
  DispatchAttemptFence,
  DispatchAttemptClaimResult,
  ProviderStartIntentResult,
  DispatchAttemptRecordResult,
} from "./dispatch-attempt-runtime-gate";
import type {
  WorkerDatabaseBroker,
  DispatchRecoveryClaimResult,
  DispatchRecoveryCapability,
  DispatchRecoveryIntentResult,
  RecoverableDispatchCandidate,
  WorkerDispatchOutbox,
  WorkerReconciliationEvidence,
  WorkerTaskLease,
  WorkerTenantScope,
} from "./worker-database-broker";

export interface WorkerDatabaseSessionProvider {
  /** Must establish the dedicated worker LOGIN session and a bounded transaction. */
  withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T>;
}

export class PostgresWorkerDatabaseBrokerError extends Error {
  constructor(readonly code: "WORKER_BROKER_RPC_EMPTY_RESULT" | "WORKER_BROKER_INVALID_DATABASE_ROW") {
    super(code);
    this.name = "PostgresWorkerDatabaseBrokerError";
  }
}

interface WorkerScopeRow {
  workerPrincipalId: string;
  organizationId: string;
  workspaceId: string;
  userId: string;
}

interface TenantScopeRow {
  worker_principal_id: string;
  organization_id: string;
  workspace_id: string;
  user_id: string;
}

interface LeaseRow {
  lease_id: string;
  attempt: number | string;
  fencing_token: number | string;
  expires_at: string | Date;
  task_version: number | string;
  execution_request: unknown;
}

interface OutboxRow {
  outbox_id: string;
  organization_id: string;
  workspace_id: string;
  user_id: string;
  mission_id: string;
  task_id: string;
  lease_id: string;
  fencing_token: number | string;
  attempt: number | string;
  execution_request_id: string;
  idempotency_key: string;
  capability: string;
  action: string;
  payload_digest: string;
  payload: Record<string, unknown>;
  outcome: Record<string, unknown>;
  status: WorkerDispatchOutbox["status"];
  created_at: string | Date;
  updated_at: string | Date;
}

interface EvidenceRow {
  evidence_id: string;
  outbox_id: string;
  idempotency_key: string;
  provider_id: string;
  observation_status: WorkerReconciliationEvidence["observationStatus"];
  observed_at: string | Date;
  observation: Record<string, unknown>;
}

function nonEmpty(value: string, field: string): string {
  if (typeof value !== "string" || value.trim().length === 0) {
    throw new TypeError(`Invalid worker broker field: ${field}`);
  }
  return value;
}

function positiveInteger(value: number, field: string): number {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new TypeError(`Invalid worker broker integer: ${field}`);
  }
  return value;
}

function scopeValues(scope: WorkerScopeRow): string[] {
  return [
    nonEmpty(scope.workerPrincipalId, "workerPrincipalId"),
    nonEmpty(scope.organizationId, "organizationId"),
    nonEmpty(scope.workspaceId, "workspaceId"),
    nonEmpty(scope.userId, "userId"),
  ];
}

function integer(value: number | string, field: string): number {
  const parsed = typeof value === "number" ? value : Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < 0) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return parsed;
}

function enumValue<const T extends readonly string[]>(
  value: unknown,
  allowed: T,
): T[number] {
  if (typeof value !== "string" || !allowed.includes(value)) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return value as T[number];
}

const OUTBOX_STATUSES = [
  "PENDING", "DISPATCHED", "ACKNOWLEDGED", "AMBIGUOUS", "FAILED", "RECONCILIATION_REQUIRED",
] as const;
const EVIDENCE_STATUSES = ["SUCCEEDED", "FAILED", "PROCESSING", "NOT_FOUND", "UNKNOWN"] as const;

function iso(value: string | Date, field: string): string {
  const parsed = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return parsed.toISOString();
}

function one<Row>(rows: readonly Row[]): Row {
  if (rows.length !== 1) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_RPC_EMPTY_RESULT");
  }
  return rows[0];
}

/**
 * Copies and recursively freezes JSON values returned by PostgreSQL. A shallow
 * Object.freeze is insufficient for nested execution inputs and outbox payloads:
 * a provider could otherwise mutate data after its digest/idempotency boundary.
 */
function immutableJsonRecord(value: unknown): Readonly<Record<string, unknown>> {
  let visited = 0;
  const ancestors = new Set<object>();
  const invalid = (): never => {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  };
  const copyJson = (item: unknown, depth: number): unknown => {
    visited += 1;
    if (visited > 20_000 || depth > 64) return invalid();
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number") return Number.isFinite(item) ? item : invalid();
    if (!item || typeof item !== "object" || ancestors.has(item)) return invalid();
    try {
      if (Array.isArray(item)) {
        if (Object.getPrototypeOf(item) !== Array.prototype || Object.getOwnPropertySymbols(item).length) {
          return invalid();
        }
        const descriptors = Object.getOwnPropertyDescriptors(item as object);
        const lengthDescriptor = descriptors.length;
        const rawLength = lengthDescriptor && "value" in lengthDescriptor
          ? lengthDescriptor.value
          : undefined;
        if (typeof rawLength !== "number" || !Number.isSafeInteger(rawLength) ||
            rawLength < 0 || rawLength > 20_000) return invalid();
        const length = rawLength;
        const keys = Object.keys(descriptors).filter((key) => key !== "length");
        if (keys.length !== length) return invalid();
        ancestors.add(item);
        const output: unknown[] = [];
        for (let index = 0; index < length; index += 1) {
          const descriptor = descriptors[String(index)];
          if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set ||
              !descriptor.enumerable) {
            ancestors.delete(item);
            return invalid();
          }
          output.push(copyJson(descriptor.value, depth + 1));
        }
        ancestors.delete(item);
        return Object.freeze(output);
      }
      const prototype = Object.getPrototypeOf(item);
      if ((prototype !== Object.prototype && prototype !== null) ||
          Object.getOwnPropertySymbols(item).length) return invalid();
      const descriptors = Object.getOwnPropertyDescriptors(item);
      ancestors.add(item);
      const copy: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
      for (const [key, descriptor] of Object.entries(descriptors)) {
        if (!("value" in descriptor) || descriptor.get || descriptor.set || !descriptor.enumerable) {
          ancestors.delete(item);
          return invalid();
        }
        copy[key] = copyJson(descriptor.value, depth + 1);
      }
      ancestors.delete(item);
      return Object.freeze(copy);
    } catch {
      return invalid();
    }
  };

  if (!value || typeof value !== "object" || Array.isArray(value)) return invalid();
  return copyJson(value, 0) as Readonly<Record<string, unknown>>;
}

function mapApprovedExecutionRequest(
  value: unknown,
  expectedMissionId: string,
  expectedTaskId: string,
): ExecutionRequest {
  const row = immutableJsonRecord(value);
  const capabilities = ["CODE", "FILE", "API", "BROWSER", "SHELL", "DATABASE", "AI", "DEPLOYMENT", "PUBLISH", "AUTOMATION"];
  if (typeof row.id !== "string" || !row.id.trim() ||
      typeof row.missionId !== "string" || row.missionId !== expectedMissionId ||
      typeof row.taskId !== "string" || row.taskId !== expectedTaskId ||
      typeof row.capability !== "string" || !capabilities.includes(row.capability) ||
      typeof row.action !== "string" || !row.action.trim() ||
      !row.input || typeof row.input !== "object" || Array.isArray(row.input) ||
      row.requiresApproval !== true || row.approved !== true || row.risk !== "HIGH" ||
      typeof row.createdAt !== "string" || !Number.isFinite(Date.parse(row.createdAt)) ||
      (row.targetReference !== null && row.targetReference !== undefined &&
        (typeof row.targetReference !== "object" || Array.isArray(row.targetReference)))) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return Object.freeze({
    id: row.id,
    missionId: row.missionId,
    taskId: row.taskId,
    capability: row.capability as ExecutionRequest["capability"],
    action: row.action,
    input: row.input,
    ...(row.targetReference ? { targetReference: row.targetReference as ExecutionRequest["targetReference"] } : {}),
    requiresApproval: true,
    approved: true,
    risk: "HIGH",
    createdAt: new Date(row.createdAt).toISOString(),
  });
}

function mapLease(
  row: LeaseRow,
  expectedMissionId: string,
  expectedTaskId: string,
): WorkerTaskLease {
  return Object.freeze({
    leaseId: nonEmpty(row.lease_id, "lease_id"),
    attempt: positiveInteger(integer(row.attempt, "attempt"), "attempt"),
    fencingToken: positiveInteger(integer(row.fencing_token, "fencing_token"), "fencing_token"),
    expiresAt: iso(row.expires_at, "expires_at"),
    taskVersion: positiveInteger(integer(row.task_version, "task_version"), "task_version"),
    executionRequest: mapApprovedExecutionRequest(row.execution_request, expectedMissionId, expectedTaskId),
  });
}

function mapOutbox(row: OutboxRow): WorkerDispatchOutbox {
  if (!row.payload || typeof row.payload !== "object" || Array.isArray(row.payload) ||
      !row.outcome || typeof row.outcome !== "object" || Array.isArray(row.outcome)) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return Object.freeze({
    outboxId: nonEmpty(row.outbox_id, "outbox_id"),
    organizationId: nonEmpty(row.organization_id, "organization_id"),
    workspaceId: nonEmpty(row.workspace_id, "workspace_id"),
    userId: nonEmpty(row.user_id, "user_id"),
    missionId: nonEmpty(row.mission_id, "mission_id"),
    taskId: nonEmpty(row.task_id, "task_id"),
    leaseId: nonEmpty(row.lease_id, "lease_id"),
    fencingToken: positiveInteger(integer(row.fencing_token, "fencing_token"), "fencing_token"),
    attempt: positiveInteger(integer(row.attempt, "attempt"), "attempt"),
    executionRequestId: nonEmpty(row.execution_request_id, "execution_request_id"),
    idempotencyKey: nonEmpty(row.idempotency_key, "idempotency_key"),
    capability: nonEmpty(row.capability, "capability"),
    action: nonEmpty(row.action, "action"),
    payloadDigest: nonEmpty(row.payload_digest, "payload_digest"),
    payload: immutableJsonRecord(row.payload),
    outcome: immutableJsonRecord(row.outcome),
    status: enumValue(row.status, OUTBOX_STATUSES),
    createdAt: iso(row.created_at, "created_at"),
    updatedAt: iso(row.updated_at, "updated_at"),
  });
}

function mapEvidence(row: EvidenceRow): WorkerReconciliationEvidence {
  if (!row.observation || typeof row.observation !== "object" || Array.isArray(row.observation)) {
    throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
  }
  return Object.freeze({
    evidenceId: nonEmpty(row.evidence_id, "evidence_id"),
    outboxId: nonEmpty(row.outbox_id, "outbox_id"),
    idempotencyKey: nonEmpty(row.idempotency_key, "idempotency_key"),
    providerId: nonEmpty(row.provider_id, "provider_id"),
    observationStatus: enumValue(row.observation_status, EVIDENCE_STATUSES),
    observedAt: iso(row.observed_at, "observed_at"),
    observation: immutableJsonRecord(row.observation),
  });
}

/**
 * Fixed SQL adapter for the worker-only candidate RPCs. It has no generic SQL
 * surface and always executes inside PostgresWorkerDatabaseSessionProvider.
 * The corresponding candidate SQL must be installed and granted by an
 * explicitly approved operator before this adapter can work against a DB.
 */
export class PostgresWorkerDatabaseBroker implements WorkerDatabaseBroker {
  constructor(private readonly sessions: WorkerDatabaseSessionProvider) {}

  async listAuthorizedTenantScopes(): Promise<readonly WorkerTenantScope[]> {
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<TenantScopeRow>(
        "select * from private.happy_worker_list_authorized_tenant_scopes()",
      );
      if (result.rows.length > 2_000) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const scopes = result.rows.map((row) => Object.freeze({
        workerPrincipalId: nonEmpty(row.worker_principal_id, "worker_principal_id"),
        organizationId: nonEmpty(row.organization_id, "organization_id"),
        workspaceId: nonEmpty(row.workspace_id, "workspace_id"),
        userId: nonEmpty(row.user_id, "user_id"),
      }));
      const seen = new Set(scopes.map((scope) =>
        [scope.workerPrincipalId, scope.organizationId, scope.workspaceId, scope.userId].join("\\u0000"),
      ));
      if (seen.size !== scopes.length) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      return Object.freeze(scopes);
    });
  }

  async claimTask(input: Parameters<WorkerDatabaseBroker["claimTask"]>[0]): Promise<WorkerTaskLease> {
    const scope = scopeValues(input.tenantScope);
    nonEmpty(input.missionId, "missionId");
    nonEmpty(input.taskId, "taskId");
    nonEmpty(input.ownerId, "ownerId");
    positiveInteger(input.leaseMilliseconds, "leaseMilliseconds");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<LeaseRow>(
        "select * from private.happy_worker_claim_mission_task($1,$2,$3,$4,$5,$6,$7,$8)",
        [...scope, input.missionId, input.taskId, input.ownerId, input.leaseMilliseconds],
      );
      return mapLease(one(result.rows), input.missionId, input.taskId);
    });
  }

  async heartbeatLease(input: Parameters<WorkerDatabaseBroker["heartbeatLease"]>[0]): Promise<string> {
    const scope = scopeValues(input.tenantScope);
    nonEmpty(input.missionId, "missionId");
    nonEmpty(input.taskId, "taskId");
    nonEmpty(input.leaseId, "leaseId");
    nonEmpty(input.ownerId, "ownerId");
    positiveInteger(input.fencingToken, "fencingToken");
    positiveInteger(input.leaseMilliseconds, "leaseMilliseconds");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{ expires_at: string | Date }>(
        "select private.happy_worker_heartbeat_mission_task_lease($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as expires_at",
        [...scope, input.missionId, input.taskId, input.leaseId, input.ownerId, input.fencingToken, input.leaseMilliseconds],
      );
      return iso(one(result.rows).expires_at, "expires_at");
    });
  }

  async enqueueDispatch(input: Parameters<WorkerDatabaseBroker["enqueueDispatch"]>[0]): Promise<WorkerDispatchOutbox> {
    const scope = scopeValues(input.tenantScope);
    for (const [field, value] of Object.entries({
      missionId: input.missionId, taskId: input.taskId, leaseId: input.leaseId,
      ownerId: input.ownerId, executionRequestId: input.executionRequestId,
      idempotencyKey: input.idempotencyKey, capability: input.capability,
      action: input.action, payloadDigest: input.payloadDigest,
    })) nonEmpty(value, field);
    positiveInteger(input.fencingToken, "fencingToken");
    if (!input.payload || typeof input.payload !== "object" || Array.isArray(input.payload)) {
      throw new TypeError("Invalid worker broker payload");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_enqueue_mission_dispatch($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)",
        [...scope, input.missionId, input.taskId, input.leaseId, input.ownerId,
          input.fencingToken, input.executionRequestId, input.idempotencyKey,
          input.capability, input.action, input.payloadDigest, input.payload],
      );
      return mapOutbox(one(result.rows));
    });
  }

  async claimNextDispatch(input: Parameters<WorkerDatabaseBroker["claimNextDispatch"]>[0]): Promise<WorkerDispatchOutbox | null> {
    const scope = scopeValues(input.tenantScope);
    nonEmpty(input.ownerId, "ownerId");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_claim_next_dispatch_outbox($1,$2,$3,$4,$5)",
        [...scope, input.ownerId],
      );
      if (result.rows.length === 0) return null;
      return mapOutbox(one(result.rows));
    });
  }

  async claimDispatch(input: Parameters<WorkerDatabaseBroker["claimDispatch"]>[0]): Promise<WorkerDispatchOutbox> {
    const scope = scopeValues(input.tenantScope);
    for (const [field, value] of Object.entries({
      outboxId: input.outboxId, leaseId: input.leaseId, ownerId: input.ownerId,
    })) nonEmpty(value, field);
    positiveInteger(input.fencingToken, "fencingToken");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_claim_dispatch_outbox($1,$2,$3,$4,$5,$6,$7,$8)",
        [...scope, input.outboxId, input.leaseId, input.ownerId, input.fencingToken],
      );
      return mapOutbox(one(result.rows));
    });
  }

  async recordDispatchOutcome(input: Parameters<WorkerDatabaseBroker["recordDispatchOutcome"]>[0]): Promise<WorkerDispatchOutbox> {
    const scope = scopeValues(input.tenantScope);
    for (const [field, value] of Object.entries({
      outboxId: input.outboxId, leaseId: input.leaseId, ownerId: input.ownerId,
    })) nonEmpty(value, field);
    positiveInteger(input.fencingToken, "fencingToken");
    if (!input.outcome || typeof input.outcome !== "object" || Array.isArray(input.outcome)) {
      throw new TypeError("Invalid worker broker outcome");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_record_dispatch_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [...scope, input.outboxId, input.leaseId, input.ownerId, input.fencingToken, input.status, input.outcome],
      );
      return mapOutbox(one(result.rows));
    });
  }

  async claimDispatchAttempt(input: Parameters<WorkerDatabaseBroker["claimDispatchAttempt"]>[0]): Promise<DispatchAttemptClaimResult> {
    const scope = scopeValues(input.tenantScope);
    nonEmpty(input.outboxId, "outboxId");
    nonEmpty(input.ownerId, "ownerId");
    positiveInteger(input.leaseMilliseconds, "leaseMilliseconds");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{
        claim_status: string;
        outbox_id: string;
        attempt_id: string | null;
        epoch: number | string | null;
        claim_token: string | null;
        owner_id: string | null;
        expires_at: string | Date | null;
      }>(
        "select * from private.happy_worker_claim_dispatch_attempt($1,$2,$3,$4,$5,$6,$7)",
        [...scope, input.outboxId, input.ownerId, input.leaseMilliseconds],
      );
      const row = one(result.rows);
      const status = enumValue(row.claim_status, ["ACQUIRED", "BUSY", "RECONCILIATION_ONLY", "DENIED"] as const);
      if (status !== "ACQUIRED") return { status };
      if (!row.attempt_id || !row.claim_token || !row.owner_id || !row.expires_at || row.outbox_id !== input.outboxId) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const fence: DispatchAttemptFence = Object.freeze({
        outboxId: row.outbox_id,
        attemptId: nonEmpty(row.attempt_id, "attempt_id"),
        epoch: positiveInteger(integer(row.epoch ?? 0, "epoch"), "epoch"),
        claimToken: nonEmpty(row.claim_token, "claim_token"),
        ownerId: nonEmpty(row.owner_id, "owner_id"),
        expiresAt: iso(row.expires_at, "expires_at"),
      });
      return { status: "ACQUIRED", fence };
    });
  }

  async markDispatchProviderStartIntent(input: Parameters<WorkerDatabaseBroker["markDispatchProviderStartIntent"]>[0]): Promise<ProviderStartIntentResult> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, attemptId: fence.attemptId,
      claimToken: fence.claimToken, ownerId: fence.ownerId, providerId: input.providerId,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{
        intent_status: string;
        outbox_id: string;
        attempt_id: string | null;
        epoch: number | string | null;
        claim_token: string | null;
        owner_id: string | null;
        expires_at: string | Date | null;
      }>(
        "select * from private.happy_worker_mark_dispatch_provider_start_intent($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)",
        [...scope, fence.outboxId, fence.attemptId, fence.epoch, fence.claimToken, fence.ownerId, input.providerId],
      );
      const row = one(result.rows);
      const status = enumValue(row.intent_status, ["COMMITTED", "ALREADY_COMMITTED", "STALE", "EXPIRED", "RECONCILIATION_ONLY", "DENIED"] as const);
      if (status !== "COMMITTED") return { status };
      if (!row.attempt_id || !row.claim_token || !row.owner_id || !row.expires_at || row.outbox_id !== fence.outboxId) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      return {
        status: "COMMITTED",
        fence: Object.freeze({
          outboxId: row.outbox_id,
          attemptId: nonEmpty(row.attempt_id, "attempt_id"),
          epoch: positiveInteger(integer(row.epoch ?? 0, "epoch"), "epoch"),
          claimToken: nonEmpty(row.claim_token, "claim_token"),
          ownerId: nonEmpty(row.owner_id, "owner_id"),
          expiresAt: iso(row.expires_at, "expires_at"),
        }),
      };
    });
  }

  async heartbeatDispatchAttempt(input: Parameters<WorkerDatabaseBroker["heartbeatDispatchAttempt"]>[0]): Promise<DispatchAttemptRecordResult> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, attemptId: fence.attemptId,
      claimToken: fence.claimToken, ownerId: fence.ownerId,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    positiveInteger(input.leaseMilliseconds, "leaseMilliseconds");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{ heartbeat_status: string }>(
        "select private.happy_worker_heartbeat_dispatch_attempt($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) as heartbeat_status",
        [...scope, fence.outboxId, fence.attemptId, fence.epoch, fence.claimToken, fence.ownerId, input.leaseMilliseconds],
      );
      const status = enumValue(one(result.rows).heartbeat_status, ["RECORDED", "ALREADY_RECORDED", "STALE", "EXPIRED", "CONFLICT", "DENIED"] as const);
      return { status };
    });
  }

  async recordDispatchAttemptOutcome(input: Parameters<WorkerDatabaseBroker["recordDispatchAttemptOutcome"]>[0]): Promise<WorkerDispatchOutbox> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, attemptId: fence.attemptId,
      claimToken: fence.claimToken, ownerId: fence.ownerId,
      leaseId: input.leaseId, ownerIdArg: input.ownerId,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    positiveInteger(input.fencingToken, "fencingToken");
    if (input.ownerId !== fence.ownerId || input.outcome === null ||
        typeof input.outcome !== "object" || Array.isArray(input.outcome)) {
      throw new TypeError("Invalid dispatch attempt outcome binding");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_record_dispatch_attempt_outcome($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)",
        [...scope, fence.outboxId, input.leaseId, input.ownerId, input.fencingToken,
          fence.attemptId, fence.epoch, fence.claimToken, input.status, input.outcome],
      );
      return mapOutbox(one(result.rows));
    });
  }


  async listRecoverableDispatches(input: Parameters<NonNullable<WorkerDatabaseBroker["listRecoverableDispatches"]>>[0]): Promise<readonly RecoverableDispatchCandidate[]> {
    const scope = scopeValues(input.tenantScope);
    if (!Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 50) {
      throw new TypeError("Invalid recovery discovery limit");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{
        candidate_status: string;
        outbox_id: string;
        mission_id: string;
        task_id: string;
        execution_request_id: string;
        capability: string;
        action: string;
        lease_id: string;
        fencing_token: number | string;
        attempt: number | string;
        attempt_epoch: number | string | null;
        attempt_expires_at: string | Date | null;
        idempotency_key: string | null;
        payload_digest: string | null;
        payload: unknown;
      }>(
        "select * from private.happy_worker_list_dispatch_recovery_candidates($1,$2,$3,$4,$5)",
        [...scope, input.limit],
      );
      if (result.rows.length > input.limit) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const seen = new Set<string>();
      return Object.freeze(result.rows.map((row) => {
        const outboxId = nonEmpty(row.outbox_id, "outbox_id");
        if (seen.has(outboxId)) throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
        seen.add(outboxId);
        const status = enumValue(row.candidate_status, [
          "RECOVERY_CANDIDATE", "RECONCILIATION_REQUIRED", "BUSY",
        ] as const);
        const missionId = nonEmpty(row.mission_id, "mission_id");
        const taskId = nonEmpty(row.task_id, "task_id");
        const executionRequestId = nonEmpty(row.execution_request_id, "execution_request_id");
        const attemptEpoch = row.attempt_epoch === null ? null : positiveInteger(integer(row.attempt_epoch, "attempt_epoch"), "attempt_epoch");
        const attemptExpiresAt = row.attempt_expires_at === null ? null : iso(row.attempt_expires_at, "attempt_expires_at");
        if (status !== "RECOVERY_CANDIDATE") {
          return Object.freeze({ status, outboxId, missionId, taskId, executionRequestId, attemptEpoch, attemptExpiresAt });
        }
        if (!row.idempotency_key || !/^happy-dispatch:v1:[0-9a-f]{64}$/.test(row.idempotency_key) ||
            !row.payload_digest || !row.payload ||
            typeof row.payload_digest !== "string" || !/^sha256:[0-9a-f]{64}$/.test(row.payload_digest) ||
            !row.lease_id || !row.fencing_token || attemptEpoch === null || attemptExpiresAt === null) {
          throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
        }
        const request = mapApprovedExecutionRequest(row.payload, missionId, taskId);
        if (request.id !== executionRequestId || request.missionId !== missionId || request.taskId !== taskId ||
            request.capability !== row.capability || request.action !== row.action ||
            createExecutionPayloadDigest(request) !== row.payload_digest ||
            createExecutionIdempotencyKeyForBinding(
              { organizationId: input.tenantScope.organizationId, workspaceId: input.tenantScope.workspaceId, userId: input.tenantScope.userId },
              missionId, taskId, positiveInteger(integer(row.attempt, "attempt"), "attempt"), request,
            ) !== row.idempotency_key) {
          throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
        }
        return Object.freeze({
          status,
          outboxId,
          missionId,
          taskId,
          executionRequestId,
          leaseId: nonEmpty(row.lease_id, "lease_id"),
          fencingToken: positiveInteger(integer(row.fencing_token, "fencing_token"), "fencing_token"),
          attemptEpoch,
          attemptExpiresAt,
          idempotencyKey: nonEmpty(row.idempotency_key, "idempotency_key"),
          payloadDigest: row.payload_digest,
          request,
        });
      }));
    });
  }

  async recoverDispatchAttempt(input: Parameters<NonNullable<WorkerDatabaseBroker["recoverDispatchAttempt"]>>[0]): Promise<DispatchRecoveryClaimResult> {
    const scope = scopeValues(input.tenantScope);
    nonEmpty(input.outboxId, "outboxId");
    if (!Number.isSafeInteger(input.leaseMilliseconds) || input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000) {
      throw new TypeError("Invalid recovery lease duration");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{
        recovery_status: string;
        outbox_id: string;
        attempt_id: string | null;
        epoch: number | string | null;
        claim_token: string | null;
        owner_id: string | null;
        expires_at: string | Date | null;
        capability_expires_at: string | Date | null;
        recovery_capability: string | null;
      }>(
        "select * from private.happy_worker_recover_dispatch_attempt($1,$2,$3,$4,$5,$6)",
        [...scope, input.outboxId, input.leaseMilliseconds],
      );
      const row = one(result.rows);
      const status = enumValue(row.recovery_status, [
        "RECOVERED", "BUSY", "RECONCILIATION_REQUIRED", "RECOVERY_ALREADY_ISSUED",
      ] as const);
      if (status !== "RECOVERED") return { status };
      if (row.outbox_id !== input.outboxId || !row.attempt_id || !row.claim_token ||
          !row.owner_id || !row.expires_at || !row.capability_expires_at || !row.recovery_capability) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const fence: DispatchAttemptFence = Object.freeze({
        outboxId: row.outbox_id,
        attemptId: nonEmpty(row.attempt_id, "attempt_id"),
        epoch: positiveInteger(integer(row.epoch ?? 0, "epoch"), "epoch"),
        claimToken: nonEmpty(row.claim_token, "claim_token"),
        ownerId: nonEmpty(row.owner_id, "owner_id"),
        expiresAt: iso(row.expires_at, "expires_at"),
      });
      const recoveryToken = nonEmpty(row.recovery_capability, "recovery_capability");
      if (!/^[0-9a-f]{64}$/.test(recoveryToken)) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const capability: DispatchRecoveryCapability = Object.freeze({
        token: recoveryToken,
        expiresAt: iso(row.capability_expires_at, "capability_expires_at"),
      });
      return { status: "RECOVERED", fence, capability };
    });
  }

  async markRecoveredProviderStartIntent(input: Parameters<NonNullable<WorkerDatabaseBroker["markRecoveredProviderStartIntent"]>>[0]): Promise<DispatchRecoveryIntentResult> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, recoveryToken: input.capability.token, providerId: input.providerId,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{
        intent_status: string; outbox_id: string; attempt_id: string | null;
        epoch: number | string | null; claim_token: string | null; owner_id: string | null;
        expires_at: string | Date | null;
      }>(
        "select * from private.happy_worker_mark_recovered_provider_start_intent($1,$2,$3,$4,$5,$6,$7)",
        [...scope, fence.outboxId, input.capability.token, input.providerId],
      );
      const row = one(result.rows);
      const status = enumValue(row.intent_status, [
        "COMMITTED", "ALREADY_COMMITTED", "STALE", "EXPIRED", "RECONCILIATION_REQUIRED", "DENIED",
      ] as const);
      if (status !== "COMMITTED") return { status };
      if (row.outbox_id !== fence.outboxId || !row.attempt_id || !row.claim_token || !row.owner_id || !row.expires_at) {
        throw new PostgresWorkerDatabaseBrokerError("WORKER_BROKER_INVALID_DATABASE_ROW");
      }
      const returnedFence: DispatchAttemptFence = Object.freeze({
        outboxId: row.outbox_id,
        attemptId: nonEmpty(row.attempt_id, "attempt_id"),
        epoch: positiveInteger(integer(row.epoch ?? 0, "epoch"), "epoch"),
        claimToken: nonEmpty(row.claim_token, "claim_token"),
        ownerId: nonEmpty(row.owner_id, "owner_id"),
        expiresAt: iso(row.expires_at, "expires_at"),
      });
      if (returnedFence.attemptId !== fence.attemptId ||
          returnedFence.epoch !== fence.epoch ||
          returnedFence.claimToken !== fence.claimToken ||
          returnedFence.ownerId !== fence.ownerId) {
        return { status: "STALE" };
      }
      return { status: "COMMITTED", fence: returnedFence };
    });
  }

  async heartbeatRecoveredDispatchAttempt(input: Parameters<NonNullable<WorkerDatabaseBroker["heartbeatRecoveredDispatchAttempt"]>>[0]): Promise<DispatchAttemptRecordResult> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, recoveryToken: input.capability.token,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    if (!Number.isSafeInteger(input.leaseMilliseconds) || input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000) {
      throw new TypeError("Invalid recovery heartbeat duration");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{ heartbeat_status: string }>(
        "select heartbeat_status from private.happy_worker_heartbeat_recovered_dispatch_attempt($1,$2,$3,$4,$5,$6,$7)",
        [...scope, fence.outboxId, input.capability.token, input.leaseMilliseconds],
      );
      const status = enumValue(one(result.rows).heartbeat_status, [
        "RECORDED", "STALE", "TERMINAL", "EXPIRED", "RECONCILIATION_REQUIRED", "DENIED",
      ] as const);
      return { status };
    });
  }

  async recordRecoveredDispatchOutcome(input: Parameters<NonNullable<WorkerDatabaseBroker["recordRecoveredDispatchOutcome"]>>[0]): Promise<WorkerDispatchOutbox> {
    const scope = scopeValues(input.tenantScope);
    const fence = input.fence;
    for (const [field, value] of Object.entries({
      outboxId: fence.outboxId, recoveryToken: input.capability.token,
    })) nonEmpty(value, field);
    positiveInteger(fence.epoch, "epoch");
    if (!input.outcome || typeof input.outcome !== "object" || Array.isArray(input.outcome)) {
      throw new TypeError("Invalid recovered dispatch outcome");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<OutboxRow>(
        "select * from private.happy_worker_record_recovered_dispatch_outcome($1,$2,$3,$4,$5,$6,$7,$8)",
        [...scope, fence.outboxId, input.capability.token, input.status, input.outcome],
      );
      return mapOutbox(one(result.rows));
    });
  }

  async appendReconciliationEvidence(input: Parameters<WorkerDatabaseBroker["appendReconciliationEvidence"]>[0]): Promise<string> {
    const scope = scopeValues(input.tenantScope);
    for (const [field, value] of Object.entries({
      outboxId: input.outboxId, evidenceId: input.evidenceId,
      idempotencyKey: input.idempotencyKey, providerId: input.providerId,
      observedAt: input.observedAt,
    })) nonEmpty(value, field);
    if (!input.observation || typeof input.observation !== "object" || Array.isArray(input.observation)) {
      throw new TypeError("Invalid worker reconciliation observation");
    }
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<{ evidence_id: string }>(
        "select private.happy_worker_append_dispatch_reconciliation_evidence($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) as evidence_id",
        [...scope, input.outboxId, input.evidenceId, input.idempotencyKey,
          input.providerId, input.status, input.observedAt, input.observation],
      );
      return nonEmpty(one(result.rows).evidence_id, "evidence_id");
    });
  }

  async listReconciliationEvidence(input: Parameters<WorkerDatabaseBroker["listReconciliationEvidence"]>[0]): Promise<readonly WorkerReconciliationEvidence[]> {
    const scope = scopeValues(input.tenantScope);
    for (const [field, value] of Object.entries({
      outboxId: input.outboxId, missionId: input.missionId,
      taskId: input.taskId, executionRequestId: input.executionRequestId,
    })) nonEmpty(value, field);
    return this.sessions.withTransaction(async (client) => {
      const result = await client.query<EvidenceRow>(
        "select * from private.happy_worker_list_dispatch_reconciliation_evidence($1,$2,$3,$4,$5,$6,$7,$8)",
        [...scope, input.outboxId, input.missionId, input.taskId, input.executionRequestId],
      );
      return Object.freeze(result.rows.map(mapEvidence));
    });
  }
}
