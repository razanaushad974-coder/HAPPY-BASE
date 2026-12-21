import type {
  AdapterStatus,
  ExecutionAdapter,
  ExecutionRequest,
  ExecutionResult,
} from "./types";

import type {
  WorkspaceFileExecutor,
  WorkspaceFileOperationRequest,
  WorkspaceFileOperationResult,
} from "./workspace-code-executor";

function baseResult(
  request: ExecutionRequest,
  status: ExecutionResult["status"],
  startedAt: string,
): ExecutionResult {
  return {
    id: crypto.randomUUID(),
    requestId: request.id,
    capability: request.capability,
    status,
    evidenceIds: [],
    startedAt,
    completedAt: new Date().toISOString(),
  };
}

function normalizeOperation(
  value: Record<string, unknown>,
): WorkspaceFileOperationRequest | null {
  const allowedFields = new Set([
    "operation",
    "action",
    "path",
    "destinationPath",
    "content",
    "expectedPreviousContentHash",
  ]);
  if (Object.keys(value).some((key) => !allowedFields.has(key))) {
    return null;
  }

  const hasField = (key: string): boolean =>
    Object.prototype.hasOwnProperty.call(value, key);

  // Reject malformed optional fields instead of silently dropping them.
  // A dropped field can make the operation authorized differ from the
  // persisted JSON envelope that was approved and digested.
  for (const key of [
    "operation",
    "action",
    "path",
    "destinationPath",
    "content",
    "expectedPreviousContentHash",
  ]) {
    if (hasField(key) && typeof value[key] !== "string") {
      return null;
    }
  }

  // The two historical aliases are accepted individually. If both are
  // present they must agree; otherwise the persisted envelope has two
  // competing operation identities and cannot be safely authorized.
  if (
    hasField("operation") &&
    hasField("action") &&
    value.operation !== value.action
  ) {
    return null;
  }

  const action = hasField("operation")
    ? value.operation
    : value.action;

  if (
    action !== "READ" &&
    action !== "CREATE" &&
    action !== "MODIFY" &&
    action !== "COPY" &&
    action !== "MOVE" &&
    action !== "RENAME" &&
    action !== "DELETE"
  ) {
    return null;
  }

  if (typeof value.path !== "string" || !value.path.trim()) {
    return null;
  }
  if (
    hasField("expectedPreviousContentHash") &&
    !(value.expectedPreviousContentHash as string).trim()
  ) {
    return null;
  }

  return {
    action,
    path: value.path,
    destinationPath: value.destinationPath as string | undefined,
    content: value.content as string | undefined,
    expectedPreviousContentHash:
      value.expectedPreviousContentHash as string | undefined,
  };
}

function hasValidOperationShape(
  operation: WorkspaceFileOperationRequest,
): boolean {
  const hasContent = operation.content !== undefined;
  const hasDestination = operation.destinationPath !== undefined;
  const hasExpectedHash = operation.expectedPreviousContentHash !== undefined;

  switch (operation.action) {
    case "CREATE":
      return hasContent && !hasDestination && !hasExpectedHash;
    case "MODIFY":
      return hasContent && !hasDestination;
    case "COPY":
    case "MOVE":
    case "RENAME":
      return hasDestination && !hasContent && !hasExpectedHash &&
        operation.path !== operation.destinationPath;
    case "READ":
    case "DELETE":
      return !hasContent && !hasDestination && !hasExpectedHash;
    default:
      return false;
  }
}

function isSafeRelativeWorkspacePath(value: string): boolean {
  if (!value.trim() || [...value].some((character) => character.charCodeAt(0) < 32)) return false;
  const firstCharacter = value.charCodeAt(0);
  if (firstCharacter === 47 || firstCharacter === 92 || /^[A-Za-z]:/.test(value)) return false;
  return !value.split(String.fromCharCode(92)).join("/").split("/").includes("..");
}

function isWorkspaceFileOperationResult(value: unknown): value is WorkspaceFileOperationResult {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const result = value as Record<string, unknown>;
  const actions = ["READ","CREATE","MODIFY","COPY","MOVE","RENAME","DELETE"];
  return actions.includes(String(result.action)) &&
    ["COMPLETED","BLOCKED","FAILED"].includes(String(result.status)) &&
    typeof result.path === "string" &&
    (result.destinationPath === undefined ||
      (typeof result.destinationPath === "string" && isSafeRelativeWorkspacePath(result.destinationPath))) &&
    (result.content === undefined || typeof result.content === "string") &&
    Array.isArray(result.changedFiles) &&
    result.changedFiles.every((path) => typeof path === "string" && isSafeRelativeWorkspacePath(path)) &&
    Array.isArray(result.errors) && result.errors.every((error) => typeof error === "string");
}

function hasExpectedChangedFiles(
  result: WorkspaceFileOperationResult,
  operation: WorkspaceFileOperationRequest,
): boolean {
  const expected = operation.action === "READ"
    ? []
    : operation.action === "COPY"
      ? [operation.destinationPath as string]
      : operation.action === "MOVE" || operation.action === "RENAME"
        ? [operation.path, operation.destinationPath as string]
        : [operation.path];
  return result.changedFiles.length === expected.length &&
    result.changedFiles.every((path, index) => path === expected[index]);
}

function extractOperation(
  input: unknown,
): WorkspaceFileOperationRequest | null {
  if (
    typeof input !== "object" ||
    input === null
  ) {
    return null;
  }

  const value =
    input as {
      operation?: unknown;
      action?: unknown;
      path?: unknown;
      destinationPath?: unknown;
      content?: unknown;
      expectedPreviousContentHash?: unknown;
      changes?: unknown;
      fileChanges?: unknown;
    };

  // The persisted input is a versioned authorization envelope, not an
  // extensible bag of metadata. Unknown wrapper keys can otherwise be
  // silently ignored by this adapter while remaining part of the approved
  // request digest. Reject them before selecting a direct or batch shape.
  const allowedEnvelopeFields = new Set([
    "operation",
    "action",
    "path",
    "destinationPath",
    "content",
    "expectedPreviousContentHash",
    "changes",
    "fileChanges",
  ]);
  if (Object.keys(value).some((key) => !allowedEnvelopeFields.has(key))) {
    return null;
  }

  const hasDirectIntent =
    value.operation !== undefined ||
    value.action !== undefined ||
    value.path !== undefined;
  const hasChanges = value.changes !== undefined;
  const hasFileChanges = value.fileChanges !== undefined;

  // Version 1 accepts exactly one operation envelope. Do not silently choose
  // the first item from a batch, or prefer one representation when two are
  // supplied: approval/digest code must bind the same operation the adapter
  // will execute.
  if (hasDirectIntent) {
    if (hasChanges || hasFileChanges) return null;
    return normalizeOperation(value as Record<string, unknown>);
  }

  if (hasChanges && hasFileChanges) return null;
  const candidates = hasChanges ? value.changes : value.fileChanges;
  if (!Array.isArray(candidates) || candidates.length !== 1) return null;

  const candidate = candidates[0];
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) {
    return null;
  }

  return normalizeOperation(candidate as Record<string, unknown>);
}

/**
 * A server-owned authorizer must independently validate a persisted approval
 * against the authenticated actor, tenant, request, operation, and target.
 * Never implement this by trusting ExecutionRequest.approved.
 */
export interface FileMutationAuthorizer {
  authorize(
    request: ExecutionRequest,
    operation: WorkspaceFileOperationRequest,
  ): Promise<boolean>;
}

/**
 * FILE READs require an independently scoped server-side authorization
 * decision. This must validate the authenticated session, tenant membership,
 * and server-resolved workspace/path scope; targetReference is not authority.
 */
export interface FileReadAuthorizer {
  authorizeRead(
    request: ExecutionRequest,
    operation: WorkspaceFileOperationRequest,
  ): Promise<boolean>;
}

export class FileExecutionAdapter
  implements ExecutionAdapter
{
  public readonly capability = "FILE" as const;
  /** Serialize operations per request-scoped adapter so approval leases cannot race. */
  private executionQueue: Promise<void> = Promise.resolve();

  constructor(
    /**
     * Must be an explicitly provisioned, tenant-bound workspace executor.
     * Never default to process.cwd(): that would make the application/repository
     * directory an implicit user workspace.
     */
    private readonly executor?: WorkspaceFileExecutor,
    private readonly mutationAuthorizer?: FileMutationAuthorizer,
    private readonly readAuthorizer?: FileReadAuthorizer,
  ) {}

  status(): AdapterStatus {
    return this.executor ? "AVAILABLE" : "NOT_YET_CONNECTED";
  }

  canExecute(
    request: ExecutionRequest,
  ): boolean {
    return (
      request.capability === "FILE" &&
      request.targetReference?.entityType === "FILE" &&
      [
        "READ",
        "CREATE",
        "MODIFY",
        "COPY",
        "MOVE",
        "RENAME",
        "DELETE",
      ].includes(request.action)
    );
  }

  execute(
    request: ExecutionRequest,
  ): Promise<ExecutionResult> {
    const run = this.executionQueue.then(
      () => this.executeExclusive(request),
      () => this.executeExclusive(request),
    );
    this.executionQueue = run.then(() => undefined, () => undefined);
    return run;
  }

  private async executeExclusive(
    request: ExecutionRequest,
  ): Promise<ExecutionResult> {
    const startedAt =
      new Date().toISOString();

    // FILE mutation authorization is decided exclusively by the injected
    // server-side persisted-grant authorizer below. The caller-controlled
    // requiresApproval/approved booleans are not proof and must not block a
    // valid one-time grant or authorize a mutation by themselves.

    if (!this.canExecute(request)) {
      return {
        ...baseResult(
          request,
          "BLOCKED",
          startedAt,
        ),
        error:
          "FILE adapter rejected the request.",
      };
    }

    const operation =
      extractOperation(request.input);

    if (!operation) {
      return {
        ...baseResult(
          request,
          "BLOCKED",
          startedAt,
        ),
        error:
          "No valid file operation was supplied.",
      };
    }

    // The persisted request's declared action is part of the authorization
    // envelope. Never authorize or execute an input operation that differs
    // from that durable request identity.
    if (operation.action !== request.action) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "FILE operation does not match the persisted execution request action.",
      };
    }

    // Reject incomplete or contradictory operation fields before looking up
    // or consuming a one-time grant. This prevents malformed requests from
    // burning valid approvals and keeps the digest contract unambiguous.
    if (!hasValidOperationShape(operation)) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "FILE operation fields do not match the selected operation contract.",
      };
    }

    // Do not let a remote provider weaken the relative-path contract that
    // the local executor enforces itself.
    if (!isSafeRelativeWorkspacePath(operation.path) ||
        (operation.destinationPath !== undefined &&
          !isSafeRelativeWorkspacePath(operation.destinationPath))) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "Workspace operation paths must remain inside the tenant workspace.",
      };
    }

    // Do not consume a one-time approval grant when there is no explicitly
    // provisioned workspace root to execute against. The adapter remains
    // disconnected until trusted runtime composition supplies one.
    if (!this.executor) {
      return {
        ...baseResult(request, "NOT_YET_CONNECTED", startedAt),
        error: "FILE execution requires an explicitly provisioned tenant workspace executor.",
      };
    }

    let authorized = false;
    try {
      authorized = operation.action === "READ"
        ? this.readAuthorizer !== undefined &&
          await this.readAuthorizer.authorizeRead(request, operation)
        : this.mutationAuthorizer !== undefined &&
          await this.mutationAuthorizer.authorize(request, operation);
    } catch {
      // Both read and mutation authorization failures must fail closed.
      authorized = false;
    }

    if (!authorized) {
      return {
        ...baseResult(
          request,
          operation.action === "READ" ? "BLOCKED" : "WAITING_APPROVAL",
          startedAt,
        ),
        error: operation.action === "READ"
          ? "File READ requires a server-verified scoped read authorizer."
          : "File mutation requires a server-verified approval authorizer.",
      };
    }

    let result: WorkspaceFileOperationResult;
    try {
      const candidate: unknown = await this.executor.executeOperation(operation);
      if (!isWorkspaceFileOperationResult(candidate) ||
          candidate.action !== operation.action ||
          candidate.path !== operation.path ||
          candidate.destinationPath !== operation.destinationPath ||
          !hasExpectedChangedFiles(candidate, operation) ||
          (operation.action === "READ" && typeof candidate.content !== "string") ||
          (operation.action !== "READ" && candidate.content !== undefined)) {
        return {
          ...baseResult(request, "FAILED", startedAt),
          error: "Tenant workspace executor returned an invalid or mismatched operation result.",
        };
      }
      result = candidate;
    } catch {
      return {
        ...baseResult(request, "FAILED", startedAt),
        error: "Tenant workspace executor failed.",
      };
    }

    if (result.status !== "COMPLETED") {
      return {
        ...baseResult(
          request,
          result.status === "BLOCKED"
            ? "BLOCKED"
            : "FAILED",
          startedAt,
        ),
        output: {
          mode:
            "SAFE_FILE_EXECUTION",
          operation:
            result.action,
          entityType:
            request.targetReference?.entityType,
          entityId:
            request.targetReference?.entityId,
          changedFiles:
            result.changedFiles,
          shellExecuted:
            false,
        },
        error: "Tenant workspace operation did not complete.",
      };
    }

    return {
      ...baseResult(
        request,
        "COMPLETED",
        startedAt,
      ),
      output: {
        mode:
          "SAFE_FILE_EXECUTION",
        operation:
          result.action,
        entityType:
          request.targetReference?.entityType,
        entityId:
          request.targetReference?.entityId,
        path:
          result.path,
        destinationPath:
          result.destinationPath,
        content:
          result.content,
        changedFiles:
          result.changedFiles,
        shellExecuted:
          false,
      },
    };
  }
}
