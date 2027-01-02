import { createHash } from "node:crypto";

import type { AuthenticatedApprovalActor, ApprovalRoleAuthorizer } from "./pipeline-approval-verifier";
import type { FileMutationAuthorizer } from "../execution/file-execution-adapter";
import type { ExecutionRequest } from "../execution/types";
import type { WorkspaceFileOperationRequest } from "../execution/workspace-code-executor";

export type NamedExecutorRole = "FOUNDER" | "ADMIN";
type Scope = { organizationId: string; workspaceId: string };

export interface NamedExecutorContext {
  /** Current server-validated session identity and canonical active tenant membership. */
  executor: AuthenticatedApprovalActor;
  /** Loaded from the durable server-owned execution request, never request JSON. */
  requesterUserId: string;
  inputDigest: string;
  organizationId: string;
  workspaceId: string;
}

export interface NamedExecutorContextProvider {
  getContext(request: ExecutionRequest): Promise<NamedExecutorContext | null>;
}

export interface PersistedApproverMembershipProvider {
  /** Independently loads current approver membership in the exact tenant. */
  getActiveActor(userId: string, scope: Scope, grantId: string): Promise<AuthenticatedApprovalActor | null>;
}

export interface NamedExecutorGrantLookup {
  requestId: string;
  taskId: string;
  missionId: string;
  requesterUserId: string;
  executorUserId: string;
  organizationId: string;
  workspaceId: string;
  targetEntityType: "FILE";
  targetEntityId: string;
  operation: WorkspaceFileOperationRequest["action"];
  sourcePath: string;
  destinationPath: string | null;
  operationDigest: string;
}

export interface NamedExecutorGrant extends NamedExecutorGrantLookup {
  grantId: string;
  approverUserId: string;
  requiredRole: NamedExecutorRole;
  status: "APPROVED" | "REVOKED" | "EXPIRED" | "CONSUMED";
  expiresAt: string;
  consumedAt?: string;
}

export interface NamedExecutorGrantBinding extends NamedExecutorGrantLookup {
  approverUserId: string;
}

export interface NamedExecutorGrantStore {
  /** Tenant-scoped candidate lookup. Must not filter approver by current executor. */
  getApprovedGrant(scope: Scope, lookup: NamedExecutorGrantLookup): Promise<NamedExecutorGrant | null>;
  /** One atomic conditional transition matching every immutable field, including approver and executor. */
  consumeApprovedGrant(scope: Scope, grantId: string, binding: NamedExecutorGrantBinding, consumedAt: string): Promise<boolean>;
}

/**
 * Cross-language canonical FILE mutation digest serialization.
 *
 * V2 uses a fixed field order and UTF-8 byte lengths, not JSON.stringify or
 * PostgreSQL jsonb::text (whose whitespace/key ordering differs). SQL must
 * reproduce these exact records with octet_length(convert_to(value,'UTF8')).
 * Null is encoded as -1:, while an empty string is encoded as 0:.
 */
export function serializeFileMutationOperationDigestV2(
  request: ExecutionRequest,
  operation: WorkspaceFileOperationRequest,
): string {
  const fields: ReadonlyArray<readonly [string, string | null]> = [
    ["requestId", request.id],
    ["requestAction", request.action],
    ["taskId", request.taskId],
    ["missionId", request.missionId],
    ["capability", request.capability],
    ["action", operation.action],
    ["sourcePath", operation.path],
    ["destinationPath", operation.destinationPath ?? null],
    ["content", operation.content ?? null],
    ["expectedPreviousContentHash", operation.expectedPreviousContentHash ?? null],
    ["targetEntityType", request.targetReference?.entityType ?? null],
    ["targetEntityId", request.targetReference?.entityId ?? null],
  ];

  return [
    "HAPPY_FILE_MUTATION_OPERATION_V2",
    ...fields.map(([key, value]) =>
      value === null
        ? `${key}=-1:`
        : `${key}=${Buffer.byteLength(value, "utf8")}:${value}`,
    ),
    "",
  ].join("\n");
}

export function createFileMutationOperationDigest(request: ExecutionRequest, operation: WorkspaceFileOperationRequest): string {
  return createHash("sha256")
    .update(serializeFileMutationOperationDigestV2(request, operation), "utf8")
    .digest("hex");
}

function validActor(actor: AuthenticatedApprovalActor | null, userId: string, scope: Scope): actor is AuthenticatedApprovalActor {
  return !!actor &&
    actor.userId === userId &&
    actor.organizationIds.includes(scope.organizationId) &&
    actor.workspaceIds.includes(scope.workspaceId);
}

/**
 * Distinct-principal FILE grant verifier. It is deliberately separate from the
 * legacy same-actor verifier and is wired into the request-scoped FILE
 * composition. All providers/stores must be server-owned; failures deny authorization.
 */
export class NamedExecutorFileMutationAuthorizer implements FileMutationAuthorizer {
  constructor(
    private readonly contexts: NamedExecutorContextProvider,
    private readonly grants: NamedExecutorGrantStore,
    private readonly approvers: PersistedApproverMembershipProvider,
    private readonly roles: ApprovalRoleAuthorizer,
    private readonly now: () => Date = () => new Date(),
    /**
     * Optional trusted preparation step. It runs only after the exact grant,
     * executor, approver membership, and approver role have been verified,
     * but before the one-time grant is consumed. A failed preparation leaves
     * the grant available for a safe retry.
     */
    private readonly beforeConsume?: (context: NamedExecutorContext) => Promise<boolean>,
    /** Release prepared, temporary resources if the atomic grant consume loses a race. */
    private readonly onConsumeFailure?: (context: NamedExecutorContext) => Promise<void>,
  ) {}

  async authorize(request: ExecutionRequest, operation: WorkspaceFileOperationRequest): Promise<boolean> {
    try {
      if (
        request.capability !== "FILE" ||
        request.action !== operation.action ||
        operation.action === "READ" ||
        !request.id.trim() ||
        !request.taskId.trim() ||
        !request.missionId.trim() ||
        request.targetReference?.entityType !== "FILE" ||
        !request.targetReference.entityId.trim()
      ) return false;

      const context = await this.contexts.getContext(request);
      if (!context) return false;
      const scope = { organizationId: context.organizationId, workspaceId: context.workspaceId };
      const executorId = context.executor?.userId?.trim();
      const requesterId = context.requesterUserId?.trim();
      if (!executorId || !requesterId || !scope.organizationId.trim() || !scope.workspaceId.trim() ||
          !validActor(context.executor, executorId, scope)) return false;

      const lookup: NamedExecutorGrantLookup = {
        requestId: request.id,
        taskId: request.taskId,
        missionId: request.missionId,
        requesterUserId: requesterId,
        executorUserId: executorId,
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        targetEntityType: "FILE",
        targetEntityId: request.targetReference.entityId,
        operation: operation.action,
        sourcePath: operation.path,
        destinationPath: operation.destinationPath ?? null,
        operationDigest: createFileMutationOperationDigest(request, operation),
      };

      const grant = await this.grants.getApprovedGrant(scope, lookup);
      if (!grant || grant.status !== "APPROVED" || grant.consumedAt ||
          grant.executorUserId !== executorId ||
          grant.requesterUserId !== requesterId ||
          grant.requestId !== lookup.requestId ||
          grant.taskId !== lookup.taskId ||
          grant.missionId !== lookup.missionId ||
          grant.organizationId !== scope.organizationId ||
          grant.workspaceId !== scope.workspaceId ||
          grant.targetEntityType !== lookup.targetEntityType ||
          grant.targetEntityId !== lookup.targetEntityId ||
          grant.operation !== lookup.operation ||
          grant.sourcePath !== lookup.sourcePath ||
          grant.destinationPath !== lookup.destinationPath ||
          grant.operationDigest !== lookup.operationDigest ||
          !grant.approverUserId.trim() ||
          grant.approverUserId === requesterId ||
          grant.approverUserId === executorId) return false;

      const now = this.now();
      const expiry = Date.parse(grant.expiresAt);
      if (!Number.isFinite(expiry) || expiry <= now.getTime()) return false;

      // Approver identity comes only from the persisted decision/grant and is
      // independently revalidated; it is never equated to the executor.
      const approver = await this.approvers.getActiveActor(grant.approverUserId, scope, grant.grantId);
      if (!validActor(approver, grant.approverUserId, scope)) return false;
      if (!await this.roles.hasRequiredRole(approver, grant.requiredRole, scope)) return false;

      // Prepare trusted execution resources only after approval has been
      // independently verified. Do this before consumption so provider
      // provisioning failures do not burn a valid one-time grant.
      if (this.beforeConsume && !await this.beforeConsume(context)) return false;

      const binding: NamedExecutorGrantBinding = {
        ...lookup,
        approverUserId: grant.approverUserId,
      };
      let consumed: boolean;
      try {
        consumed = await this.grants.consumeApprovedGrant(scope, grant.grantId, binding, now.toISOString());
      } catch {
        // A transport error can leave the consume outcome ambiguous. No file
        // operation has started yet, so release the temporary lease either way.
        if (this.onConsumeFailure) {
          try { await this.onConsumeFailure(context); } catch { /* Lease TTL is the fallback. */ }
        }
        return false;
      }
      if (!consumed && this.onConsumeFailure) {
        try { await this.onConsumeFailure(context); } catch { /* Lease TTL is the fallback. */ }
      }
      return consumed;
    } catch {
      return false;
    }
  }
}
