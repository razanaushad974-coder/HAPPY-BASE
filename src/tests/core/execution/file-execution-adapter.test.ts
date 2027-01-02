import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";

import { join } from "node:path";
import { tmpdir } from "node:os";

import {
  FileExecutionAdapter,
} from "../../../core/execution/file-execution-adapter";

import {
  WorkspaceCodeExecutor,
  type WorkspaceFileExecutor,
} from "../../../core/execution/workspace-code-executor";

function assert(
  condition: boolean,
  message: string,
): void {
  if (!condition) {
    throw new Error(message);
  }
}

async function main(): Promise<void> {
  const root =
    mkdtempSync(
      join(tmpdir(), "happy-file-adapter-"),
    );

  try {
    const executor =
      new WorkspaceCodeExecutor(root);

    const remoteExecutor: WorkspaceFileExecutor = {
      async executeOperation(operation) {
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          content: "remote-worker-content",
          changedFiles: [],
          errors: [],
        };
      },
    };
    const remoteAdapter = new FileExecutionAdapter(remoteExecutor, undefined, {
      async authorizeRead(_request, operation) {
        return operation.action === "READ" && operation.path === "remote/README.md";
      },
    });
    const remoteResult = await remoteAdapter.execute({
      id: "file-remote-worker-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "READ",
      input: { operation: "READ", path: "remote/README.md" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      remoteResult.status === "COMPLETED" &&
        (remoteResult.output as { content?: string }).content === "remote-worker-content",
      "FILE adapter must await and consume a trusted remote workspace executor result.",
    );

    const mutationContentLeakAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          content: "unexpected-private-file-content",
          changedFiles: [operation.path],
          errors: [],
        };
      },
    }, {
      async authorize() { return true; },
    });
    const mutationContentLeak = await mutationContentLeakAdapter.execute({
      id: "file-mutation-content-leak-test",
      taskId: "task-mutation-content-leak",
      missionId: "mission-mutation-content-leak",
      capability: "FILE",
      action: "CREATE",
      input: { operation: "CREATE", path: "remote/new.txt", content: "approved content" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      mutationContentLeak.status === "FAILED" &&
        mutationContentLeak.error === "Tenant workspace executor returned an invalid or mismatched operation result.",
      "A mutation executor must not return file contents as a side channel.",
    );

    const throwingRemoteAdapter = new FileExecutionAdapter({
      async executeOperation() {
        throw new Error("provider secret details must not escape");
      },
    }, undefined, {
      async authorizeRead() { return true; },
    });
    const throwingRemoteResult = await throwingRemoteAdapter.execute({
      id: "file-remote-worker-error-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "READ",
      input: { operation: "READ", path: "remote/README.md" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      throwingRemoteResult.status === "FAILED" &&
        throwingRemoteResult.error === "Tenant workspace executor failed.",
      "Remote worker exceptions must be contained and sanitized.",
    );

    const malformedRemoteAdapter = new FileExecutionAdapter({
      async executeOperation() {
        return {
          action: "READ",
          status: "COMPLETED",
          path: "remote/other-file.md",
          content: "unrelated content",
          changedFiles: [],
          errors: [],
        } as unknown as Awaited<ReturnType<WorkspaceFileExecutor["executeOperation"]>>;
      },
    }, undefined, {
      async authorizeRead() { return true; },
    });
    const malformedRemoteResult = await malformedRemoteAdapter.execute({
      id: "file-remote-worker-mismatch-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "READ",
      input: { operation: "READ", path: "remote/README.md" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      malformedRemoteResult.status === "FAILED" &&
        malformedRemoteResult.error === "Tenant workspace executor returned an invalid or mismatched operation result.",
      "Remote worker responses for a different operation/path must be rejected.",
    );

    const misreportedChangedFilesAdapter = new FileExecutionAdapter({
      async executeOperation() {
        return {
          action: "READ",
          status: "COMPLETED",
          path: "remote/README.md",
          content: "verified content",
          changedFiles: ["remote/unrelated.txt"],
          errors: [],
        };
      },
    }, undefined, {
      async authorizeRead() { return true; },
    });
    const misreportedChangedFiles = await misreportedChangedFilesAdapter.execute({
      id: "file-remote-changed-files-mismatch-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "READ",
      input: { operation: "READ", path: "remote/README.md" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      misreportedChangedFiles.status === "FAILED",
      "Remote executor returned changed-file evidence unrelated to the requested operation.",
    );

    const mutationChangedFilesAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          changedFiles: ["remote/unrelated.txt"],
          errors: [],
        };
      },
    }, {
      async authorize() { return true; },
    });
    const mutationChangedFiles = await mutationChangedFilesAdapter.execute({
      id: "file-remote-mutation-changed-files-mismatch-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "CREATE",
      input: { operation: "CREATE", path: "remote/created.txt", content: "expected" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      mutationChangedFiles.status === "FAILED",
      "Remote mutation executor was allowed to report changes to an unrelated workspace path.",
    );

    // Failed operations may have made a partial change. Preserve the
    // provider's truthful, operation-scoped partial result for recovery/audit.
    const partialMoveAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        return {
          action: operation.action,
          status: "FAILED",
          path: operation.path,
          destinationPath: operation.destinationPath,
          changedFiles: [operation.path],
          errors: ["destination write failed after source removal"],
        };
      },
    }, { async authorize() { return true; } });
    const partialMove = await partialMoveAdapter.execute({
      id: "file-partial-move-failure-test",
      taskId: "task-partial-move",
      missionId: "mission-partial-move",
      capability: "FILE",
      action: "MOVE",
      input: {
        operation: "MOVE",
        path: "remote/source.txt",
        destinationPath: "remote/destination.txt",
      },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: true,
      approved: true,
      risk: "HIGH",
      createdAt: new Date().toISOString(),
    });
    assert(
      partialMove.status === "FAILED" &&
        (partialMove.output as { changedFiles?: string[] }).changedFiles?.[0] === "remote/source.txt",
      "A failed MOVE must preserve its valid partial changedFiles for recovery and audit.",
    );

    // Reject no-op and partial success acknowledgements from remote workers.
    for (const candidate of [
      {
        id: "file-empty-create-ack-test",
        action: "CREATE" as const,
        input: { operation: "CREATE", path: "remote/created.txt", content: "expected" },
        changedFiles: [],
      },
      {
        id: "file-partial-move-ack-test",
        action: "MOVE" as const,
        input: { operation: "MOVE", path: "remote/source.txt", destinationPath: "remote/destination.txt" },
        changedFiles: ["remote/source.txt"],
      },
    ]) {
      const incompleteAcknowledgement = new FileExecutionAdapter({
        async executeOperation(operation) {
          return {
            action: operation.action,
            status: "COMPLETED",
            path: operation.path,
            destinationPath: operation.destinationPath,
            changedFiles: candidate.changedFiles,
            errors: [],
          };
        },
      }, { async authorize() { return true; } });
      const rejected = await incompleteAcknowledgement.execute({
        id: candidate.id,
        taskId: "task-remote",
        missionId: "mission-remote",
        capability: "FILE",
        action: candidate.action,
        input: candidate.input,
        targetReference: {
          token: "remote-file",
          entityType: "FILE",
          entityId: "remote-file-1",
          confidence: "HIGH",
          source: "ACTIVE_CONTEXT",
        },
        requiresApproval: false,
        approved: false,
        risk: "LOW",
        createdAt: new Date().toISOString(),
      });
      assert(rejected.status === "FAILED",
        `Remote executor falsely acknowledged an incomplete ${candidate.action} operation.`);
    }

    let unsafeRemoteCalls = 0;
    const unsafePathAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        unsafeRemoteCalls += 1;
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          content: "must not be read",
          changedFiles: [],
          errors: [],
        };
      },
    }, undefined, {
      async authorizeRead() { return true; },
    });
    const unsafePathResult = await unsafePathAdapter.execute({
      id: "file-remote-traversal-test",
      taskId: "task-remote",
      missionId: "mission-remote",
      capability: "FILE",
      action: "READ",
      input: { operation: "READ", path: "../outside/secret.txt" },
      targetReference: {
        token: "remote-file",
        entityType: "FILE",
        entityId: "remote-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });
    assert(
      unsafePathResult.status === "BLOCKED" && unsafeRemoteCalls === 0,
      "Traversal paths must be rejected before invoking a remote workspace worker.",
    );

    for (const rootAlias of [".", "src/..", "src\\..", "./"]) {
      const rootAliasResult = await unsafePathAdapter.execute({
        id: `file-remote-root-alias-${rootAlias.replace(/[^A-Za-z0-9]/g, "-")}-test`,
        taskId: "task-remote",
        missionId: "mission-remote",
        capability: "FILE",
        action: "READ",
        input: { operation: "READ", path: rootAlias },
        targetReference: {
          token: "remote-file",
          entityType: "FILE",
          entityId: "remote-file-1",
          confidence: "HIGH",
          source: "ACTIVE_CONTEXT",
        },
        requiresApproval: false,
        approved: false,
        risk: "LOW",
        createdAt: new Date().toISOString(),
      });
      assert(
        rootAliasResult.status === "BLOCKED" && unsafeRemoteCalls === 0,
        `Workspace-root alias reached the remote executor: ${rootAlias}`,
      );
    }

    let mismatchedActionExecutorCalls = 0;
    const mismatchedActionAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        mismatchedActionExecutorCalls += 1;
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          changedFiles: [],
          errors: [],
        };
      },
    }, {
      async authorize() { return true; },
    });
    const mismatchedActionResult = await mismatchedActionAdapter.execute({
      id: "file-request-action-mismatch-test",
      taskId: "task-action-mismatch",
      missionId: "mission-action-mismatch",
      capability: "FILE",
      action: "DELETE",
      input: { operation: "CREATE", path: "one.txt", content: "must not execute" },
      targetReference: {
        token: "mismatch-file",
        entityType: "FILE",
        entityId: "mismatch-file-1",
        confidence: "HIGH",
        source: "ACTIVE_CONTEXT",
      },
      requiresApproval: false,
      approved: true,
      risk: "HIGH",
      createdAt: new Date().toISOString(),
    });
    assert(
      mismatchedActionResult.status === "BLOCKED" && mismatchedActionExecutorCalls === 0,
      "A FILE input operation that differs from the persisted request action reached authorization/execution.",
    );

    let ambiguousExecutorCalls = 0;
    const ambiguousAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        ambiguousExecutorCalls += 1;
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          changedFiles: [],
          errors: [],
        };
      },
    }, {
      async authorize() { return true; },
    });

    const ambiguousInputs: Array<{ id: string; input: unknown; action?: string }> = [
      {
        id: "file-multiple-changes-test",
        input: {
          changes: [
            { action: "CREATE", path: "one.txt", content: "one" },
            { action: "DELETE", path: "two.txt" },
          ],
        },
      },
      {
        id: "file-dual-array-envelope-test",
        input: {
          changes: [{ action: "CREATE", path: "one.txt", content: "one" }],
          fileChanges: [{ action: "DELETE", path: "two.txt" }],
        },
      },
      {
        id: "file-unknown-wrapper-metadata-test",
        input: {
          changes: [{ action: "CREATE", path: "one.txt", content: "one" }],
          workspaceId: "caller-selected-workspace",
        },
      },
      {
        id: "file-direct-plus-array-envelope-test",
        input: {
          operation: "CREATE",
          path: "one.txt",
          content: "one",
          changes: [{ action: "DELETE", path: "two.txt" }],
        },
      },
      {
        id: "file-conflicting-operation-aliases-test",
        input: {
          operation: "CREATE",
          action: "DELETE",
          path: "one.txt",
          content: "must not execute",
        },
      },
      {
        id: "file-malformed-single-array-entry-test",
        input: {
          changes: [
            { action: "CREATE", path: "one.txt" },
            { malformed: true },
          ],
        },
      },
      {
        id: "file-create-missing-content-test",
        input: { operation: "CREATE", path: "one.txt" },
      },
      {
        id: "file-read-malformed-content-type-test",
        input: { operation: "READ", path: "one.txt", content: 42 },
      },
      {
        id: "file-read-malformed-destination-type-test",
        input: { operation: "READ", path: "one.txt", destinationPath: 42 },
      },
      {
        id: "file-unknown-operation-field-test",
        input: { operation: "READ", path: "one.txt", overwrite: true },
      },
      {
        id: "file-empty-expected-hash-test",
        action: "MODIFY",
        input: {
          operation: "MODIFY",
          path: "one.txt",
          content: "replacement",
          expectedPreviousContentHash: "",
        },
      },
    ];

    for (const candidate of ambiguousInputs) {
      const blocked = await ambiguousAdapter.execute({
        id: candidate.id,
        taskId: "task-ambiguous",
        missionId: "mission-ambiguous",
        capability: "FILE",
        action: candidate.action ?? "CREATE",
        input: candidate.input,
        targetReference: {
          token: "ambiguous-file",
          entityType: "FILE",
          entityId: "ambiguous-file-1",
          confidence: "HIGH",
          source: "ACTIVE_CONTEXT",
        },
        requiresApproval: false,
        approved: true,
        risk: "HIGH",
        createdAt: new Date().toISOString(),
      });
      assert(
        blocked.status === "BLOCKED",
        `Ambiguous FILE envelope was not rejected: ${candidate.id}`,
      );
    }
    assert(
      ambiguousExecutorCalls === 0,
      "Ambiguous FILE envelopes reached the executor despite approval being injected.",
    );

    const adapter =
      new FileExecutionAdapter(executor);

    const target = {
      token: "test-file",
      entityType: "FILE" as const,
      entityId: "file-test-001",
      confidence: "HIGH" as const,
      source: "ACTIVE_CONTEXT" as const,
    };

    const implicitWorkspaceRelativePath =
      `.happy-implicit-workspace-must-not-write-${Date.now()}.tmp`;
    const implicitWorkspacePath = join(
      process.cwd(),
      implicitWorkspaceRelativePath,
    );
    assert(
      !existsSync(implicitWorkspacePath),
      "The implicit-workspace regression target unexpectedly exists.",
    );
    const unconfiguredAdapter = new FileExecutionAdapter(
      undefined,
      {
        async authorize() {
          return true;
        },
      },
    );
    assert(
      unconfiguredAdapter.status() === "NOT_YET_CONNECTED",
      "FILE adapter without an explicit workspace executor must remain disconnected.",
    );
    const unconfiguredResult = await unconfiguredAdapter.execute({
      id: "file-no-workspace-test",
      taskId: "task-file",
      missionId: "mission-file",
      capability: "FILE",
      action: "CREATE",
      input: {
        operation: "CREATE",
        path: implicitWorkspaceRelativePath,
        content: "must never be written",
      },
      targetReference: target,
      requiresApproval: false,
      approved: true,
      risk: "HIGH",
      createdAt: new Date().toISOString(),
    });
    assert(
      unconfiguredResult.status === "NOT_YET_CONNECTED" &&
        !existsSync(implicitWorkspacePath),
      "FILE adapter used an implicit process.cwd() workspace without explicit provisioning.",
    );

    assert(
      adapter.status() === "AVAILABLE",
      "FILE adapter should be AVAILABLE.",
    );

    assert(
      adapter.canExecute({
        id: "file-can-execute",
        taskId: "task-file",
        missionId: "mission-file",
        capability: "FILE",
        action: "CREATE",
        input: {},
        targetReference: target,
        requiresApproval: false,
        approved: true,
        risk: "LOW",
        createdAt: new Date().toISOString(),
      }),
      "FILE CREATE routing failed.",
    );

    const result =
      await adapter.execute({
        id: "file-live-test",
        taskId: "task-file",
        missionId: "mission-file",
        capability: "FILE",
        action: "CREATE",
        input: {
          changes: [
            {
              action: "CREATE",
              path: "src/file-adapter-test.ts",
              content:
                "export const fileAdapter = true;\n",
            },
          ],
        },
        targetReference: target,
        requiresApproval: false,
        approved: true,
        risk: "LOW",
        createdAt: new Date().toISOString(),
      });

    assert(
      result.status === "WAITING_APPROVAL",
      "Caller-controlled approved=true bypassed the default-deny file mutation gate.",
    );

    const file =
      join(
        root,
        "src",
        "file-adapter-test.ts",
      );

    assert(
      !existsSync(file),
      "Unverified FILE mutation changed the workspace.",
    );

    const authorizedAdapter =
      new FileExecutionAdapter(
        executor,
        {
          async authorize(request, operation) {
            return (
              request.id === "file-authorized-test" &&
              operation.action === "CREATE" &&
              operation.path === "src/file-adapter-test.ts"
            );
          },
        },
      );

    const authorizedResult =
      await authorizedAdapter.execute({
        id: "file-authorized-test",
        taskId: "task-file",
        missionId: "mission-file",
        capability: "FILE",
        action: "CREATE",
        input: {
          operation: "CREATE",
          path: "src/file-adapter-test.ts",
          content: "export const fileAdapter = true;\n",
        },
        targetReference: target,
        requiresApproval: true,
        approved: false,
        risk: "HIGH",
        createdAt: new Date().toISOString(),
      });

    assert(
      authorizedResult.status === "COMPLETED",
      "Injected server authorizer could not authorize a file mutation.",
    );
    assert(
      existsSync(file) &&
        readFileSync(file, "utf8") ===
          "export const fileAdapter = true;\n",
      "Authorized FILE mutation output mismatch.",
    );

    const deniedRead = await adapter.execute({
      id: "file-read-denied-test",
      taskId: "task-file-read",
      missionId: "mission-file",
      capability: "FILE",
      action: "READ",
      input: {
        operation: "READ",
        path: "src/file-adapter-test.ts",
      },
      targetReference: target,
      requiresApproval: false,
      approved: true,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });

    assert(
      deniedRead.status === "BLOCKED" &&
        deniedRead.output === undefined,
      "FILE READ without a scoped read authorizer was not denied.",
    );

    const authorizedReadAdapter = new FileExecutionAdapter(
      executor,
      undefined,
      {
        async authorizeRead(request, operation) {
          return (
            request.id === "file-read-authorized-test" &&
            operation.action === "READ" &&
            operation.path === "src/file-adapter-test.ts"
          );
        },
      },
    );
    const authorizedRead = await authorizedReadAdapter.execute({
      id: "file-read-authorized-test",
      taskId: "task-file-read",
      missionId: "mission-file",
      capability: "FILE",
      action: "READ",
      input: {
        operation: "READ",
        path: "src/file-adapter-test.ts",
      },
      targetReference: target,
      requiresApproval: false,
      approved: false,
      risk: "LOW",
      createdAt: new Date().toISOString(),
    });

    assert(
      authorizedRead.status === "COMPLETED" &&
        typeof (authorizedRead.output as { content?: string }).content === "string" &&
        (authorizedRead.output as { content: string }).content.includes("export const fileAdapter = true;") ,
      "Scoped FILE READ authorizer did not allow the expected read.",
    );

    // A request-scoped adapter can be invoked concurrently by duplicate
    // delivery. Serialize authorization + execution so one request cannot
    // overwrite or release another request's prepared workspace lease.
    let activeAuthorizations = 0;
    let maximumConcurrentAuthorizations = 0;
    let concurrentExecutions = 0;
    const serializedAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        concurrentExecutions += 1;
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          changedFiles: [operation.path],
          errors: [],
        };
      },
    }, {
      async authorize() {
        activeAuthorizations += 1;
        maximumConcurrentAuthorizations = Math.max(
          maximumConcurrentAuthorizations,
          activeAuthorizations,
        );
        await Promise.resolve();
        activeAuthorizations -= 1;
        return true;
      },
    });
    const concurrentRequest = (id: string) => ({
      id,
      taskId: "task-concurrent",
      missionId: "mission-concurrent",
      capability: "FILE" as const,
      action: "CREATE" as const,
      input: { operation: "CREATE", path: `${id}.txt`, content: "serialized" },
      targetReference: target,
      requiresApproval: true,
      approved: true,
      risk: "HIGH" as const,
      createdAt: new Date().toISOString(),
    });
    const concurrentResults = await Promise.all([
      serializedAdapter.execute(concurrentRequest("file-concurrent-one")),
      serializedAdapter.execute(concurrentRequest("file-concurrent-two")),
    ]);
    assert(
      concurrentResults.every((item) => item.status === "COMPLETED") &&
        maximumConcurrentAuthorizations === 1 &&
        concurrentExecutions === 2,
      "Concurrent duplicate delivery raced the request-scoped authorization/execution lease.",
    );

    const throwingAdapter =
      new FileExecutionAdapter(
        executor,
        {
          async authorize() {
            throw new Error("approval store unavailable");
          },
        },
      );

    const exceptionResult =
      await throwingAdapter.execute({
        id: "file-authorizer-error-test",
        taskId: "task-file",
        missionId: "mission-file",
        capability: "FILE",
        action: "CREATE",
        input: {
          operation: "CREATE",
          path: "src/authorizer-error-test.ts",
          content: "must not be written",
        },
        targetReference: target,
        requiresApproval: false,
        approved: true,
        risk: "HIGH",
        createdAt: new Date().toISOString(),
      });

    assert(
      exceptionResult.status === "WAITING_APPROVAL" &&
        !existsSync(join(root, "src", "authorizer-error-test.ts")),
      "Authorizer exception did not fail closed.",
    );

    const approval =
      await adapter.execute({
        id: "file-approval-test",
        taskId: "task-file-approval",
        missionId: "mission-file",
        capability: "FILE",
        action: "MODIFY",
        input: {
          changes: [
            {
              action: "MODIFY",
              path: "src/file-adapter-test.ts",
              content:
                "export const fileAdapter = false;\n",
            },
          ],
        },
        targetReference: target,
        requiresApproval: true,
        approved: false,
        risk: "HIGH",
        createdAt: new Date().toISOString(),
      });

    assert(
      approval.status === "WAITING_APPROVAL",
      "FILE approval gate was bypassed.",
    );

    // File payloads are bounded before authorization/provider invocation.
    let oversizedCreateProviderCalls = 0;
    const oversizedCreateAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        oversizedCreateProviderCalls += 1;
        return { action: operation.action, status: "COMPLETED", path: operation.path, changedFiles: [operation.path], errors: [] };
      },
    }, { async authorize() { return true; } });
    const oversizedCreate = await oversizedCreateAdapter.execute({
      id: "file-oversized-create-test", taskId: "task-size", missionId: "mission-size",
      capability: "FILE", action: "CREATE",
      input: { operation: "CREATE", path: "large.txt", content: "x".repeat(1_048_577) },
      targetReference: target, requiresApproval: true, approved: true, risk: "HIGH",
      createdAt: new Date().toISOString(),
    });
    assert(oversizedCreate.status === "BLOCKED" && oversizedCreateProviderCalls === 0,
      "Oversized FILE writes must be blocked before the provider is invoked.");

    const oversizedReadAdapter = new FileExecutionAdapter({
      async executeOperation(operation) {
        return { action: operation.action, status: "COMPLETED", path: operation.path,
          content: "x".repeat(1_048_577), changedFiles: [], errors: [] };
      },
    }, undefined, { async authorizeRead() { return true; } });
    const oversizedRead = await oversizedReadAdapter.execute({
      id: "file-oversized-read-test", taskId: "task-size", missionId: "mission-size",
      capability: "FILE", action: "READ",
      input: { operation: "READ", path: "large.txt" }, targetReference: target,
      requiresApproval: false, approved: false, risk: "LOW", createdAt: new Date().toISOString(),
    });
    assert(oversizedRead.status === "FAILED" && oversizedRead.output === undefined,
      "Oversized remote READ results must be rejected without returning file content.");

    const oversizedDirectWrite = executor.executeOperation({
      action: "CREATE", path: "oversized-direct-write.txt", content: "x".repeat(1_048_577),
    });
    assert(oversizedDirectWrite.status === "FAILED" &&
      !existsSync(join(root, "oversized-direct-write.txt")),
      "Workspace executor must independently reject oversized CREATE content.");

    const oversizedReadPath = join(root, "oversized-direct-read.txt");
    writeFileSync(oversizedReadPath, "x".repeat(1_048_577), "utf8");
    const oversizedDirectRead = executor.executeOperation({
      action: "READ", path: "oversized-direct-read.txt",
    });
    assert(oversizedDirectRead.status === "FAILED" && oversizedDirectRead.content === undefined,
      "Workspace executor must reject oversized files before returning content.");

    const oversizedBatch = executor.execute(Array.from({ length: 101 }, (_, index) => ({
      action: "CREATE" as const, path: `batch-${index}.txt`, content: "bounded",
    })));
    assert(oversizedBatch.status === "BLOCKED" && oversizedBatch.changedFiles.length === 0,
      "Workspace executor must reject oversized batches before applying any writes.");

    console.log(
      "STEP 39 FILE execution adapter test: PASS",
    );

    console.log({
      fileTargetSupported: true,
      fileCapabilityAvailableWithExplicitExecutor: true,
      missingExecutorStaysNotYetConnected: true,
      implicitProcessCwdWorkspaceDenied: true,
      forgedApprovedFlagDenied: true,
      defaultDenyMutationGate: true,
      injectedAuthorizerPath: true,
      unauthenticatedReadDenied: true,
      scopedReadAuthorizerPath: true,
      authorizerExceptionFailsClosed: true,
      approvalGate: true,
      pathSafetyInherited: true,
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

main().catch(
  (error) => {
    console.error(error);
    process.exit(1);
  },
);
