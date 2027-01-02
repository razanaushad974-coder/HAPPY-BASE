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

const MAX_FILE_OPERATION_BYTES = 1_048_576;
const MAX_FILE_PATH_LENGTH = 4_096;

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
  const action =
    typeof value.operation === "string"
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

  if (typeof value.path !== "string") {
    return null;
  }

  const hasDestination = value.destinationPath !== undefined;
  const hasContent = value.content !== undefined;
  const hasExpectedHash = value.expectedPreviousContentHash !== undefined;
  if (
    ((action === "CREATE" || action === "MODIFY") &&
      typeof value.content !== "string") ||
    ((action === "COPY" || action === "MOVE" || action === "RENAME") &&
      typeof value.destinationPath !== "string") ||
    ((action === "READ" || action === "DELETE") &&
      (hasContent || hasDestination || hasExpectedHash)) ||
    ((action === "CREATE" || action === "MODIFY") && hasDestination) ||
    ((action === "COPY" || action === "MOVE" || action === "RENAME") &&
      (hasContent || hasExpectedHash)) ||
    (hasExpectedHash &&
      (typeof value.expectedPreviousContentHash !== "string" ||
        value.expectedPreviousContentHash.trim().length === 0))
  ) {
    return null;
  }

  return {
    action,
    path: value.path,
    destinationPath:
      typeof value.destinationPath === "string"
        ? value.destinationPath
        : undefined,
    content:
      typeof value.content === "string"
        ? value.content
        : undefined,
    expectedPreviousContentHash:
      typeof value.expectedPreviousContentHash === "string"
        ? value.expectedPreviousContentHash
        : undefined,
  };
}

function hasValidOperationShape(operation: WorkspaceFileOperationRequest): boolean {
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

  // Remote workspace executors must enforce the same containment boundary as
  // the local executor. Reject dot segments and paths that normalize to the
  // workspace root (for example ".", "src/..", or "src\\..").
  const segments = value.split(String.fromCharCode(92)).join("/").split("/");
  if (segments.some((segment) => segment === "." || segment === "..")) return false;
  return segments.some((segment) => segment.length > 0) &&
    segments[segments.length - 1].length > 0;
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

function changedFilesMatchOperation(
  operation: WorkspaceFileOperationRequest,
  changedFiles: string[],
  requireComplete: boolean,
): boolean {
  const allowed = operation.action === "COPY"
    ? [operation.destinationPath]
    : operation.action === "MOVE" || operation.action === "RENAME"
      ? [operation.path, operation.destinationPath]
      : operation.action === "READ"
        ? []
        : [operation.path];
  const expectedPaths = allowed.filter((path): path is string => typeof path === "string");
  // Every reported path must belong to this operation and be unique. A
  // COMPLETED response must account for every affected path; failed/blocked
  // operations may report a truthful subset for audit and recovery.
  return new Set(changedFiles).size === changedFiles.length &&
    changedFiles.every((path) => expectedPaths.includes(path)) &&
    (!requireComplete ||
      (changedFiles.length === expectedPaths.length &&
        expectedPaths.every((path) => changedFiles.includes(path))));
}

export function extractWorkspaceFileOperation(
  input: unknown,
): WorkspaceFileOperationRequest | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return null;
  }

  const value = input as Record<string, unknown>;
  const allowed = new Set([
    "operation", "action", "path", "destinationPath", "content",
    "expectedPreviousContentHash", "changes", "fileChanges",
  ]);
  if (Object.keys(value).some((key) => !allowed.has(key))) return null;

  if (value.operation !== undefined && value.action !== undefined &&
      value.operation !== value.action) return null;

  const hasChanges = value.changes !== undefined;
  const hasFileChanges = value.fileChanges !== undefined;
  if (hasChanges && hasFileChanges) return null;

  const hasDirectFields = ["operation", "action", "path", "destinationPath",
    "content", "expectedPreviousContentHash"].some((key) => value[key] !== undefined);

  if (hasDirectFields) {
    if (hasChanges || hasFileChanges) return null;
    return normalizeOperation(value);
  }

  const candidates = hasChanges ? value.changes : hasFileChanges ? value.fileChanges : undefined;
  if (!Array.isArray(candidates) || candidates.length !== 1) return null;
  const candidate = candidates[0];
  if (typeof candidate !== "object" || candidate === null || Array.isArray(candidate)) return null;
  const normalized = normalizeOperation(candidate as Record<string, unknown>);
  if (!normalized) return null;
  const candidateKeys = Object.keys(candidate);
  const candidateAllowed = new Set([
    "operation", "action", "path", "destinationPath", "content",
    "expectedPreviousContentHash",
  ]);
  if (candidateKeys.some((key) => !candidateAllowed.has(key))) return null;
  const record = candidate as Record<string, unknown>;
  if (record.operation !== undefined && record.action !== undefined &&
      record.operation !== record.action) return null;
  return normalized;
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
  /** Serialize authorization + execution on this request-scoped adapter. */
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

  execute(request: ExecutionRequest): Promise<ExecutionResult> {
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
      extractWorkspaceFileOperation(request.input);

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

    // Enforce complete action-specific fields before consuming approval.
    if (!hasValidOperationShape(operation)) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "FILE operation fields do not match the selected operation contract.",
      };
    }

    // The persisted execution request action is the authority. An input
    // envelope cannot substitute a different operation (for example, CREATE
    // inside a DELETE request) and reach either authorization or execution.
    if (operation.action !== request.action) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "FILE input operation does not match the persisted request action.",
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

    // Bound both caller-supplied file payloads and remote-provider read results.
    // This prevents a valid tenant path or trusted worker from turning FILE
    // operations into unbounded memory/response amplification.
    if (operation.path.length > MAX_FILE_PATH_LENGTH ||
        (operation.destinationPath !== undefined && operation.destinationPath.length > MAX_FILE_PATH_LENGTH) ||
        (operation.content !== undefined && Buffer.byteLength(operation.content, "utf8") > MAX_FILE_OPERATION_BYTES)) {
      return {
        ...baseResult(request, "BLOCKED", startedAt),
        error: "FILE operation exceeds the configured path or content size limit.",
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
          !changedFilesMatchOperation(
            operation,
            candidate.changedFiles,
            candidate.status === "COMPLETED",
          ) ||
          (operation.action === "READ" && (typeof candidate.content !== "string" || Buffer.byteLength(candidate.content, "utf8") > MAX_FILE_OPERATION_BYTES || candidate.changedFiles.length > 0)) ||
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
