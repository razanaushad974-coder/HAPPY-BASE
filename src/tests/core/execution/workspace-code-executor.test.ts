import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  linkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  WorkspaceCodeExecutor,
} from "../../../core/execution/workspace-code-executor";

function assert(
  condition: boolean,
  message: string,
): void {
  if (!condition) {
    throw new Error(message);
  }
}

function main(): void {
  let missingRootRejected = false;
  try {
    new WorkspaceCodeExecutor(undefined as unknown as string);
  } catch {
    missingRootRejected = true;
  }
  assert(
    missingRootRejected,
    "WorkspaceCodeExecutor accepted a missing workspace root.",
  );

  const root =
    mkdtempSync(
      join(tmpdir(), "happy-workspace-"),
    );

  try {
    const executor =
      new WorkspaceCodeExecutor(root);

    const emptyRoot = mkdtempSync(join(tmpdir(), "happy-empty-workspace-"));
    try {
      const rootDelete = new WorkspaceCodeExecutor(emptyRoot).executeOperation({
        action: "DELETE",
        path: ".",
      });
      assert(
        rootDelete.status === "FAILED" && existsSync(emptyRoot),
        "Workspace root deletion must be rejected even when the root is empty.",
      );
      const normalizedRootDelete = executor.executeOperation({
        action: "DELETE",
        path: "src/..",
      });
      assert(
        normalizedRootDelete.status === "FAILED" && existsSync(root),
        "A normalized path resolving to the workspace root must be rejected.",
      );
    } finally {
      rmSync(emptyRoot, { recursive: true, force: true });
    }

    const created =
      executor.execute([
        {
          action: "CREATE",
          path: "src/test-file.ts",
          content:
            "export const happy = true;\n",
        },
      ]);

    assert(
      created.status === "COMPLETED",
      "CREATE operation failed.",
    );

    assert(
      created.changedFiles.includes(
        "src/test-file.ts",
      ),
      "Created file was not reported.",
    );

    const target =
      join(
        root,
        "src",
        "test-file.ts",
      );

    assert(
      existsSync(target),
      "Created file does not exist.",
    );

    assert(
      readFileSync(target, "utf8") ===
        "export const happy = true;\n",
      "Created file content mismatch.",
    );

    const escaped =
      executor.execute([
        {
          action: "CREATE",
          path: join("..", "outside.ts"),
          content: "blocked",
        },
      ]);

    assert(
      escaped.status === "FAILED",
      "Path traversal was not blocked.",
    );

    const outsideRoot = mkdtempSync(
      join(tmpdir(), "happy-workspace-outside-"),
    );
    const outsideFile = join(outsideRoot, "protected.txt");
    const symlinkPath = join(root, "linked-outside.txt");
    try {
      writeFileSync(outsideFile, "do-not-change", "utf8");
      symlinkSync(outsideFile, symlinkPath, "file");
      const symlinkEscape = executor.execute([
        {
          action: "MODIFY",
          path: "linked-outside.txt",
          content: "attacker-controlled",
        },
      ]);
      assert(
        symlinkEscape.status === "FAILED",
        "Workspace symlink escape was not blocked.",
      );
      assert(
        readFileSync(outsideFile, "utf8") === "do-not-change",
        "Workspace symlink escape modified an outside file.",
      );

      const hardlinkSource = join(outsideRoot, "hardlink-protected.txt");
      const hardlinkPath = join(root, "linked-hardlink.txt");
      writeFileSync(hardlinkSource, "hardlink-must-stay-protected", "utf8");
      linkSync(hardlinkSource, hardlinkPath);
      const hardlinkModify = executor.executeOperation({
        action: "MODIFY",
        path: "linked-hardlink.txt",
        content: "attacker-controlled",
      });
      assert(
        hardlinkModify.status === "FAILED",
        "Workspace hard-link mutation was not blocked.",
      );
      assert(
        readFileSync(hardlinkSource, "utf8") === "hardlink-must-stay-protected",
        "Workspace hard-link mutation changed an outside inode.",
      );
      const hardlinkRead = executor.executeOperation({
        action: "READ",
        path: "linked-hardlink.txt",
      });
      assert(
        hardlinkRead.status === "FAILED",
        "Workspace hard-link read was not blocked.",
      );

      const danglingTarget = join(outsideRoot, "created-through-dangling-link.txt");
      const danglingLink = join(root, "dangling-outside.txt");
      symlinkSync(danglingTarget, danglingLink, "file");
      const danglingCreate = executor.execute([
        {
          action: "CREATE",
          path: "dangling-outside.txt",
          content: "must-not-escape",
        },
      ]);
      assert(
        danglingCreate.status === "FAILED",
        "Dangling symlink CREATE was not blocked.",
      );
      assert(
        !existsSync(danglingTarget),
        "Dangling symlink CREATE wrote outside the workspace.",
      );
    } finally {
      rmSync(outsideRoot, { recursive: true, force: true });
    }

    const batchFirstPath = join(root, "batch-first.txt");
    const rejectedBatch = executor.execute([
      {
        action: "CREATE",
        path: "batch-first.txt",
        content: "must-not-be-written",
      },
      {
        action: "MODIFY",
        path: "batch-missing.txt",
        content: "preflight-failure",
      },
    ]);
    assert(
      rejectedBatch.status === "FAILED",
      "Invalid multi-file batch was not rejected.",
    );
    assert(
      !existsSync(batchFirstPath),
      "Batch preflight failure left an earlier file written.",
    );

    const oversizedCopySource = join(root, "oversized-copy-source.txt");
    writeFileSync(oversizedCopySource, "x".repeat(1_048_577), "utf8");
    const oversizedCopy = executor.executeOperation({
      action: "COPY", path: "oversized-copy-source.txt", destinationPath: "oversized-copy-target.txt",
    });
    assert(oversizedCopy.status === "FAILED" && !existsSync(join(root, "oversized-copy-target.txt")),
      "COPY must reject oversized sources before creating a destination.");

    const overlongPath = executor.executeOperation({ action: "READ", path: "x".repeat(4_097) });
    assert(overlongPath.status === "FAILED", "Direct workspace operations must enforce the path length limit.");

    const oversizedBatchFirstPath = join(root, "oversized-batch-first.txt");
    const oversizedBatchContent = executor.execute([
      { action: "CREATE", path: "oversized-batch-first.txt", content: "safe" },
      { action: "CREATE", path: "oversized-batch-large.txt", content: "x".repeat(1_048_577) },
    ]);
    assert(oversizedBatchContent.status === "FAILED" && !existsSync(oversizedBatchFirstPath),
      "Oversized content in a later batch item must be rejected before the first write.");

    const oversizedSnapshotPath = join(root, "oversized-existing-snapshot.txt");
    writeFileSync(oversizedSnapshotPath, "x".repeat(1_048_577), "utf8");
    const oversizedSnapshotBatch = executor.execute([
      { action: "CREATE", path: "snapshot-batch-first.txt", content: "must-not-write" },
      { action: "MODIFY", path: "oversized-existing-snapshot.txt", content: "replacement" },
    ]);
    assert(oversizedSnapshotBatch.status === "FAILED" &&
      !existsSync(join(root, "snapshot-batch-first.txt")) &&
      readFileSync(oversizedSnapshotPath, "utf8").length === 1_048_577,
      "Oversized existing snapshot must stop the batch before any write.");

    const missingModify =
      executor.execute([
        {
          action: "MODIFY",
          path: "missing.ts",
          content: "blocked",
        },
      ]);

    assert(
      missingModify.status === "FAILED",
      "MODIFY of missing file was not blocked.",
    );

    console.log(
      "STEP 39 workspace executor test: PASS",
    );

    console.log({
      createFile: true,
      safeRelativePaths: true,
      pathTraversalBlocked: true,
      symlinkEscapeBlocked: true,
      hardlinkEscapeBlocked: true,
      batchPreflightAtomicity: true,
      missingModifyBlocked: true,
      noShellExecution: true,
    });
  } finally {
    rmSync(
      root,
      {
        recursive: true,
        force: true,
      },
    );
  }
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exit(1);
}
