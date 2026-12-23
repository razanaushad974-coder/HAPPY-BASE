/**
 * Provider-start gate for durable dispatch attempts.
 *
 * This is a runtime orchestration primitive, not a database lock or a
 * PostgreSQL implementation. Its broker must map each operation to an
 * authenticated, transactionally fenced database RPC. A provider is never
 * called until the start-intent RPC confirms fresh COMMITTED for
 * the exact current fence returned by the claim RPC.
 */

export interface DispatchAttemptFence {
  readonly outboxId: string;
  readonly attemptId: string;
  readonly epoch: number;
  readonly claimToken: string;
  readonly ownerId: string;
  readonly expiresAt: string;
}

export type DispatchAttemptClaimResult =
  | { readonly status: "ACQUIRED"; readonly fence: DispatchAttemptFence }
  | { readonly status: "BUSY" }
  | { readonly status: "RECONCILIATION_ONLY" }
  | { readonly status: "DENIED" };

export type ProviderStartIntentResult =
  | { readonly status: "COMMITTED"; readonly fence: DispatchAttemptFence }
  | { readonly status: "ALREADY_COMMITTED" }
  | { readonly status: "STALE" | "EXPIRED" | "RECONCILIATION_ONLY" | "DENIED" };

export type DispatchAttemptOutcome =
  | { readonly status: "ACKNOWLEDGED"; readonly outcome: Readonly<Record<string, unknown>> }
  | { readonly status: "FAILED"; readonly outcome: Readonly<Record<string, unknown>> }
  | { readonly status: "AMBIGUOUS"; readonly outcome: Readonly<Record<string, unknown>> }
  | { readonly status: "RECONCILIATION_REQUIRED"; readonly outcome: Readonly<Record<string, unknown>> };

export type DispatchAttemptRecordResult =
  | { readonly status: "RECORDED" | "ALREADY_RECORDED" }
  | { readonly status: "STALE" | "EXPIRED" | "CONFLICT" | "DENIED" | "RECONCILIATION_REQUIRED" | "TERMINAL" };

export interface DispatchAttemptRuntimeBroker {
  /** Must atomically claim or take over only an expired pre-start attempt. */
  claim(input: {
    readonly outboxId: string;
    readonly ownerId: string;
    readonly leaseMilliseconds: number;
  }): Promise<DispatchAttemptClaimResult>;

  /** Must commit the provider-start barrier before returning COMMITTED. */
  markProviderStartIntent(input: {
    readonly fence: DispatchAttemptFence;
    readonly providerId: string;
  }): Promise<ProviderStartIntentResult>;

  /** Must accept one outcome only for the exact current attempt fence. */
  recordOutcome(input: {
    readonly fence: DispatchAttemptFence;
    readonly outcome: DispatchAttemptOutcome;
  }): Promise<DispatchAttemptRecordResult>;
}

export interface DispatchAttemptProvider {
  readonly providerId: string;
  dispatch(): Promise<DispatchAttemptOutcome>;
}

export type GatedDispatchResult =
  | { readonly status: "BUSY" | "RECONCILIATION_ONLY" | "DENIED" }
  | { readonly status: "START_BARRIER_NOT_COMMITTED"; readonly reason: string }
  | { readonly status: "OUTCOME_NOT_RECORDED"; readonly reason: string }
  | { readonly status: "RECORDED"; readonly outcome: DispatchAttemptOutcome["status"] };

export function isValidDispatchAttemptFence(value: DispatchAttemptFence, expected: {
  outboxId: string;
  ownerId: string;
}): boolean {
  return value !== null && typeof value === "object" &&
    value.outboxId === expected.outboxId &&
    typeof value.attemptId === "string" && value.attemptId.trim().length > 0 &&
    Number.isSafeInteger(value.epoch) && value.epoch > 0 &&
    typeof value.claimToken === "string" && value.claimToken.trim().length > 0 &&
    value.ownerId === expected.ownerId &&
    typeof value.expiresAt === "string" &&
    Number.isFinite(Date.parse(value.expiresAt));
}

export function sameDispatchAttemptFence(a: DispatchAttemptFence, b: DispatchAttemptFence): boolean {
  return a.outboxId === b.outboxId &&
    a.attemptId === b.attemptId &&
    a.epoch === b.epoch &&
    a.claimToken === b.claimToken &&
    a.ownerId === b.ownerId &&
    a.expiresAt === b.expiresAt;
}

function validOutcome(value: unknown): value is DispatchAttemptOutcome {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const candidate = value as { status?: unknown; outcome?: unknown };
  if (!["ACKNOWLEDGED", "FAILED", "AMBIGUOUS", "RECONCILIATION_REQUIRED"].includes(String(candidate.status)) ||
      !candidate.outcome || typeof candidate.outcome !== "object" || Array.isArray(candidate.outcome)) return false;
  try {
    const serialized = JSON.stringify(candidate.outcome);
    return typeof serialized === "string" && serialized.length <= 1_000_000;
  } catch {
    return false;
  }
}

/**
 * Runs exactly one provider attempt behind the durable start-intent barrier.
 * It never retries a provider call. Any unknown provider result is recorded as
 * AMBIGUOUS; failure to persist that result is returned as a hard stop.
 */
export async function runDispatchAttemptBehindStartBarrier(input: {
  readonly broker: DispatchAttemptRuntimeBroker;
  readonly outboxId: string;
  readonly ownerId: string;
  readonly leaseMilliseconds: number;
  readonly provider: DispatchAttemptProvider;
}): Promise<GatedDispatchResult> {
  if (
    !input.broker ||
    typeof input.outboxId !== "string" || !input.outboxId.trim() ||
    typeof input.ownerId !== "string" || !input.ownerId.trim() ||
    !Number.isSafeInteger(input.leaseMilliseconds) ||
    input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000 ||
    !input.provider || typeof input.provider.providerId !== "string" ||
    !input.provider.providerId.trim() || typeof input.provider.dispatch !== "function"
  ) return { status: "DENIED" };

  let claim: DispatchAttemptClaimResult;
  try {
    claim = await input.broker.claim({
      outboxId: input.outboxId,
      ownerId: input.ownerId,
      leaseMilliseconds: input.leaseMilliseconds,
    });
  } catch {
    return { status: "DENIED" };
  }
  // Runtime adapters are not protected by the TypeScript return type. Reject
  // malformed RPC payloads before inspecting discriminants or invoking a provider.
  if (!claim || typeof claim !== "object" || typeof (claim as { status?: unknown }).status !== "string") {
    return { status: "DENIED" };
  }
  if (claim.status === "BUSY") return { status: "BUSY" };
  if (claim.status === "RECONCILIATION_ONLY") return { status: "RECONCILIATION_ONLY" };
  if (claim.status !== "ACQUIRED" ||
      !isValidDispatchAttemptFence(claim.fence, { outboxId: input.outboxId, ownerId: input.ownerId }) ||
      Date.parse(claim.fence.expiresAt) <= Date.now()) {
    return { status: "DENIED" };
  }

  let intent: ProviderStartIntentResult;
  try {
    intent = await input.broker.markProviderStartIntent({
      fence: claim.fence,
      providerId: input.provider.providerId,
    });
  } catch {
    return { status: "START_BARRIER_NOT_COMMITTED", reason: "START_INTENT_RPC_FAILED" };
  }
  if (!intent || typeof intent !== "object" || typeof (intent as { status?: unknown }).status !== "string") {
    return { status: "START_BARRIER_NOT_COMMITTED", reason: "START_INTENT_RESULT_INVALID" };
  }
  if (
    intent.status !== "COMMITTED" ||
    !isValidDispatchAttemptFence(intent.fence, { outboxId: input.outboxId, ownerId: input.ownerId }) ||
    !sameDispatchAttemptFence(claim.fence, intent.fence)
  ) {
    return {
      status: "START_BARRIER_NOT_COMMITTED",
      reason: intent.status === "STALE" || intent.status === "EXPIRED"
        ? "ATTEMPT_FENCE_STALE_OR_EXPIRED"
        : intent.status === "ALREADY_COMMITTED"
          ? "START_INTENT_ALREADY_EXISTS; RECONCILIATION_ONLY"
          : "START_INTENT_NOT_COMMITTED_FOR_CURRENT_FENCE",
    };
  }

  // The lease may expire while the start-intent RPC is in flight. Re-check
  // immediately before the external side effect; a committed intent alone does
  // not authorize execution under an expired fence.
  if (Date.parse(claim.fence.expiresAt) <= Date.now()) {
    return { status: "START_BARRIER_NOT_COMMITTED", reason: "ATTEMPT_FENCE_EXPIRED_BEFORE_PROVIDER_START" };
  }

  let outcome: DispatchAttemptOutcome;
  try {
    const observation: unknown = await input.provider.dispatch();
    outcome = validOutcome(observation)
      ? observation
      : { status: "AMBIGUOUS", outcome: { reason: "PROVIDER_RESULT_INVALID_OR_NON_JSON" } };
  } catch {
    outcome = { status: "AMBIGUOUS", outcome: { reason: "PROVIDER_RESULT_UNKNOWN" } };
  }

  try {
    const recorded = await input.broker.recordOutcome({ fence: claim.fence, outcome });
    if (recorded.status !== "RECORDED" && recorded.status !== "ALREADY_RECORDED") {
      return { status: "OUTCOME_NOT_RECORDED", reason: "FENCED_OUTCOME_REJECTED; DO_NOT_REPLAY" };
    }
  } catch {
    return { status: "OUTCOME_NOT_RECORDED", reason: "OUTCOME_RPC_FAILED; DO_NOT_REPLAY" };
  }
  return { status: "RECORDED", outcome: outcome.status };
}
