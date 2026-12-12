/**
 * Pure dispatch-attempt epoch state machine.
 *
 * This is an executable domain contract, NOT a durable lock. Production use
 * must mirror every transition in one authenticated PostgreSQL transaction
 * before the provider can be called. Never use this module as a local mutex.
 */

export type DispatchAttemptStatus =
  | "CLAIMED"
  | "PROVIDER_START_INTENT"
  | "COMPLETED"
  | "AMBIGUOUS"
  | "FAILED"
  | "RECONCILIATION_REQUIRED";

export interface DispatchAttempt {
  readonly outboxId: string;
  readonly epoch: number;
  readonly claimToken: string;
  readonly ownerId: string;
  readonly claimedAtMs: number;
  readonly expiresAtMs: number;
  readonly providerStartIntentAtMs: number | null;
  readonly status: DispatchAttemptStatus;
  readonly outcome: Readonly<Record<string, unknown>> | null;
}

export interface DispatchAttemptClaim {
  readonly outboxId: string;
  readonly claimToken: string;
  readonly ownerId: string;
  readonly nowMs: number;
  readonly leaseMilliseconds: number;
}

export type DispatchAttemptClaimResult =
  | { readonly status: "ACQUIRED"; readonly attempt: DispatchAttempt }
  | { readonly status: "BUSY"; readonly attempt: DispatchAttempt }
  | { readonly status: "RECONCILIATION_ONLY"; readonly attempt: DispatchAttempt }
  | { readonly status: "INVALID_INPUT" };

export type DispatchAttemptMutationResult =
  | { readonly status: "UPDATED"; readonly attempt: DispatchAttempt }
  | { readonly status: "ALREADY_APPLIED"; readonly attempt: DispatchAttempt }
  | { readonly status: "STALE_OR_EXPIRED" }
  | { readonly status: "INVALID_TRANSITION" };

const TERMINAL = new Set<DispatchAttemptStatus>([
  "COMPLETED", "AMBIGUOUS", "FAILED", "RECONCILIATION_REQUIRED",
]);

function validClaim(input: DispatchAttemptClaim): boolean {
  return typeof input.outboxId === "string" && input.outboxId.trim().length > 0 &&
    typeof input.claimToken === "string" && input.claimToken.trim().length > 0 &&
    typeof input.ownerId === "string" && input.ownerId.trim().length > 0 &&
    Number.isSafeInteger(input.nowMs) && input.nowMs >= 0 &&
    Number.isSafeInteger(input.leaseMilliseconds) &&
    input.leaseMilliseconds >= 5_000 && input.leaseMilliseconds <= 300_000 &&
    Number.isSafeInteger(input.nowMs + input.leaseMilliseconds);
}

function validAttempt(attempt: DispatchAttempt): boolean {
  return typeof attempt.outboxId === "string" && attempt.outboxId.trim().length > 0 &&
    Number.isSafeInteger(attempt.epoch) && attempt.epoch > 0 &&
    typeof attempt.claimToken === "string" && attempt.claimToken.trim().length > 0 &&
    typeof attempt.ownerId === "string" && attempt.ownerId.trim().length > 0 &&
    Number.isSafeInteger(attempt.claimedAtMs) && attempt.claimedAtMs >= 0 &&
    Number.isSafeInteger(attempt.expiresAtMs) && attempt.expiresAtMs > attempt.claimedAtMs &&
    (attempt.providerStartIntentAtMs === null ||
      (Number.isSafeInteger(attempt.providerStartIntentAtMs) &&
       attempt.providerStartIntentAtMs >= attempt.claimedAtMs)) &&
    (attempt.providerStartIntentAtMs === null
      ? attempt.status === "CLAIMED"
      : attempt.status !== "CLAIMED") &&
    (TERMINAL.has(attempt.status) ? attempt.outcome !== null : attempt.outcome === null);
}

function cloneAndFreezeJson<T>(value: T, seen = new WeakMap<object, object>()): T {
  if (value === null || typeof value !== "object") return value;
  const existing = seen.get(value);
  if (existing) return existing as T;

  const clone: object = Array.isArray(value)
    ? []
    : Object.create(Object.getPrototypeOf(value) === null ? null : Object.prototype) as object;
  seen.set(value, clone);

  if (Array.isArray(value)) {
    const target = clone as unknown[];
    for (const item of value) target.push(cloneAndFreezeJson(item, seen));
  } else {
    const target = clone as Record<string, unknown>;
    for (const [key, item] of Object.entries(value)) {
      target[key] = cloneAndFreezeJson(item, seen);
    }
  }
  return Object.freeze(clone) as T;
}

function freezeAttempt(attempt: DispatchAttempt): DispatchAttempt {
  return Object.freeze({
    ...attempt,
    outcome: attempt.outcome === null ? null : cloneAndFreezeJson(attempt.outcome),
  });
}

function ownsCurrentAttempt(
  attempt: DispatchAttempt,
  fence: { readonly epoch: number; readonly claimToken: string; readonly ownerId: string },
): boolean {
  return attempt.epoch === fence.epoch &&
    attempt.claimToken === fence.claimToken &&
    attempt.ownerId === fence.ownerId;
}

/**
 * Acquires epoch 1 or atomically models a pre-start takeover.
 * A provider-start intent is a one-way safety barrier: after it exists,
 * expiration never authorizes another provider attempt.
 */
export function claimDispatchAttempt(
  current: DispatchAttempt | null,
  input: DispatchAttemptClaim,
): DispatchAttemptClaimResult {
  if (!validClaim(input)) return { status: "INVALID_INPUT" };

  if (current === null) {
    return {
      status: "ACQUIRED",
      attempt: freezeAttempt({
        outboxId: input.outboxId,
        epoch: 1,
        claimToken: input.claimToken,
        ownerId: input.ownerId,
        claimedAtMs: input.nowMs,
        expiresAtMs: input.nowMs + input.leaseMilliseconds,
        providerStartIntentAtMs: null,
        status: "CLAIMED",
        outcome: null,
      }),
    };
  }

  if (!validAttempt(current) || current.outboxId !== input.outboxId) {
    return { status: "INVALID_INPUT" };
  }
  if (current.providerStartIntentAtMs !== null || current.status !== "CLAIMED" || TERMINAL.has(current.status)) {
    return { status: "RECONCILIATION_ONLY", attempt: freezeAttempt(current) };
  }
  if (current.expiresAtMs > input.nowMs) {
    return { status: "BUSY", attempt: freezeAttempt(current) };
  }
  if (current.epoch >= Number.MAX_SAFE_INTEGER) return { status: "INVALID_INPUT" };

  return {
    status: "ACQUIRED",
    attempt: freezeAttempt({
      outboxId: current.outboxId,
      epoch: current.epoch + 1,
      claimToken: input.claimToken,
      ownerId: input.ownerId,
      claimedAtMs: input.nowMs,
      expiresAtMs: input.nowMs + input.leaseMilliseconds,
      providerStartIntentAtMs: null,
      status: "CLAIMED",
      outcome: null,
    }),
  };
}

/** Must be durably committed before any provider network request begins. */
export function recordProviderStartIntent(
  current: DispatchAttempt,
  fence: { readonly epoch: number; readonly claimToken: string; readonly ownerId: string },
  nowMs: number,
): DispatchAttemptMutationResult {
  if (!validAttempt(current) || !Number.isSafeInteger(nowMs) || nowMs < 0) {
    return { status: "INVALID_TRANSITION" };
  }
  if (!ownsCurrentAttempt(current, fence) || current.expiresAtMs <= nowMs) {
    return { status: "STALE_OR_EXPIRED" };
  }
  if (current.providerStartIntentAtMs !== null) {
    return { status: "ALREADY_APPLIED", attempt: freezeAttempt(current) };
  }
  if (current.status !== "CLAIMED") return { status: "INVALID_TRANSITION" };

  return {
    status: "UPDATED",
    attempt: freezeAttempt({
      ...current,
      providerStartIntentAtMs: nowMs,
      status: "PROVIDER_START_INTENT",
    }),
  };
}

/** Heartbeats cannot resurrect an expired lease or a stale epoch. */
export function heartbeatDispatchAttempt(
  current: DispatchAttempt,
  fence: { readonly epoch: number; readonly claimToken: string; readonly ownerId: string },
  nowMs: number,
  leaseMilliseconds: number,
): DispatchAttemptMutationResult {
  if (!validAttempt(current) || !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !Number.isSafeInteger(leaseMilliseconds) || leaseMilliseconds < 5_000 ||
      leaseMilliseconds > 300_000 || !Number.isSafeInteger(nowMs + leaseMilliseconds)) {
    return { status: "INVALID_TRANSITION" };
  }
  if (!ownsCurrentAttempt(current, fence) || current.expiresAtMs <= nowMs) {
    return { status: "STALE_OR_EXPIRED" };
  }
  if (TERMINAL.has(current.status)) return { status: "INVALID_TRANSITION" };
  return {
    status: "UPDATED",
    attempt: freezeAttempt({ ...current, expiresAtMs: nowMs + leaseMilliseconds }),
  };
}

/** Outcome writes require the same epoch and a committed provider-start intent. */
export function completeDispatchAttempt(
  current: DispatchAttempt,
  fence: { readonly epoch: number; readonly claimToken: string; readonly ownerId: string },
  nowMs: number,
  status: Extract<DispatchAttemptStatus, "COMPLETED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED">,
  outcome: Readonly<Record<string, unknown>>,
): DispatchAttemptMutationResult {
  if (!validAttempt(current) || !Number.isSafeInteger(nowMs) || nowMs < 0 ||
      !outcome || typeof outcome !== "object" || Array.isArray(outcome)) {
    return { status: "INVALID_TRANSITION" };
  }
  if (!ownsCurrentAttempt(current, fence) || current.expiresAtMs <= nowMs) {
    return { status: "STALE_OR_EXPIRED" };
  }
  if (current.providerStartIntentAtMs === null || current.status !== "PROVIDER_START_INTENT") {
    return { status: "INVALID_TRANSITION" };
  }
  return {
    status: "UPDATED",
    attempt: freezeAttempt({ ...current, status, outcome }),
  };
}
