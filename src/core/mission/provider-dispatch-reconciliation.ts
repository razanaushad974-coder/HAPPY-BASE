export type ProviderReconciliationObservation =
  | { status: "SUCCEEDED"; providerRequestId: string; result: unknown }
  | { status: "FAILED"; providerRequestId: string; code: string; message: string }
  | { status: "PROCESSING"; providerRequestId: string }
  | { status: "NOT_FOUND" }
  | { status: "UNKNOWN"; reason: string };

export type ProviderReconciliationDecision =
  | { status: "VERIFICATION_REQUIRED"; providerRequestId: string; result: unknown }
  | { status: "FAILED_EXECUTION_REVIEW_REQUIRED"; providerRequestId: string; code: string; message: string }
  | { status: "PROVIDER_STILL_PROCESSING"; providerRequestId: string }
  | { status: "NO_PROVIDER_RECORD_REVIEW_REQUIRED" }
  | { status: "RECONCILIATION_REQUIRED"; reason: string };

export interface ProviderStatusReader {
  readonly providerId: string;
  readonly supportsIdempotencyKeys: true;
  lookupByIdempotencyKey(key: string): Promise<ProviderReconciliationObservation>;
}

export interface ProviderReconciliationEvidence {
  outboxId: string;
  idempotencyKey: string;
  providerId: string;
  observedAt: string;
  observation: ProviderReconciliationObservation;
}

export interface ProviderReconciliationEvidenceStore {
  /** Append-only evidence; must never overwrite the original dispatch outcome. */
  append(evidence: ProviderReconciliationEvidence): Promise<void>;
}

export interface ReconciliationTarget {
  outboxId: string;
  idempotencyKey: string;
  providerId: string;
  originalOutcome: "AMBIGUOUS" | "RECONCILIATION_REQUIRED";
}

export type ReconciliationResult =
  | { status: "RECORDED"; decision: ProviderReconciliationDecision }
  | { status: "EVIDENCE_PERSISTENCE_FAILED"; decision: ProviderReconciliationDecision }
  | { status: "RECONCILIATION_REQUIRED"; reason: string };

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

/**
 * Performs a read-only provider status lookup and appends its observation.
 * It never dispatches, retries, changes task state, or overwrites the first
 * dispatch outcome. A provider "not found" result is not proof that a request
 * was never accepted and therefore never authorizes replay.
 */
export async function reconcileProviderDispatch(
  target: ReconciliationTarget,
  provider: ProviderStatusReader,
  evidenceStore: ProviderReconciliationEvidenceStore,
  observedAt = new Date().toISOString(),
  lookupTimeoutMilliseconds = 30_000,
): Promise<ReconciliationResult> {
  if (
    !target || typeof target !== "object" ||
    !isNonEmptyString(target.outboxId) ||
    !isNonEmptyString(target.idempotencyKey) ||
    !isNonEmptyString(target.providerId) ||
    !provider || typeof provider !== "object" ||
    !isNonEmptyString(provider.providerId) ||
    target.providerId !== provider.providerId ||
    typeof provider.lookupByIdempotencyKey !== "function" ||
    !evidenceStore || typeof evidenceStore !== "object" ||
    typeof evidenceStore.append !== "function" ||
    !isNonEmptyString(observedAt) ||
    !Number.isFinite(Date.parse(observedAt)) ||
    !Number.isSafeInteger(lookupTimeoutMilliseconds) ||
    lookupTimeoutMilliseconds < 1 || lookupTimeoutMilliseconds > 300_000 ||
    (target.originalOutcome !== "AMBIGUOUS" &&
      target.originalOutcome !== "RECONCILIATION_REQUIRED")
  ) {
    return { status: "RECONCILIATION_REQUIRED", reason: "RECONCILIATION_TARGET_INVALID" };
  }
  if (provider.supportsIdempotencyKeys !== true) {
    return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_IDEMPOTENCY_NOT_GUARANTEED" };
  }

  let observation: ProviderReconciliationObservation;
  let lookupTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      lookupTimeout = setTimeout(
        () => reject(new Error("PROVIDER_STATUS_LOOKUP_TIMEOUT")),
        lookupTimeoutMilliseconds,
      );
    });
    observation = await Promise.race([
      provider.lookupByIdempotencyKey(target.idempotencyKey),
      timeout,
    ]);
  } catch (error) {
    const timedOut = error instanceof Error && error.message === "PROVIDER_STATUS_LOOKUP_TIMEOUT";
    return {
      status: "RECONCILIATION_REQUIRED",
      reason: timedOut ? "PROVIDER_STATUS_LOOKUP_TIMEOUT" : "PROVIDER_STATUS_LOOKUP_FAILED",
    };
  } finally {
    if (lookupTimeout) clearTimeout(lookupTimeout);
  }

  if (!observation || typeof observation !== "object" || typeof observation.status !== "string") {
    return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_STATUS_RESPONSE_INVALID" };
  }

  let decision: ProviderReconciliationDecision;
  switch (observation.status) {
    case "SUCCEEDED":
      if (!isNonEmptyString(observation.providerRequestId)) {
        return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_SUCCESS_MISSING_REQUEST_ID" };
      }
      decision = { status: "VERIFICATION_REQUIRED", providerRequestId: observation.providerRequestId, result: observation.result };
      break;
    case "FAILED":
      if (!isNonEmptyString(observation.providerRequestId) ||
          (observation.code !== undefined && typeof observation.code !== "string") ||
          (observation.message !== undefined && typeof observation.message !== "string")) {
        return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_FAILURE_MISSING_REQUEST_ID" };
      }
      decision = {
        status: "FAILED_EXECUTION_REVIEW_REQUIRED",
        providerRequestId: observation.providerRequestId,
        code: typeof observation.code === "string" ? observation.code : "PROVIDER_FAILED",
        message: typeof observation.message === "string" ? observation.message : "Provider reported failure.",
      };
      break;
    case "PROCESSING":
      if (!isNonEmptyString(observation.providerRequestId)) {
        return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_PROCESSING_MISSING_REQUEST_ID" };
      }
      decision = { status: "PROVIDER_STILL_PROCESSING", providerRequestId: observation.providerRequestId };
      break;
    case "NOT_FOUND":
      decision = { status: "NO_PROVIDER_RECORD_REVIEW_REQUIRED" };
      break;
    case "UNKNOWN":
      if (observation.reason !== undefined && typeof observation.reason !== "string") {
        return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_UNKNOWN_REASON_INVALID" };
      }
      decision = { status: "RECONCILIATION_REQUIRED", reason: isNonEmptyString(observation.reason) ? observation.reason : "PROVIDER_STATUS_UNKNOWN" };
      break;
    default:
      return { status: "RECONCILIATION_REQUIRED", reason: "PROVIDER_STATUS_RESPONSE_UNRECOGNIZED" };
  }

  try {
    await evidenceStore.append({
      outboxId: target.outboxId,
      idempotencyKey: target.idempotencyKey,
      providerId: target.providerId,
      observedAt,
      observation,
    });
  } catch {
    return { status: "EVIDENCE_PERSISTENCE_FAILED", decision };
  }
  return { status: "RECORDED", decision };
}
