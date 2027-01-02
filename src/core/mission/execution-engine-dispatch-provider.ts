import type { ExecutionEngine } from "../execution/engine";
import type { ExecutionRequest } from "../execution/types";
import type {
  IdempotentDispatchProvider,
  ProviderDispatchObservation,
} from "./durable-dispatch-worker-contract";
import {
  createExecutionPayloadDigest,
} from "./durable-scheduler-contract";
import type {
  ProviderReconciliationObservation,
  ProviderStatusReader,
} from "./provider-dispatch-reconciliation";

export const HAPPY_EXECUTION_ENGINE_PROVIDER_ID =
  "happy-execution-engine:v1" as const;

export type ExecutionLedgerClaim =
  | { readonly status: "ACQUIRED"; readonly claimToken: string }
  | { readonly status: "COMPLETED"; readonly observation: ProviderDispatchObservation }
  | { readonly status: "IN_PROGRESS"; readonly providerRequestId: string }
  | { readonly status: "CONFLICT" };

/**
 * Implementations MUST be durable and atomic across all worker processes.
 * claim() must enforce unique idempotencyKey + payloadDigest binding and
 * return ACQUIRED to at most one caller. An IN_PROGRESS record is never
 * automatically reclaimed: after a crash, reconciliation/manual review is
 * required before any new side effect can be attempted.
 */
export interface ExecutionInvocationLedger {
  claim(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    requestId: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim>;
  complete(input: {
    outboxId: string;
    idempotencyKey: string;
    payloadDigest: string;
    claimToken: string;
    observation: ProviderDispatchObservation;
  }): Promise<void>;
  lookup(input: {
    idempotencyKey: string;
    providerRequestId: string;
  }): Promise<ExecutionLedgerClaim | { readonly status: "NOT_FOUND" }>;
}

/**
 * Routes durable worker dispatch into HAPPY's own ExecutionEngine.
 * This adapter does not provide storage: a production-grade, shared durable
 * ExecutionInvocationLedger is mandatory. It intentionally leaves a claimed
 * invocation IN_PROGRESS after an ambiguous crash/error rather than replaying
 * a possibly completed side effect.
 */
export class ExecutionEngineDispatchProvider
  implements IdempotentDispatchProvider, ProviderStatusReader
{
  readonly providerId = HAPPY_EXECUTION_ENGINE_PROVIDER_ID;
  readonly supportsIdempotencyKeys = true as const;

  constructor(
    private readonly engine: ExecutionEngine,
    private readonly ledger: ExecutionInvocationLedger,
  ) {}

  async dispatch(
    request: ExecutionRequest,
    options: { idempotencyKey: string; outboxId: string },
  ): Promise<ProviderDispatchObservation> {
    if (
      !request || typeof request !== "object" ||
      typeof options?.idempotencyKey !== "string" ||
      !options.idempotencyKey.trim() ||
      typeof options?.outboxId !== "string" || !options.outboxId.trim() ||
      request.requiresApproval !== true ||
      request.approved !== true ||
      request.risk !== "HIGH"
    ) {
      throw new Error("EXECUTION_DISPATCH_ENVELOPE_INVALID");
    }

    const payloadDigest = createExecutionPayloadDigest(request);
    const providerRequestId = this.providerRequestId(options.idempotencyKey);
    const claim = await this.ledger.claim({
      outboxId: options.outboxId,
      idempotencyKey: options.idempotencyKey,
      payloadDigest,
      requestId: request.id,
      providerRequestId,
    });

    if (claim.status === "COMPLETED") {
      if (!this.isBoundObservation(claim.observation, providerRequestId, request.id)) {
        throw new Error("EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID");
      }
      return claim.observation;
    }
    if (claim.status === "IN_PROGRESS") {
      if (claim.providerRequestId !== providerRequestId) {
        throw new Error("EXECUTION_IDEMPOTENCY_CONFLICT");
      }
      throw new Error("EXECUTION_INVOCATION_AMBIGUOUS");
    }
    if (claim.status !== "ACQUIRED") {
      throw new Error("EXECUTION_IDEMPOTENCY_CONFLICT");
    }
    if (typeof claim.claimToken !== "string" || !claim.claimToken.trim()) {
      throw new Error("EXECUTION_LEDGER_CLAIM_INVALID");
    }

    // From this point a crash can leave a side effect partially or fully
    // performed. The ledger must not let another worker execute this key.
    const result = await this.engine.execute(request);
    // Treat the engine result as untrusted at this boundary. A mismatched
    // request/capability or malformed evidence list must never be persisted
    // as the successful outcome for this idempotency key. Leave the claim
    // IN_PROGRESS so recovery requires explicit reconciliation, not replay.
    const terminalFailureStatuses = new Set([
      "FAILED", "BLOCKED", "NOT_YET_CONNECTED", "CANCELLED",
    ]);
    if (
      !result || typeof result !== "object" ||
      typeof result.id !== "string" || !result.id.trim() ||
      result.requestId !== request.id ||
      result.capability !== request.capability ||
      (result.status !== "COMPLETED" && !terminalFailureStatuses.has(result.status)) ||
      (result.error !== undefined && typeof result.error !== "string") ||
      typeof result.startedAt !== "string" ||
      !Number.isFinite(Date.parse(result.startedAt)) ||
      (result.status === "COMPLETED" &&
        (typeof result.completedAt !== "string" ||
          !Number.isFinite(Date.parse(result.completedAt)) ||
          Date.parse(result.completedAt) < Date.parse(result.startedAt))) ||
      (result.status !== "COMPLETED" && result.completedAt !== undefined &&
        (typeof result.completedAt !== "string" ||
          !Number.isFinite(Date.parse(result.completedAt)) ||
          Date.parse(result.completedAt) < Date.parse(result.startedAt))) ||
      !Array.isArray(result.evidenceIds) ||
      result.evidenceIds.some((id) => typeof id !== "string" || !id.trim()) ||
      new Set(result.evidenceIds).size !== result.evidenceIds.length
    ) {
      // READY/RUNNING/WAITING_APPROVAL and unknown statuses are not terminal
      // provider outcomes. Keep the invocation IN_PROGRESS for reconciliation;
      // never misreport a non-terminal engine state as a definitive failure.
      throw new Error("EXECUTION_ENGINE_RESULT_BINDING_INVALID");
    }
    const observation: ProviderDispatchObservation =
      result.status === "COMPLETED"
        ? {
            kind: "ACKNOWLEDGED",
            provider: this.providerId,
            providerRequestId,
            response: {
              executionResultId: result.id,
              requestId: result.requestId,
              output: result.output ?? null,
              evidenceIds: [...result.evidenceIds],
              completedAt: result.completedAt ?? null,
            },
          }
        : {
            kind: "DEFINITIVE_FAILURE",
            provider: this.providerId,
            providerRequestId,
            code: result.status,
            message: typeof result.error === "string" && result.error.trim()
              ? result.error.trim()
              : `Execution ended with status ${result.status}.`,
          };

    await this.ledger.complete({
      outboxId: options.outboxId,
      idempotencyKey: options.idempotencyKey,
      payloadDigest,
      claimToken: claim.claimToken,
      observation,
    });
    return observation;
  }

  async lookupByIdempotencyKey(
    idempotencyKey: string,
  ): Promise<ProviderReconciliationObservation> {
    if (typeof idempotencyKey !== "string" || !idempotencyKey.trim()) {
      return { status: "UNKNOWN", reason: "INVALID_IDEMPOTENCY_KEY" };
    }
    const providerRequestId = this.providerRequestId(idempotencyKey);
    const record = await this.ledger.lookup({
      idempotencyKey,
      providerRequestId,
    });
    if (record.status === "NOT_FOUND") return { status: "NOT_FOUND" };
    if (record.status === "IN_PROGRESS") {
      if (record.providerRequestId !== providerRequestId) {
        return { status: "UNKNOWN", reason: "EXECUTION_LEDGER_REQUEST_ID_BINDING_INVALID" };
      }
      return {
        status: "PROCESSING",
        providerRequestId: record.providerRequestId,
      };
    }
    if (record.status === "ACQUIRED") {
      return { status: "UNKNOWN", reason: "EXECUTION_LEDGER_ACQUIRED_WITHOUT_OUTCOME" };
    }
    if (record.status === "CONFLICT") {
      return { status: "UNKNOWN", reason: "EXECUTION_IDEMPOTENCY_CONFLICT" };
    }
    if (record.status === "COMPLETED") {
      if (!this.isBoundObservation(record.observation, providerRequestId)) {
        return { status: "UNKNOWN", reason: "EXECUTION_LEDGER_OBSERVATION_BINDING_INVALID" };
      }
      if (record.observation.kind === "ACKNOWLEDGED") {
        return {
          status: "SUCCEEDED",
          providerRequestId: record.observation.providerRequestId,
          result: record.observation.response,
        };
      }
      return {
        status: "FAILED",
        providerRequestId,
        code: record.observation.code,
        message: record.observation.message,
      };
    }
    return { status: "UNKNOWN", reason: "EXECUTION_LEDGER_STATE_INVALID" };
  }

  private isBoundObservation(
    observation: ProviderDispatchObservation,
    expectedProviderRequestId: string,
    expectedRequestId?: string,
  ): boolean {
    if (!observation || typeof observation !== "object" ||
        observation.provider !== this.providerId) return false;
    if (observation.kind === "ACKNOWLEDGED") {
      const response = observation.response;
      if (!response || typeof response !== "object" || Array.isArray(response)) return false;
      const result = response as Record<string, unknown>;
      return typeof observation.providerRequestId === "string" &&
        observation.providerRequestId === expectedProviderRequestId &&
        typeof result.executionResultId === "string" && !!result.executionResultId.trim() &&
        typeof result.requestId === "string" && !!result.requestId.trim() &&
        (expectedRequestId === undefined || result.requestId === expectedRequestId) &&
        Array.isArray(result.evidenceIds) &&
        result.evidenceIds.every((id) => typeof id === "string" && !!id.trim()) &&
        new Set(result.evidenceIds).size === result.evidenceIds.length &&
        typeof result.completedAt === "string" &&
        Number.isFinite(Date.parse(result.completedAt));
    }
    return observation.kind === "DEFINITIVE_FAILURE" &&
      typeof observation.providerRequestId === "string" &&
      observation.providerRequestId === expectedProviderRequestId;
  }

  private providerRequestId(idempotencyKey: string): string {
    return `happy-execution:${idempotencyKey}`;
  }
}
