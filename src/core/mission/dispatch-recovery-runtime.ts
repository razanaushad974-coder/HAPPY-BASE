/**
 * Model B process-restart recovery orchestrator.
 *
 * This is intentionally NOT wired into the durable worker loop yet. It may be
 * enabled only after the recovery SECURITY DEFINER RPCs and PostgreSQL 17
 * concurrency/ACL proofs exist. It never uses the legacy lease-owner outcome
 * path and never retries a provider invocation.
 */
import type {
  DispatchAttemptFence,
  DispatchAttemptOutcome,
  DispatchAttemptProvider,
} from "./dispatch-attempt-runtime-gate";
import type {
  DispatchRecoveryCapability,
  RecoverableDispatchCandidate,
  WorkerDatabaseBroker,
  WorkerTenantScope,
} from "./worker-database-broker";

export type DispatchRecoveryRuntimeResult =
  | { readonly status: "NOT_CONNECTED" | "IDLE" | "BUSY" | "RECONCILIATION_ONLY" | "DENIED" }
  | { readonly status: "DISCOVERY_FAILED" | "RECOVERY_CLAIM_UNKNOWN" | "PROVIDER_UNAVAILABLE" | "START_BARRIER_UNKNOWN" }
  | { readonly status: "START_BARRIER_NOT_COMMITTED"; readonly reason: string }
  | { readonly status: "OUTCOME_NOT_RECORDED"; readonly reason: "DO_NOT_REPLAY" }
  | { readonly status: "RECORDED"; readonly outcome: DispatchAttemptOutcome["status"]; readonly outboxId: string };

export interface RecoverableDispatchProvider extends DispatchAttemptProvider {
  /** Implementations should honor abort; an ignored abort still becomes ambiguous. */
  dispatch(signal?: AbortSignal): Promise<DispatchAttemptOutcome>;
}

function nonEmpty(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function validFence(
  fence: DispatchAttemptFence,
  candidate: RecoverableDispatchCandidate,
  ownerId: string,
): boolean {
  return !!fence && fence.outboxId === candidate.outboxId &&
    nonEmpty(fence.attemptId) && Number.isSafeInteger(fence.epoch) && fence.epoch > 0 &&
    nonEmpty(fence.claimToken) && fence.ownerId === ownerId &&
    Number.isFinite(Date.parse(fence.expiresAt));
}

function sameFence(a: DispatchAttemptFence, b: DispatchAttemptFence): boolean {
  return a.outboxId === b.outboxId && a.attemptId === b.attemptId &&
    a.epoch === b.epoch && a.claimToken === b.claimToken &&
    a.ownerId === b.ownerId && a.expiresAt === b.expiresAt;
}

function validCapability(
  capability: DispatchRecoveryCapability,
  nowMs: number,
): boolean {
  const expiry = Date.parse(capability?.expiresAt ?? "");
  return !!capability && nonEmpty(capability.token) &&
    capability.token.length <= 4096 && Number.isFinite(expiry) && expiry > nowMs;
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
 * Discovers a bounded page and attempts at most one provider dispatch.
 * Unknown claim/start/outcome RPC responses are hard stops for that dispatch.
 */
export async function runNextRecoverableDispatch(input: {
  readonly broker: WorkerDatabaseBroker;
  readonly tenantScope: WorkerTenantScope;
  readonly ownerId: string;
  readonly leaseMilliseconds: number;
  readonly limit: number;
  readonly resolveProvider: (candidate: RecoverableDispatchCandidate) =>
    Promise<RecoverableDispatchProvider | null>;
  readonly now?: () => number;
}): Promise<DispatchRecoveryRuntimeResult> {
  const broker = input.broker;
  if (!broker || !input.tenantScope || !nonEmpty(input.ownerId) ||
      !Number.isSafeInteger(input.leaseMilliseconds) ||
      input.leaseMilliseconds < 5_000 || input.leaseMilliseconds > 300_000 ||
      !Number.isSafeInteger(input.limit) || input.limit < 1 || input.limit > 100 ||
      typeof input.resolveProvider !== "function") return { status: "DENIED" };

  if (!broker.listRecoverableDispatches || !broker.recoverDispatchAttempt ||
      !broker.markRecoveredProviderStartIntent || !broker.heartbeatRecoveredDispatchAttempt ||
      !broker.recordRecoveredDispatchOutcome) return { status: "NOT_CONNECTED" };

  let candidates: readonly RecoverableDispatchCandidate[];
  try {
    candidates = await broker.listRecoverableDispatches({
      tenantScope: input.tenantScope,
      limit: input.limit,
    });
  } catch {
    return { status: "DISCOVERY_FAILED" };
  }
  if (!Array.isArray(candidates) || candidates.length > input.limit) return { status: "DENIED" };
  if (candidates.length === 0) return { status: "IDLE" };

  let sawBusy = false;
  let sawReconciliation = false;
  for (const candidate of candidates) {
    if (!candidate || !nonEmpty(candidate.outboxId) ||
        !nonEmpty(candidate.missionId) || !nonEmpty(candidate.taskId) ||
        !Number.isFinite(Date.parse(candidate.availableAt))) return { status: "DENIED" };

    let claim;
    try {
      claim = await broker.recoverDispatchAttempt({
        tenantScope: input.tenantScope,
        outboxId: candidate.outboxId,
        ownerId: input.ownerId,
        leaseMilliseconds: input.leaseMilliseconds,
      });
    } catch {
      // The claim may have committed. Do not infer ownership from a lost reply.
      return { status: "RECOVERY_CLAIM_UNKNOWN" };
    }
    if (claim.status === "BUSY") { sawBusy = true; continue; }
    if (claim.status === "RECONCILIATION_ONLY") { sawReconciliation = true; continue; }
    if (claim.status !== "ACQUIRED" ||
        !validFence(claim.fence, candidate, input.ownerId) ||
        !validCapability(claim.capability, (input.now ?? Date.now)())) {
      return { status: "DENIED" };
    }

    let provider: RecoverableDispatchProvider | null;
    try {
      provider = await input.resolveProvider(candidate);
    } catch {
      return { status: "PROVIDER_UNAVAILABLE" };
    }
    if (!provider || !nonEmpty(provider.providerId) || typeof provider.dispatch !== "function") {
      return { status: "PROVIDER_UNAVAILABLE" };
    }

    let start;
    try {
      start = await broker.markRecoveredProviderStartIntent({
        tenantScope: input.tenantScope,
        fence: claim.fence,
        capability: claim.capability,
        providerId: provider.providerId,
      });
    } catch {
      // Start intent may have committed even though its response was lost.
      return { status: "START_BARRIER_UNKNOWN" };
    }
    if (start.status !== "COMMITTED" || !sameFence(claim.fence, start.fence)) {
      return {
        status: "START_BARRIER_NOT_COMMITTED",
        reason: start.status === "STALE" || start.status === "EXPIRED"
          ? "ATTEMPT_FENCE_STALE_OR_EXPIRED"
          : "START_INTENT_NOT_CONFIRMED_FOR_EXACT_FENCE",
      };
    }

    const controller = new AbortController();
    let heartbeatFailed = false;
    let heartbeatStopped = false;
    let heartbeatTimer: ReturnType<typeof setTimeout> | undefined;
    let wakeHeartbeat: (() => void) | undefined;
    const heartbeatInterval = Math.max(1_000, Math.floor(input.leaseMilliseconds / 3));
    const heartbeatLoop = (async () => {
      while (!heartbeatStopped) {
        await new Promise<void>((resolve) => {
          wakeHeartbeat = resolve;
          heartbeatTimer = setTimeout(resolve, heartbeatInterval);
        });
        if (heartbeatStopped) return;
        try {
          const heartbeat = await broker.heartbeatRecoveredDispatchAttempt!({
            tenantScope: input.tenantScope,
            fence: claim.fence,
            capability: claim.capability,
            leaseMilliseconds: input.leaseMilliseconds,
          });
          if (heartbeat.status !== "RECORDED" && heartbeat.status !== "ALREADY_RECORDED") {
            heartbeatFailed = true;
            controller.abort();
            return;
          }
        } catch {
          heartbeatFailed = true;
          controller.abort();
          return;
        }
      }
    })();

    let outcome: DispatchAttemptOutcome;
    try {
      const observation: unknown = await provider.dispatch(controller.signal);
      outcome = validOutcome(observation)
        ? observation
        : { status: "AMBIGUOUS", outcome: { reason: "PROVIDER_RESULT_INVALID_OR_NON_JSON" } };
    } catch {
      outcome = { status: "AMBIGUOUS", outcome: { reason: "PROVIDER_RESULT_UNKNOWN_OR_ABORTED" } };
    } finally {
      heartbeatStopped = true;
      if (heartbeatTimer !== undefined) clearTimeout(heartbeatTimer);
      wakeHeartbeat?.();
    }
    await heartbeatLoop;
    if (heartbeatFailed) {
      outcome = { status: "AMBIGUOUS", outcome: { reason: "RECOVERY_HEARTBEAT_LOST" } };
    }

    try {
      await broker.recordRecoveredDispatchOutcome({
        tenantScope: input.tenantScope,
        fence: claim.fence,
        capability: claim.capability,
        status: outcome.status,
        outcome: outcome.outcome,
      });
    } catch {
      return { status: "OUTCOME_NOT_RECORDED", reason: "DO_NOT_REPLAY" };
    }
    return { status: "RECORDED", outcome: outcome.status, outboxId: candidate.outboxId };
  }

  if (sawReconciliation) return { status: "RECONCILIATION_ONLY" };
  if (sawBusy) return { status: "BUSY" };
  return { status: "IDLE" };
}
