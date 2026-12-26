import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import {
  dirname,
  isAbsolute,
  relative,
  resolve,
  sep,
} from "node:path";

export type WorkspaceFileOperation =
  | "READ"
  | "CREATE"
  | "MODIFY"
  | "COPY"
  | "MOVE"
  | "RENAME"
  | "DELETE";

export interface WorkspaceFileChange {
  action: "CREATE" | "MODIFY";
  path: string;
  content: string;
  expectedPreviousContentHash?: string;
}

export interface WorkspaceFileOperationRequest {
  action: WorkspaceFileOperation;
  path: string;
  destinationPath?: string;
  content?: string;
  expectedPreviousContentHash?: string;
}

export interface WorkspaceFileOperationResult {
  action: WorkspaceFileOperation;
  status: "COMPLETED" | "BLOCKED" | "FAILED";
  path: string;
  destinationPath?: string;
  content?: string;
  changedFiles: string[];
  errors: string[];
}

export interface WorkspaceExecutionResult {
  status: "COMPLETED" | "BLOCKED" | "FAILED";
  changedFiles: string[];
  errors: string[];
}

/**
 * Execution boundary for tenant-isolated workspace providers. Local filesystem
 * execution is one implementation; a trusted remote persistent worker may
 * implement the same operation contract without exposing a host path.
 */
export interface WorkspaceFileExecutor {
  executeOperation(
    request: WorkspaceFileOperationRequest,
  ): WorkspaceFileOperationResult | Promise<WorkspaceFileOperationResult>;
}

function simpleHash(value: string): string {
  let hash = 2166136261;

  for (let i = 0; i < value.length; i++) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }

  return (hash >>> 0).toString(16);
}

const MAX_WORKSPACE_FILE_BYTES = 1_048_576;
const MAX_WORKSPACE_PATH_LENGTH = 4_096;

export class WorkspaceCodeExecutor implements WorkspaceFileExecutor {
  /**
   * The caller must supply an explicitly provisioned workspace root.
   * Never fall back to process.cwd(), which is the application/repository
   * directory rather than a tenant-owned workspace.
   */
  constructor(
    private readonly workspaceRoot: string,
  ) {
    if (typeof workspaceRoot !== "string" || !workspaceRoot.trim()) {
      throw new Error("An explicit tenant workspace root is required.");
    }
  }

  private resolveSafePath(relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.length > MAX_WORKSPACE_PATH_LENGTH) {
      throw new Error("Workspace path exceeds the configured path length limit.");
    }
    if (!relativePath || isAbsolute(relativePath)) {
      throw new Error(
        `Only relative workspace paths are allowed: ${relativePath}`,
      );
    }

    const realRoot = realpathSync(resolve(this.workspaceRoot));
    const candidate = resolve(realRoot, relativePath);
    const relativeCandidate = relative(realRoot, candidate);

    if (
      relativeCandidate === "" ||
      relativeCandidate === "." ||
      relativeCandidate === ".." ||
      relativeCandidate.startsWith(`..${sep}`) ||
      isAbsolute(relativeCandidate)
    ) {
      throw new Error(
        `Workspace path escapes configured root: ${relativePath}`,
      );
    }

    // Reject every existing symlink component, including a dangling final
    // symlink. existsSync() follows symlinks and returns false for dangling
    // links, which could otherwise redirect a CREATE outside the workspace.
    let current = realRoot;
    for (const segment of relativeCandidate.split(sep).filter(Boolean)) {
      current = resolve(current, segment);
      try {
        const entry = lstatSync(current);
        if (entry.isSymbolicLink()) {
          throw new Error(
            `Workspace symlinks are not allowed: ${relativePath}`,
          );
        }
        // A regular file with multiple hard links can alias an inode outside
        // this workspace even though its pathname contains no symlink.
        // Reject it before READ or mutation so tenant paths cannot be used
        // to access or overwrite an externally linked inode.
        if (entry.isFile() && entry.nlink > 1) {
          throw new Error(
            `Workspace hard links are not allowed: ${relativePath}`,
          );
        }
      } catch (error) {
        if (
          error instanceof Error &&
          "code" in error &&
          error.code === "ENOENT"
        ) {
          break;
        }
        throw error;
      }
    }

    return candidate;
  }

  execute(
    changes: WorkspaceFileChange[],
  ): WorkspaceExecutionResult {
    const changedFiles: string[] = [];
    const errors: string[] = [];

    if (!Array.isArray(changes) || changes.length === 0 || changes.length > 100) {
      return {
        status: "BLOCKED",
        changedFiles,
        errors: ["No approved workspace file changes were supplied."],
      };
    }

    const snapshots = new Map<
      string,
      { existed: boolean; content?: string }
    >();
    const seenPaths = new Set<string>();

    // Validate the entire batch before the first write. This prevents a
    // predictable later failure from leaving earlier files partially applied.
    try {
      for (const change of changes) {
        if (change.action !== "CREATE" && change.action !== "MODIFY") {
          throw new Error(`Unsupported batch action: ${change.action}`);
        }
        if (typeof change.content !== "string") {
          throw new Error(`${change.action} requires file content: ${change.path}`);
        }
        if (Buffer.byteLength(change.content, "utf8") > MAX_WORKSPACE_FILE_BYTES) {
          throw new Error(`Workspace change exceeds the configured file size limit: ${change.path}`);
        }

        const target = this.resolveSafePath(change.path);
        if (seenPaths.has(target)) {
          throw new Error(`Duplicate path in workspace change batch: ${change.path}`);
        }
        seenPaths.add(target);

        const existed = existsSync(target);
        if (change.action === "CREATE" && existed) {
          throw new Error(`Cannot CREATE existing file: ${change.path}`);
        }
        if (change.action === "MODIFY" && !existed) {
          throw new Error(`Cannot MODIFY missing file: ${change.path}`);
        }

        let previousContent: string | undefined;
        if (existed) {
          if (lstatSync(target).size > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error(`Workspace snapshot exceeds the configured file size limit: ${change.path}`);
          }
          previousContent = readFileSync(target, "utf8");
          if (
            change.expectedPreviousContentHash &&
            simpleHash(previousContent) !== change.expectedPreviousContentHash
          ) {
            throw new Error(`Previous-content hash mismatch: ${change.path}`);
          }
        }
        snapshots.set(target, { existed, content: previousContent });
      }
    } catch (error) {
      return {
        status: "FAILED",
        changedFiles,
        errors: [
          error instanceof Error ? error.message : String(error),
        ],
      };
    }

    for (const change of changes) {
      const result = this.executeOperation({
        action: change.action,
        path: change.path,
        content: change.content,
        expectedPreviousContentHash: change.expectedPreviousContentHash,
      });

      if (result.status !== "COMPLETED") {
        errors.push(...result.errors);

        // Best-effort rollback in reverse order; report any rollback failure.
        for (const appliedPath of [...changedFiles].reverse()) {
          try {
            const target = this.resolveSafePath(appliedPath);
            const snapshot = snapshots.get(target);
            if (snapshot?.existed) {
              writeFileSync(target, snapshot.content ?? "", "utf8");
            } else {
              rmSync(target, { force: true });
            }
          } catch (rollbackError) {
            errors.push(
              `Rollback failed for ${appliedPath}: ${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}`,
            );
          }
        }

        return {
          status: "FAILED",
          changedFiles: [],
          errors,
        };
      }

      changedFiles.push(...result.changedFiles);
    }

    return {
      status: "COMPLETED",
      changedFiles,
      errors,
    };
  }

  executeOperation(
    request: WorkspaceFileOperationRequest,
  ): WorkspaceFileOperationResult {
    const changedFiles: string[] = [];
    const errors: string[] = [];

    try {
      const source =
        this.resolveSafePath(request.path);

      switch (request.action) {
        case "READ": {
          if (!existsSync(source)) {
            throw new Error(
              `Cannot READ missing file: ${request.path}`,
            );
          }

          if (lstatSync(source).size > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("Workspace file exceeds the configured read size limit.");
          }

          const content =
            readFileSync(source, "utf8");
          if (Buffer.byteLength(content, "utf8") > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("Workspace file exceeds the configured read size limit.");
          }

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            content,
            changedFiles,
            errors,
          };
        }

        case "CREATE": {
          if (existsSync(source)) {
            throw new Error(
              `Cannot CREATE existing file: ${request.path}`,
            );
          }

          if (typeof request.content !== "string") {
            throw new Error(
              "CREATE requires file content.",
            );
          }
          if (Buffer.byteLength(request.content, "utf8") > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("CREATE content exceeds the configured file size limit.");
          }

          mkdirSync(
            dirname(source),
            { recursive: true },
          );

          writeFileSync(
            source,
            request.content,
            "utf8",
          );

          changedFiles.push(request.path);

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            changedFiles,
            errors,
          };
        }

        case "MODIFY": {
          if (!existsSync(source)) {
            throw new Error(
              `Cannot MODIFY missing file: ${request.path}`,
            );
          }

          if (typeof request.content !== "string") {
            throw new Error(
              "MODIFY requires file content.",
            );
          }
          if (Buffer.byteLength(request.content, "utf8") > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("MODIFY content exceeds the configured file size limit.");
          }

          if (request.expectedPreviousContentHash) {
            if (lstatSync(source).size > MAX_WORKSPACE_FILE_BYTES) {
              throw new Error("Workspace file exceeds the configured hash-check size limit.");
            }
            const current =
              readFileSync(source, "utf8");

            const currentHash =
              simpleHash(current);

            if (
              currentHash !==
              request.expectedPreviousContentHash
            ) {
              throw new Error(
                `Previous-content hash mismatch: ${request.path}`,
              );
            }
          }

          writeFileSync(
            source,
            request.content,
            "utf8",
          );

          changedFiles.push(request.path);

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            changedFiles,
            errors,
          };
        }

        case "COPY": {
          if (!existsSync(source)) {
            throw new Error(
              `Cannot COPY missing source: ${request.path}`,
            );
          }
          if (lstatSync(source).size > MAX_WORKSPACE_FILE_BYTES) {
            throw new Error("COPY source exceeds the configured file size limit.");
          }

          if (!request.destinationPath) {
            throw new Error(
              "COPY requires destinationPath.",
            );
          }

          const destination =
            this.resolveSafePath(
              request.destinationPath,
            );

          if (existsSync(destination)) {
            throw new Error(
              `COPY destination already exists: ${request.destinationPath}`,
            );
          }

          mkdirSync(
            dirname(destination),
            { recursive: true },
          );

          copyFileSync(
            source,
            destination,
          );

          changedFiles.push(
            request.destinationPath,
          );

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            destinationPath:
              request.destinationPath,
            changedFiles,
            errors,
          };
        }

        case "MOVE":
        case "RENAME": {
          if (!existsSync(source)) {
            throw new Error(
              `Cannot ${request.action} missing source: ${request.path}`,
            );
          }

          if (!request.destinationPath) {
            throw new Error(
              `${request.action} requires destinationPath.`,
            );
          }

          const destination =
            this.resolveSafePath(
              request.destinationPath,
            );

          if (existsSync(destination)) {
            throw new Error(
              `${request.action} destination already exists: ${request.destinationPath}`,
            );
          }

          mkdirSync(
            dirname(destination),
            { recursive: true },
          );

          renameSync(
            source,
            destination,
          );

          changedFiles.push(request.path);
          changedFiles.push(
            request.destinationPath,
          );

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            destinationPath:
              request.destinationPath,
            changedFiles,
            errors,
          };
        }

        case "DELETE": {
          if (!existsSync(source)) {
            throw new Error(
              `Cannot DELETE missing file: ${request.path}`,
            );
          }

          rmSync(source, {
            force: false,
          });

          changedFiles.push(request.path);

          return {
            action: request.action,
            status: "COMPLETED",
            path: request.path,
            changedFiles,
            errors,
          };
        }

        default:
          throw new Error(
            `Unsupported workspace file operation: ${String(request.action)}`,
          );
      }
    } catch (error) {
      errors.push(
        error instanceof Error
          ? error.message
          : String(error),
      );

      return {
        action: request.action,
        status: "FAILED",
        path: request.path,
        destinationPath:
          request.destinationPath,
        changedFiles,
        errors,
      };
    }
  }
}
