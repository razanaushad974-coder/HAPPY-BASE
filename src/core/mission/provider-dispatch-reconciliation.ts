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

interface JsonBudget {
  nodes: number;
  bytes: number;
}

const INVALID_JSON = Symbol("INVALID_JSON");

/** Snapshot provider data without invoking getters, accepting proxies, or retaining mutable references. */
function snapshotJson(value: unknown, depth: number, budget: JsonBudget): unknown | typeof INVALID_JSON {
  budget.nodes += 1;
  if (budget.nodes > 10_000 || depth > 32) return INVALID_JSON;
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") {
    if (value.length > 100_000 || budget.bytes + value.length > 1_000_000) return INVALID_JSON;
    budget.bytes += value.length;
    return value;
  }
  if (typeof value === "number") return Number.isFinite(value) ? value : INVALID_JSON;
  if (!value || typeof value !== "object") return INVALID_JSON;

  try {
    if (Array.isArray(value)) {
      if (Object.getPrototypeOf(value) !== Array.prototype || Object.getOwnPropertySymbols(value).length) {
        return INVALID_JSON;
      }
      const ownKeys = Reflect.ownKeys(value);
      if (ownKeys.length > 10_001) return INVALID_JSON;
      const descriptors = Object.getOwnPropertyDescriptors(value);
      const lengthDescriptor = Reflect.getOwnPropertyDescriptor(value, "length");
      const length = lengthDescriptor && "value" in lengthDescriptor
        ? lengthDescriptor.value
        : undefined;
      if (typeof length !== "number" || !Number.isSafeInteger(length) || length < 0 || length > 10_000) {
        return INVALID_JSON;
      }
      const keys = Object.keys(descriptors).filter((key) => key !== "length");
      if (keys.length !== length) return INVALID_JSON;
      const output: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor || !("value" in descriptor) || descriptor.get || descriptor.set || !descriptor.enumerable) {
          return INVALID_JSON;
        }
        const child = snapshotJson(descriptor.value, depth + 1, budget);
        if (child === INVALID_JSON) return INVALID_JSON;
        output.push(child);
      }
      return Object.freeze(output);
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return INVALID_JSON;
    if (Object.getOwnPropertySymbols(value).length) return INVALID_JSON;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const output: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const [key, descriptor] of Object.entries(descriptors)) {
      if (!("value" in descriptor) || descriptor.get || descriptor.set || !descriptor.enumerable) {
        return INVALID_JSON;
      }
      const child = snapshotJson(descriptor.value, depth + 1, budget);
      if (child === INVALID_JSON) return INVALID_JSON;
      output[key] = child;
    }
    return Object.freeze(output);
  } catch {
    return INVALID_JSON;
  }
}

/** Enforce a closed provider response schema and copy its JSON payload before interpreting it. */
function snapshotObservation(value: unknown): ProviderReconciliationObservation | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  try {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) return null;
    if (Object.getOwnPropertySymbols(value).length) return null;
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const statusDescriptor = descriptors.status;
    if (!statusDescriptor || !("value" in statusDescriptor) || statusDescriptor.get || statusDescriptor.set ||
        !statusDescriptor.enumerable || typeof statusDescriptor.value !== "string") return null;
    const status = statusDescriptor.value;
    const allowed = status === "SUCCEEDED"
      ? ["status", "providerRequestId", "result"]
      : status === "FAILED"
        ? ["status", "providerRequestId", "code", "message"]
        : status === "PROCESSING"
          ? ["status", "providerRequestId"]
          : status === "NOT_FOUND"
            ? ["status"]
            : status === "UNKNOWN"
              ? ["status", "reason"]
              : [];
    if (!allowed.length || Object.keys(descriptors).some((key) => !allowed.includes(key))) return null;
    const read = (key: string): unknown => {
      const descriptor = descriptors[key];
      if (!descriptor) return undefined;
      if (!("value" in descriptor) || descriptor.get || descriptor.set || !descriptor.enumerable) {
        throw new Error("PROVIDER_RESPONSE_ACCESSOR");
      }
      return descriptor.value;
    };
    if (status === "SUCCEEDED") {
      const providerRequestId = read("providerRequestId");
      if (!isNonEmptyString(providerRequestId) || providerRequestId.length > 512 ||
          !Object.prototype.hasOwnProperty.call(descriptors, "result")) return null;
      const result = snapshotJson(read("result"), 0, { nodes: 0, bytes: 0 });
      if (result === INVALID_JSON) return null;
      const serialized = JSON.stringify(result);
      if (serialized === undefined || serialized.length > 1_000_000) return null;
      return Object.freeze({ status, providerRequestId, result });
    }
    if (status === "FAILED") {
      const providerRequestId = read("providerRequestId");
      const code = read("code");
      const message = read("message");
      if (!isNonEmptyString(providerRequestId) || providerRequestId.length > 512 ||
          (code !== undefined && (typeof code !== "string" || code.length > 256)) ||
          (message !== undefined && (typeof message !== "string" || message.length > 4_096))) return null;
      return Object.freeze({
        status,
        providerRequestId,
        code: typeof code === "string" ? code : "PROVIDER_FAILED",
        message: typeof message === "string" ? message : "Provider reported failure.",
      });
    }
    if (status === "PROCESSING") {
      const providerRequestId = read("providerRequestId");
      return isNonEmptyString(providerRequestId) && providerRequestId.length <= 512
        ? Object.freeze({ status, providerRequestId }) : null;
    }
    if (status === "NOT_FOUND") return Object.freeze({ status });
    const reason = read("reason");
    if (reason !== undefined && (typeof reason !== "string" || reason.length > 4_096)) return null;
    return Object.freeze({ status: "UNKNOWN" as const, reason: isNonEmptyString(reason) ? reason : "PROVIDER_STATUS_UNKNOWN" });
  } catch {
    return null;
  }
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

  let rawObservation: unknown;
  let lookupTimeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_resolve, reject) => {
      lookupTimeout = setTimeout(
        () => reject(new Error("PROVIDER_STATUS_LOOKUP_TIMEOUT")),
        lookupTimeoutMilliseconds,
      );
    });
    rawObservation = await Promise.race([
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

  const observation = snapshotObservation(rawObservation);
  if (!observation) {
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
