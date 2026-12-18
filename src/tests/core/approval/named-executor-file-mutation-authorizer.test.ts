import {
  NamedExecutorFileMutationAuthorizer,
  createFileMutationOperationDigest,
  serializeFileMutationOperationDigestV2,
  type NamedExecutorContext,
  type NamedExecutorGrant,
  type NamedExecutorGrantBinding,
  type NamedExecutorGrantLookup,
  type NamedExecutorGrantStore,
} from "../../../core/approval/named-executor-file-mutation-authorizer";
import type { ExecutionRequest } from "../../../core/execution/types";
import type { WorkspaceFileOperationRequest } from "../../../core/execution/workspace-code-executor";

function assert(value: boolean, message: string): void {
  if (!value) throw new Error(message);
}

async function main(): Promise<void> {
  const now = new Date("2026-11-19T12:00:00.000Z");
  const scope = { organizationId: "org-1", workspaceId: "workspace-1" };
  const request: ExecutionRequest = {
    id: "request-1", taskId: "task-1", missionId: "mission-1",
    capability: "FILE", action: "CREATE",
    input: { operation: "CREATE", path: "notes/a.txt", content: "approved" },
    targetReference: { token: "file", entityType: "FILE", entityId: "file-1", confidence: "HIGH", source: "ACTIVE_CONTEXT" },
    requiresApproval: true, approved: true, risk: "HIGH", createdAt: now.toISOString(),
  };
  const operation: WorkspaceFileOperationRequest = {
    action: "CREATE", path: "notes/a.txt", content: "approved",
  };

  // The digest is the durable FILE grant's exact-operation binding. Keep this
  // helper public so grant creation and execution authorization share one
  // implementation rather than duplicating subtly different serializers.
  const canonicalV2 = serializeFileMutationOperationDigestV2(request, operation);
  assert(
    canonicalV2 === "HAPPY_FILE_MUTATION_OPERATION_V2\nrequestId=9:request-1\nrequestAction=6:CREATE\ntaskId=6:task-1\nmissionId=9:mission-1\ncapability=4:FILE\naction=6:CREATE\nsourcePath=11:notes/a.txt\ndestinationPath=-1:\ncontent=8:approved\nexpectedPreviousContentHash=-1:\ntargetEntityType=4:FILE\ntargetEntityId=6:file-1\n",
    "V2 serialization must match the fixed cross-language golden vector.",
  );
  assert(
    createFileMutationOperationDigest(request, operation) === "07d4df3a5c329fd4528db34b0ea0d9cd8a2c9816631479ba6b372b3881159e25",
    "V2 digest must match the fixed SHA-256 golden vector.",
  );
  const multilingualContent = " मसाला🌶️ ";
  const unicodeDigest = serializeFileMutationOperationDigestV2(
    request,
    { ...operation, content: multilingualContent },
  );
  assert(
    unicodeDigest.includes("content=24: मसाला🌶️ "),
    "V2 serialization must count UTF-8 bytes, not JavaScript UTF-16 code units.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, content: multilingualContent }) ===
      "5a93c7aa7d23aaf4c6325769753d4ae9a6b3cf673b91df4bab899a500ac52b80",
    "Unicode V2 digest must match the fixed PostgreSQL parity vector.",
  );
  const multilineSerialization = serializeFileMutationOperationDigestV2(
    request,
    { ...operation, content: "first\nsecond" },
  );
  assert(
    multilineSerialization.includes("content=12:first\nsecond\nexpectedPreviousContentHash=-1:"),
    "V2 framing must preserve embedded LF bytes using the declared UTF-8 byte length.",
  );
  const operationDigest = createFileMutationOperationDigest(request, operation);
  assert(/^[0-9a-f]{64}$/.test(operationDigest), "Operation digest must be lowercase SHA-256 hex.");
  assert(
    createFileMutationOperationDigest(request, { ...operation, content: "" }) !==
      createFileMutationOperationDigest(request, { ...operation, content: undefined }),
    "An empty string must remain distinct from a null content value.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation }) === operationDigest,
    "Equivalent operation envelopes must produce the same digest.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, content: "changed" }) !== operationDigest,
    "Changed file content must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, path: "notes/other.txt" }) !== operationDigest,
    "Changed source path must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, destinationPath: "archive/a.txt" }) !== operationDigest,
    "Changed destination path must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, action: "MODIFY" }) !== operationDigest,
    "Changed mutation action must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest(request, { ...operation, expectedPreviousContentHash: "expected-v2" }) !== operationDigest,
    "Changed previous-content precondition must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest({ ...request, id: "request-2" }, operation) !== operationDigest,
    "Changed durable request identity must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest({ ...request, taskId: "task-2" }, operation) !== operationDigest,
    "Changed task identity must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest({ ...request, missionId: "mission-2" }, operation) !== operationDigest,
    "Changed mission identity must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest({ ...request, capability: "CODE" }, operation) !== operationDigest,
    "Changed capability must change the operation digest.",
  );
  assert(
    createFileMutationOperationDigest({
      ...request,
      targetReference: { ...request.targetReference!, entityId: "file-2" },
    }, operation) !== operationDigest,
    "Changed FILE target identity must change the operation digest.",
  );
  // Three different principals: requester A, approver B, executor C.
  const context: NamedExecutorContext = {
    executor: { userId: "executor-C", organizationIds: [scope.organizationId], workspaceIds: [scope.workspaceId] },
    requesterUserId: "requester-A",
    ...scope,
  };
  const approver = { userId: "approver-B", organizationIds: [scope.organizationId], workspaceIds: [scope.workspaceId] };
  let stored: NamedExecutorGrant | null = null;
  let consumed = false;
  let consumeCount = 0;
  const captureState: { lookup: NamedExecutorGrantLookup | undefined } = { lookup: undefined };
  function currentGrant(): NamedExecutorGrant {
    if (!stored) throw new Error("Expected a persisted test grant.");
    return stored;
  }

  const store: NamedExecutorGrantStore = {
    async getApprovedGrant(_scope, lookup) {
      captureState.lookup = lookup;
      return stored ? { ...stored } : null;
    },
    async consumeApprovedGrant(_scope, grantId, binding, consumedAt) {
      consumeCount += 1;
      if (!stored || stored.grantId !== grantId || stored.status !== "APPROVED" || stored.consumedAt) return false;
      const keys = Object.keys(binding) as (keyof NamedExecutorGrantBinding)[];
      if (keys.some((key) => stored?.[key] !== binding[key])) return false;
      stored = { ...stored, status: "CONSUMED", consumedAt };
      consumed = true;
      return true;
    },
  };
  const authorizer = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    store,
    { async getActiveActor(userId, requested, grantId) {
      assert(grantId === "grant-1", "Approver membership lookup must be bound to the persisted grant ID.");
      return userId === approver.userId && requested.organizationId === scope.organizationId &&
        requested.workspaceId === scope.workspaceId ? approver : null;
    } },
    { async hasRequiredRole(actor, role, requested) {
      return actor.userId === "approver-B" && role === "FOUNDER" &&
        requested.organizationId === scope.organizationId && requested.workspaceId === scope.workspaceId;
    } },
    () => now,
  );

  // First compute the canonical lookup without authorizing, then persist it as
  // an approved server-side grant. The approver is not the execution actor.
  const captureStore: NamedExecutorGrantStore = {
    async getApprovedGrant(_scope, lookup) {
      captureState.lookup = lookup;
      return null;
    },
    async consumeApprovedGrant() { return false; },
  };
  const capture = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    captureStore,
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return true; } },
    () => now,
  );
  assert(!(await capture.authorize(request, operation)), "Lookup capture should not authorize without a persisted grant.");
  const lookup = captureState.lookup;
  if (!lookup) throw new Error("Expected canonical binding lookup.");
  stored = {
    ...lookup, grantId: "grant-1", approverUserId: "approver-B",
    requiredRole: "FOUNDER", status: "APPROVED",
    expiresAt: "2026-11-20T12:00:00.000Z",
  };

  assert(await authorizer.authorize(request, operation), "Distinct requester/approver/executor grant should authorize.");
  assert(consumed && currentGrant().status === "CONSUMED", "Grant was not consumed.");
  assert(captureState.lookup?.executorUserId === "executor-C", "Lookup did not bind the named executor.");
  assert(captureState.lookup?.requesterUserId === "requester-A", "Lookup did not bind the requester.");
  assert(currentGrant().approverUserId === "approver-B", "Persisted approver identity was not retained.");
  assert(!(await authorizer.authorize(request, operation)), "Consumed grant replay was accepted.");

  // The requester cannot approve their own FILE mutation, even with a valid role.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "requester-A" };
  let selfApprovalMembershipLookups = 0;
  const selfApproval = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    store,
    { async getActiveActor(userId) {
      selfApprovalMembershipLookups += 1;
      return userId === "requester-A" ? { userId, organizationIds: [scope.organizationId], workspaceIds: [scope.workspaceId] } : null;
    } },
    { async hasRequiredRole() { return true; } },
    () => now,
  );
  const beforeSelfApproval = consumeCount;
  assert(!(await selfApproval.authorize(request, operation)), "Requester self-approval was accepted.");
  assert(selfApprovalMembershipLookups === 0, "Self-approval reached approver membership lookup.");
  assert(consumeCount === beforeSelfApproval, "Self-approval reached atomic consume.");
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "approver-B" };

  // The executor must never approve their own delegated FILE operation,
  // even when the requester is a different principal.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "executor-C" };
  let executorSelfApprovalMembershipLookups = 0;
  const executorSelfApproval = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    store,
    { async getActiveActor() {
      executorSelfApprovalMembershipLookups += 1;
      return context.executor;
    } },
    { async hasRequiredRole() { return true; } },
    () => now,
  );
  const beforeExecutorSelfApproval = consumeCount;
  assert(!(await executorSelfApproval.authorize(request, operation)), "Executor self-approval was accepted.");
  assert(executorSelfApprovalMembershipLookups === 0, "Executor self-approval reached approver membership lookup.");
  assert(consumeCount === beforeExecutorSelfApproval, "Executor self-approval reached atomic consume.");
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "approver-B" };

  // Operation tampering must not reach the atomic consume step.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined };
  const beforeTamper = consumeCount;
  assert(!(await authorizer.authorize(request, { ...operation, content: "tampered" })), "Changed content was accepted.");
  assert(consumeCount === beforeTamper, "Changed content reached atomic consume.");
  assert(!(await authorizer.authorize(request, { ...operation, path: "notes/other.txt" })), "Changed path was accepted.");
  assert(consumeCount === beforeTamper, "Changed path reached atomic consume.");

  // Concurrent callers race on the same one-time grant; exactly one wins.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined };
  const concurrent = await Promise.all([
    authorizer.authorize(request, operation),
    authorizer.authorize(request, operation),
  ]);
  assert(concurrent.filter(Boolean).length === 1, "Concurrent grant consumption did not have exactly one winner.");

  // A grant for another named executor must be denied before consumption.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, executorUserId: "executor-D" };
  consumed = false;
  const beforeWrongExecutor = consumeCount;
  assert(!(await authorizer.authorize(request, operation)), "Wrong executor was accepted.");
  assert(consumeCount === beforeWrongExecutor, "Wrong executor reached atomic consume.");

  // Approver must independently be an active member and retain the role.
  stored = { ...currentGrant(), executorUserId: "executor-C", status: "APPROVED", consumedAt: undefined };
  const missingApprover = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } }, store,
    { async getActiveActor() { return null; } },
    { async hasRequiredRole() { return true; } }, () => now,
  );
  const beforeMissingApprover = consumeCount;
  assert(!(await missingApprover.authorize(request, operation)), "Inactive/missing approver was accepted.");
  assert(consumeCount === beforeMissingApprover, "Missing approver reached atomic consume.");

  const revokedRole = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } }, store,
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return false; } }, () => now,
  );
  assert(!(await revokedRole.authorize(request, operation)), "Approver with revoked role was accepted.");

  const wrongTenantContext = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return { ...context, executor: { ...context.executor, workspaceIds: [] } }; } },
    store,
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return true; } }, () => now,
  );
  assert(!(await wrongTenantContext.authorize(request, operation)), "Executor without tenant membership was accepted.");

  const failingStore = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    { async getApprovedGrant() { throw new Error("store unavailable"); }, async consumeApprovedGrant() { return false; } },
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return true; } }, () => now,
  );
  assert(!(await failingStore.authorize(request, operation)), "Grant store failure did not fail closed.");

  // Trusted workspace preparation is a pre-consumption gate. It must run
  // only after the persisted approver has been revalidated and authorized.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "approver-B", executorUserId: "executor-C" };
  const preparationOrder: string[] = [];
  const beforePreparationFailure = consumeCount;
  const preparationDenied = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    store,
    { async getActiveActor() { preparationOrder.push("approver-membership"); return approver; } },
    { async hasRequiredRole() { preparationOrder.push("approver-role"); return true; } },
    () => now,
    async () => { preparationOrder.push("prepare-workspace"); return false; },
  );
  assert(!(await preparationDenied.authorize(request, operation)), "Failed trusted preparation was accepted.");
  assert(preparationOrder.join(",") === "approver-membership,approver-role,prepare-workspace", "Trusted preparation ran before approver authorization.");
  assert(consumeCount === beforePreparationFailure, "Failed trusted preparation consumed the grant.");

  const preparationException = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    store,
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return true; } },
    () => now,
    async () => { throw new Error("workspace provider failed"); },
  );
  assert(!(await preparationException.authorize(request, operation)), "Preparation exception did not fail closed.");
  assert(consumeCount === beforePreparationFailure, "Preparation exception consumed the grant.");


  // A failed atomic consume must invoke lease cleanup exactly once. Even if
  // cleanup itself throws, authorization must remain denied and no mutation
  // may proceed.
  stored = { ...currentGrant(), status: "APPROVED", consumedAt: undefined, approverUserId: "approver-B", executorUserId: "executor-C" };
  let cleanupCalls = 0;
  const consumeRaceStore: NamedExecutorGrantStore = {
    async getApprovedGrant() { return currentGrant(); },
    async consumeApprovedGrant() { return false; },
  };
  const cleanupFailure = new NamedExecutorFileMutationAuthorizer(
    { async getContext() { return context; } },
    consumeRaceStore,
    { async getActiveActor() { return approver; } },
    { async hasRequiredRole() { return true; } },
    () => now,
    async () => true,
    async () => { cleanupCalls += 1; throw new Error("lease provider unavailable"); },
  );
  assert(!(await cleanupFailure.authorize(request, operation)), "Consume race with cleanup failure must remain denied.");
  assert(cleanupCalls === 1, "Failed consume must attempt lease cleanup exactly once.");

  console.log("PASS: distinct requester/approver/executor, named executor, approver membership/role, tenant isolation, replay and fail-closed store.");
}

void main();
