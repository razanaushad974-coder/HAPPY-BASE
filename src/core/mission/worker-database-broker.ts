import type { ExecutionRequest } from "../execution/types";
import type {
  DispatchAttemptFence,
  DispatchAttemptClaimResult,
  ProviderStartIntentResult,
  DispatchAttemptRecordResult,
} from "./dispatch-attempt-runtime-gate";

import {
  isVerifiedWorkerIdentity,
  type VerifiedWorkerIdentity,
  type WorkerCapability,
} from "./trusted-worker-identity";

/**
 * Code-level boundary for a future worker identity broker.
 *
 * This module intentionally contains no PostgreSQL client, Supabase service
 * key, SQL execution surface, HTTP adapter, or credential provisioning. A
 * production connector must authenticate as a distinct database principal;
 * passing these fields as SQL parameters or custom GUCs is NOT authentication.
 */

export interface WorkerPrincipalRegistration {
  readonly principalId: string;
  readonly issuer: string;
  readonly subject: string;
  readonly audience: string;
  readonly environment: string;
  readonly enabled: boolean;
  readonly capabilities: readonly WorkerCapability[];
  readonly revokedAt?: number | null;
}

export interface WorkerPrincipalRegistry {
  /** Must read from an operator-controlled, authoritative registry. */
  findByIssuerSubjectEnvironment(input: {
    issuer: string;
    subject: string;
    environment: string;
  }): Promise<WorkerPrincipalRegistration | null>;
}

export type WorkerBrokerOperation =
  | "claim_task"
  | "enqueue_dispatch"
  | "record_dispatch_outcome"
  | "claim_dispatch_attempt"
  | "mark_dispatch_provider_start_intent"
  | "heartbeat_dispatch_attempt"
  | "record_dispatch_attempt_outcome"
  | "recover_dispatch_attempt"
  | "mark_recovered_provider_start_intent"
  | "heartbeat_recovered_dispatch_attempt"
  | "record_recovered_dispatch_outcome"
  | "list_recoverable_dispatches"
  | "append_reconciliation_evidence"
  | "list_reconciliation_evidence"
  | "claim_next_dispatch"
  | "list_authorized_tenant_scopes";

const OPERATION_CAPABILITY: Readonly<Record<WorkerBrokerOperation, WorkerCapability>> = {
  claim_task: "CONTROL",
  enqueue_dispatch: "CONTROL",
  record_dispatch_outcome: "CONTROL",
  claim_dispatch_attempt: "CONTROL",
  mark_dispatch_provider_start_intent: "CONTROL",
  heartbeat_dispatch_attempt: "CONTROL",
  record_dispatch_attempt_outcome: "CONTROL",
  recover_dispatch_attempt: "CONTROL",
  mark_recovered_provider_start_intent: "CONTROL",
  heartbeat_recovered_dispatch_attempt: "CONTROL",
  record_recovered_dispatch_outcome: "CONTROL",
  list_recoverable_dispatches: "CONTROL",
  append_reconciliation_evidence: "VERIFY",
  list_reconciliation_evidence: "VERIFY",
  claim_next_dispatch: "CONTROL",
  list_authorized_tenant_scopes: "CONTROL",
};

export type WorkerBrokerAuthorization =
  | { readonly status: "AUTHORIZED"; readonly registration: WorkerPrincipalRegistration }
  | { readonly status: "NOT_CONNECTED" | "DENIED" };

/**
 * Resolves an attested worker against the live registry on every broker
 * authorization. No positive registry cache is provided here: revocation must
 * take effect at the authoritative lookup boundary.
 */
export async function authorizeWorkerBrokerOperation(input: {
  identity: VerifiedWorkerIdentity | null;
  operation: WorkerBrokerOperation;
  registry: WorkerPrincipalRegistry | null;
  now?: () => number;
}): Promise<WorkerBrokerAuthorization> {
  if (!input.registry) return { status: "NOT_CONNECTED" };
  if (!isVerifiedWorkerIdentity(input.identity)) return { status: "DENIED" };

  try {
    const nowMs = (input.now ?? Date.now)();
    if (!Number.isFinite(nowMs) || nowMs < 0) return { status: "DENIED" };
    const now = Math.floor(nowMs / 1000);
    if (input.identity.expiresAt <= now) return { status: "DENIED" };

    const registration = await input.registry.findByIssuerSubjectEnvironment({
      issuer: input.identity.issuer,
      subject: input.identity.principal,
      environment: input.identity.environment,
    });
    if (!registration) return { status: "DENIED" };

    const requiredCapability = OPERATION_CAPABILITY[input.operation];
    const capabilities = registration.capabilities;
    if (
      typeof registration.principalId !== "string" || !registration.principalId.trim() ||
      typeof registration.issuer !== "string" ||
      typeof registration.subject !== "string" ||
      typeof registration.environment !== "string" ||
      typeof registration.audience !== "string" ||
      typeof registration.enabled !== "boolean" ||
      !Array.isArray(capabilities) ||
      capabilities.length === 0 ||
      capabilities.some((capability) =>
        typeof capability !== "string" ||
        !Object.values(OPERATION_CAPABILITY).includes(capability as WorkerCapability) &&
        !["CODE", "FILE", "API", "BROWSER", "SHELL", "DATABASE", "AI", "DEPLOYMENT", "PUBLISH", "AUTOMATION", "DEPLOY", "PERSIST"].includes(capability)
      ) ||
      new Set(capabilities).size !== capabilities.length ||
      !registration.enabled ||
      registration.revokedAt != null ||
      registration.issuer !== input.identity.issuer ||
      registration.subject !== input.identity.principal ||
      registration.environment !== input.identity.environment ||
      registration.audience !== input.identity.audience ||
      !capabilities.includes(requiredCapability) ||
      !input.identity.capabilities.includes(requiredCapability)
    ) return { status: "DENIED" };

    // Return an immutable snapshot, not a mutable object owned by the registry.
    const authorizedRegistration: WorkerPrincipalRegistration = Object.freeze({
      principalId: registration.principalId,
      issuer: registration.issuer,
      subject: registration.subject,
      audience: registration.audience,
      environment: registration.environment,
      enabled: registration.enabled,
      capabilities: Object.freeze([...capabilities]),
      revokedAt: registration.revokedAt ?? null,
    });
    return { status: "AUTHORIZED", registration: authorizedRegistration };
  } catch {
    // Registry outage or malformed records must never downgrade to user auth.
    return { status: "DENIED" };
  }
}

export interface WorkerTenantScope {
  /** Database lookup selector; the DB independently derives identity from session_user. */
  readonly workerPrincipalId: string;
  readonly organizationId: string;
  readonly workspaceId: string;
  /** User selector; must match the live worker tenant grant and active memberships. */
  readonly userId: string;
}

export interface WorkerTaskLease {
  readonly leaseId: string;
  readonly attempt: number;
  readonly fencingToken: number;
  readonly expiresAt: string;
  readonly taskVersion: number;
  /** Exact, database-verified READY execution envelope with founder approval. */
  readonly executionRequest: ExecutionRequest;
}

export interface WorkerDispatchOutbox {
  readonly outboxId: string;
  readonly organizationId: string;
  readonly workspaceId: string;
  readonly userId: string;
  readonly missionId: string;
  readonly taskId: string;
  readonly leaseId: string;
  readonly fencingToken: number;
  readonly attempt: number;
  readonly executionRequestId: string;
  readonly idempotencyKey: string;
  readonly capability: string;
  readonly action: string;
  readonly payloadDigest: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly outcome: Readonly<Record<string, unknown>>;
  readonly status: "PENDING" | "DISPATCHED" | "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED";
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface WorkerReconciliationEvidence {
  readonly evidenceId: string;
  readonly outboxId: string;
  readonly idempotencyKey: string;
  readonly providerId: string;
  readonly observationStatus: "SUCCEEDED" | "FAILED" | "PROCESSING" | "NOT_FOUND" | "UNKNOWN";
  readonly observedAt: string;
  readonly observation: Readonly<Record<string, unknown>>;
}


/** A one-time bearer capability. The raw token is returned only by the recovery claim RPC. */
export interface DispatchRecoveryCapability {
  readonly token: string;
  readonly expiresAt: string;
}

export type DispatchRecoveryClaimResult =
  | { readonly status: "RECOVERED"; readonly fence: DispatchAttemptFence; readonly capability: DispatchRecoveryCapability }
  | { readonly status: "BUSY" | "RECONCILIATION_REQUIRED" | "RECOVERY_ALREADY_ISSUED" | "DENIED" };

export type DispatchRecoveryIntentResult =
  | { readonly status: "COMMITTED"; readonly fence: DispatchAttemptFence }
  | { readonly status: "ALREADY_COMMITTED" | "STALE" | "EXPIRED" | "RECONCILIATION_REQUIRED" | "DENIED" };

export type RecoverableDispatchCandidate =
  | {
      readonly status: "RECOVERY_CANDIDATE";
      readonly outboxId: string;
      readonly missionId: string;
      readonly taskId: string;
      readonly executionRequestId: string;
      readonly leaseId: string;
      readonly fencingToken: number;
      readonly attemptEpoch: number;
      readonly attemptExpiresAt: string;
      readonly idempotencyKey: string;
      readonly payloadDigest: string;
      readonly request: ExecutionRequest;
    }
  | {
      readonly status: "RECONCILIATION_REQUIRED" | "BUSY";
      readonly outboxId: string;
      readonly missionId: string;
      readonly taskId: string;
      readonly executionRequestId: string;
      readonly attemptEpoch: number | null;
      readonly attemptExpiresAt: string | null;
    };

/**
 * Fixed-operation broker contract. Implementations must use a dedicated
 * PostgreSQL LOGIN role and call only the worker-specific SECURITY DEFINER
 * RPCs. No generic SQL, arbitrary query, or table CRUD is exposed.
 */
export interface WorkerDatabaseBroker {
  claimTask(input: {
    tenantScope: WorkerTenantScope;
    missionId: string;
    taskId: string;
    ownerId: string;
    leaseMilliseconds: number;
  }): Promise<WorkerTaskLease>;

  heartbeatLease(input: {
    tenantScope: WorkerTenantScope;
    missionId: string;
    taskId: string;
    leaseId: string;
    ownerId: string;
    fencingToken: number;
    leaseMilliseconds: number;
  }): Promise<string>;

  enqueueDispatch(input: {
    tenantScope: WorkerTenantScope;
    missionId: string;
    taskId: string;
    leaseId: string;
    ownerId: string;
    fencingToken: number;
    executionRequestId: string;
    idempotencyKey: string;
    capability: string;
    action: string;
    payloadDigest: string;
    payload: Readonly<Record<string, unknown>>;
  }): Promise<WorkerDispatchOutbox>;

  /** Atomically selects the next eligible PENDING outbox row under a live fenced lease. */
  claimNextDispatch(input: {
    tenantScope: WorkerTenantScope;
    /** Server-generated worker-instance owner; never accepted from a user request. */
    ownerId: string;
  }): Promise<WorkerDispatchOutbox | null>;

  claimDispatch(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    leaseId: string;
    ownerId: string;
    fencingToken: number;
  }): Promise<WorkerDispatchOutbox>;

  recordDispatchOutcome(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    leaseId: string;
    ownerId: string;
    fencingToken: number;
    status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED";
    outcome: Readonly<Record<string, unknown>>;
  }): Promise<WorkerDispatchOutbox>;

  /** Claims/takes over only an expired pre-provider-start attempt for an already DISPATCHED outbox. */
  claimDispatchAttempt?(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    ownerId: string;
    leaseMilliseconds: number;
  }): Promise<DispatchAttemptClaimResult>;

  /** Commits the one-way provider-start barrier for the exact current attempt fence. */
  markDispatchProviderStartIntent?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    providerId: string;
  }): Promise<ProviderStartIntentResult>;

  /** Extends the current attempt fence; started attempts are never transferred to another owner. */
  heartbeatDispatchAttempt?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    leaseMilliseconds: number;
  }): Promise<DispatchAttemptRecordResult>;

  /** Atomically records the outbox outcome and terminal attempt observation under both fences. */
  recordDispatchAttemptOutcome?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    leaseId: string;
    ownerId: string;
    fencingToken: number;
    status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED";
    outcome: Readonly<Record<string, unknown>>;
  }): Promise<WorkerDispatchOutbox>;


  /** Bounded discovery only; returned IDs are selectors, never authority to recover. */
  listRecoverableDispatches?(input: {
    tenantScope: WorkerTenantScope;
    limit: number;
  }): Promise<readonly RecoverableDispatchCandidate[]>;

  /** Rotates only a provably pre-start attempt; never changes the original task lease/outbox binding. */
  recoverDispatchAttempt?(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    leaseMilliseconds: number;
  }): Promise<DispatchRecoveryClaimResult>;

  /** One-way provider-start barrier; an unknown RPC result must prevent provider invocation. */
  markRecoveredProviderStartIntent?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    capability: DispatchRecoveryCapability;
    providerId: string;
  }): Promise<DispatchRecoveryIntentResult>;

  /** Extends only the recovered attempt, never the original task lease. */
  heartbeatRecoveredDispatchAttempt?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    capability: DispatchRecoveryCapability;
    leaseMilliseconds: number;
  }): Promise<DispatchAttemptRecordResult>;

  /** Separate recovery-aware transaction; must not call the legacy lease-owner outcome RPC. */
  recordRecoveredDispatchOutcome?(input: {
    tenantScope: WorkerTenantScope;
    fence: DispatchAttemptFence;
    capability: DispatchRecoveryCapability;
    status: "ACKNOWLEDGED" | "AMBIGUOUS" | "FAILED" | "RECONCILIATION_REQUIRED";
    outcome: Readonly<Record<string, unknown>>;
  }): Promise<WorkerDispatchOutbox>;

  appendReconciliationEvidence(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    evidenceId: string;
    idempotencyKey: string;
    providerId: string;
    observedAt: string;
    status: WorkerReconciliationEvidence["observationStatus"];
    observation: Readonly<Record<string, unknown>>;
  }): Promise<string>;

  /** Lists only active CONTROL grants for the session_user-derived worker principal. */
  listAuthorizedTenantScopes?(): Promise<readonly WorkerTenantScope[]>;

  listReconciliationEvidence(input: {
    tenantScope: WorkerTenantScope;
    outboxId: string;
    missionId: string;
    taskId: string;
    executionRequestId: string;
  }): Promise<readonly WorkerReconciliationEvidence[]>;
}
