import type { PgQueryable } from "../persistence/adapters/postgres-tenant-adapter";
import type {
  ExecutionInvocationLedger,
  ExecutionLedgerClaim,
} from "./execution-engine-dispatch-provider";
import type {
  WorkerDatabaseSessionProvider,
} from "./postgres-worker-database-broker";
import type { WorkerTenantScope } from "./worker-database-broker";
import type { ProviderDispatchObservation } from "./durable-dispatch-worker-contract";

interface ClaimRow {
  claim_status: string;
  claim_token: string | null;
  provider_request_id: string;
  observation: unknown;
}
interface LookupRow {
  claim_status: string;
  provider_request_id: string;
  observation: unknown;
}
function required(value: string, field: string): string {
  if (typeof value !== "string" || !value.trim()) throw new TypeError(`Invalid invocation ledger ${field}`);
  return value;
}
function ownDataObject(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || descriptor.get || descriptor.set) return null;
      output[key] = descriptor.value;
    }
    return output;
  } catch {
    return null;
  }
}

function mapAcknowledgedResponse(value: unknown): Record<string, unknown> {
  const response = ownDataObject(value);
  if (!response ||
      typeof response.executionResultId !== "string" || !response.executionResultId.trim() ||
      typeof response.requestId !== "string" || !response.requestId.trim() ||
      !Array.isArray(response.evidenceIds) ||
      response.evidenceIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(response.evidenceIds).size !== response.evidenceIds.length ||
      !(response.completedAt === null ||
        (typeof response.completedAt === "string" &&
         Number.isFinite(Date.parse(response.completedAt))))) {
    throw new Error("EXECUTION_LEDGER_INVALID_ACKNOWLEDGEMENT_RESPONSE");
  }
  return Object.freeze({ ...response, evidenceIds: Object.freeze([...response.evidenceIds]) });
}

function mapObservation(value: unknown): ProviderDispatchObservation {
  const row = ownDataObject(value);
  if (!row) throw new Error("EXECUTION_LEDGER_INVALID_OBSERVATION");
  if (row.kind === "ACKNOWLEDGED" && typeof row.provider === "string" && row.provider.trim() &&
      typeof row.providerRequestId === "string" && row.providerRequestId.trim() &&
      Object.prototype.hasOwnProperty.call(row, "response")) {
    return Object.freeze({ kind: "ACKNOWLEDGED", provider: row.provider,
      providerRequestId: row.providerRequestId, response: mapAcknowledgedResponse(row.response) });
  }
  if (row.kind === "DEFINITIVE_FAILURE" && typeof row.provider === "string" && row.provider.trim() &&
      typeof row.providerRequestId === "string" && row.providerRequestId.trim() &&
      typeof row.code === "string" && row.code.trim() &&
      typeof row.message === "string" && row.message.trim()) {
    return Object.freeze({ kind: "DEFINITIVE_FAILURE", provider: row.provider,
      providerRequestId: row.providerRequestId, code: row.code, message: row.message });
  }
  throw new Error("EXECUTION_LEDGER_INVALID_OBSERVATION");
}
function one<T>(rows: readonly T[]): T {
  if (rows.length !== 1) throw new Error("EXECUTION_LEDGER_RPC_INVALID_RESULT");
  return rows[0];
}

function completedObservation(
  providerRequestId: string,
  value: unknown,
): ProviderDispatchObservation {
  const observation = mapObservation(value);
  if (observation.providerRequestId !== providerRequestId) {
    throw new Error("EXECUTION_LEDGER_PROVIDER_REQUEST_ID_MISMATCH");
  }
  return observation;
}

/**
 * PostgreSQL implementation of the outbox-bound invocation ledger.
 * It uses only fixed SECURITY DEFINER RPCs over the dedicated worker DB
 * session; it exposes no generic SQL or direct table access.
 *
 * The corresponding SQL remains a design-only candidate until reviewed,
 * replayed in disposable PostgreSQL, and explicitly approved for staging.
 */
export class PostgresExecutionInvocationLedger implements ExecutionInvocationLedger {
  constructor(
    private readonly sessions: WorkerDatabaseSessionProvider,
    private readonly tenantScope: WorkerTenantScope,
  ) {}

  async claim(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    requestId: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim> {
    const scope = this.scope();
    const values = [
      ...scope,
      required(input.outboxId, "outboxId"),
      required(input.idempotencyKey, "idempotencyKey"),
      required(input.payloadDigest, "payloadDigest"),
      required(input.requestId, "requestId"),
      required(input.providerRequestId, "providerRequestId"),
    ];
    const rows = await this.sessions.withTransaction(async (client: PgQueryable) => {
      const result = await client.query<ClaimRow>(
        "select * from private.happy_worker_claim_execution_invocation($1,$2,$3,$4,$5,$6,$7,$8,$9)",
        values,
      );
      return result.rows;
    });
    const row = one(rows);
    if (row.provider_request_id !== input.providerRequestId) return { status: "CONFLICT" };
    if (row.claim_status === "ACQUIRED" && typeof row.claim_token === "string" && row.claim_token.trim()) {
      return { status: "ACQUIRED", claimToken: row.claim_token };
    }
    if (row.claim_status === "COMPLETED") {
      return { status: "COMPLETED", observation: completedObservation(row.provider_request_id, row.observation) };
    }
    if (row.claim_status === "IN_PROGRESS") {
      return { status: "IN_PROGRESS", providerRequestId: row.provider_request_id };
    }
    return { status: "CONFLICT" };
  }

  async complete(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    claimToken: string;
    observation: ProviderDispatchObservation;
  }): Promise<void> {
    const scope = this.scope();
    const observation = mapObservation(input.observation);
    await this.sessions.withTransaction(async (client: PgQueryable) => {
      const result = await client.query<{ completed: boolean }>(
        "select private.happy_worker_complete_execution_invocation($1,$2,$3,$4,$5,$6,$7,$8,$9) as completed",
        [
          ...scope,
          required(input.outboxId, "outboxId"),
          required(input.idempotencyKey, "idempotencyKey"),
          required(input.payloadDigest, "payloadDigest"),
          required(input.claimToken, "claimToken"),
          observation,
        ],
      );
      if (result.rows.length !== 1 || result.rows[0].completed !== true) {
        throw new Error("EXECUTION_LEDGER_COMPLETION_NOT_CONFIRMED");
      }
    });
  }

  async lookup(input: {
    idempotencyKey: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim | { status: "NOT_FOUND" }> {
    const scope = this.scope();
    const rows = await this.sessions.withTransaction(async (client: PgQueryable) => {
      const result = await client.query<LookupRow>(
        "select * from private.happy_worker_lookup_execution_invocation($1,$2,$3,$4,$5,$6)",
        [...scope, required(input.idempotencyKey, "idempotencyKey"),
          required(input.providerRequestId, "providerRequestId")],
      );
      return result.rows;
    });
    const row = one(rows);
    if (row.claim_status === "NOT_FOUND") return { status: "NOT_FOUND" };
    if (row.claim_status === "CONFLICT") return { status: "CONFLICT" };
    if (row.provider_request_id !== input.providerRequestId) return { status: "CONFLICT" };
    if (row.claim_status === "IN_PROGRESS") {
      return { status: "IN_PROGRESS", providerRequestId: row.provider_request_id };
    }
    if (row.claim_status === "COMPLETED") {
      return { status: "COMPLETED", observation: completedObservation(row.provider_request_id, row.observation) };
    }
    return { status: "CONFLICT" };
  }

  private scope(): string[] {
    return [
      required(this.tenantScope.workerPrincipalId, "workerPrincipalId"),
      required(this.tenantScope.organizationId, "organizationId"),
      required(this.tenantScope.workspaceId, "workspaceId"),
      required(this.tenantScope.userId, "userId"),
    ];
  }
}
