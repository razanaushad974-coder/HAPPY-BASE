import assert from "node:assert/strict";

import {
  createFileMutationOperationDigest,
} from "../../../core/approval/named-executor-file-mutation-authorizer";
import {
  createRequestScopedSupabaseFileExecutionAdapter,
  HAPPY_FILE_APPROVAL_ROLE_POLICY,
  type RequestScopedFileExecutionClient,
} from "../../../core/execution/supabase-file-execution-composition";
import type { ExecutionRequest } from "../../../core/execution/types";
import type { TenantWorkspaceProvisioner } from "../../../core/execution/tenant-workspace-provisioner";

const executorId = "11111111-1111-4111-8111-111111111111";
const requesterId = "22222222-2222-4222-8222-222222222222";
const approverId = "33333333-3333-4333-8333-333333333333";
const organizationId = "44444444-4444-4444-8444-444444444444";
const workspaceId = "55555555-5555-4555-8555-555555555555";
const requestId = "file-request-0001";
const createdAt = "2026-12-15T12:00:00.000Z";
const input = { operation: "MODIFY", path: "notes.txt", content: "approved content" };
const targetReference = {
  token: "file-ref-token",
  entityType: "FILE" as const,
  entityId: "file-entity-0001",
  confidence: "HIGH" as const,
  source: "ACTIVE_CONTEXT" as const,
};
const executionOrder: string[] = [];

const request: ExecutionRequest = {
  id: requestId,
  taskId: "task-0001",
  missionId: "mission-0001",
  capability: "FILE",
  action: "MODIFY",
  input,
  targetReference,
  requiresApproval: true,
  approved: true,
  risk: "HIGH",
  createdAt,
};

// Keep the fixture bound to the production digest contract, including its
// explicit domain/version tag. Hand-rolling this payload caused the grant
// fixture to drift when the digest format was versioned.
const inputDigest = createFileMutationOperationDigest(request, {
  action: "MODIFY",
  path: "notes.txt",
  content: "approved content",
});

function durableRequestRow(boundRequest: ExecutionRequest = request) {
  return {
    request_id: requestId,
    task_id: boundRequest.taskId,
    mission_id: boundRequest.missionId,
    requester_user_id: requesterId,
    executor_user_id: executorId,
    organization_id: organizationId,
    workspace_id: workspaceId,
    capability: "FILE",
    action: boundRequest.action,
    risk: "HIGH",
    approval_status: "APPROVED",
    required_approval_role: "FOUNDER",
    status: "READY",
    input_digest: "a".repeat(64),
    envelope_digest: "b".repeat(64),
    created_at: createdAt,
    requires_approval: true,
    input: boundRequest.input,
    target_reference: boundRequest.targetReference,
  };
}

function createClient(options: { authenticated?: boolean; grantApproved?: boolean; consumeGrant?: boolean; consumeGrantThrows?: boolean; request?: ExecutionRequest } = {}) {
  const calls: string[] = [];
  const boundRequest = options.request ?? request;
  let grantConsumed = false;
  const client = {
    auth: {
      async getUser() {
        return options.authenticated === false
          ? { data: { user: null }, error: new Error("no session") }
          : { data: { user: { id: executorId } }, error: null };
      },
    },
    async rpc(functionName: string, args: Record<string, unknown>) {
      calls.push(functionName);
      executionOrder.push(`rpc:${functionName}`);
      if (functionName === "resolve_authenticated_execution_request") {
        return { data: [durableRequestRow(boundRequest)], error: null };
      }
      if (functionName === "resolve_authenticated_tenant_context") {
        return {
          data: [{
            user_id: executorId,
            organization_id: organizationId,
            workspace_id: workspaceId,
            organization_role: "MEMBER",
            workspace_role: "OWNER",
          }],
          error: null,
        };
      }
      if (functionName === "resolve_authenticated_file_mutation_approval_grant") {
        if (options.grantApproved === false) return { data: [], error: null };
        return {
          data: [{
            grant_id: "66666666-6666-4666-8666-666666666666",
            request_id: requestId,
            task_id: request.taskId,
            mission_id: request.missionId,
            requester_user_id: requesterId,
            executor_user_id: executorId,
            approver_user_id: approverId,
            organization_id: organizationId,
            workspace_id: workspaceId,
            target_entity_type: "FILE",
            target_entity_id: targetReference.entityId,
            operation: "MODIFY",
            source_path: "notes.txt",
            destination_path: null,
            operation_digest: inputDigest,
            required_role: "FOUNDER",
            status: "APPROVED",
            expires_at: "2099-01-01T00:00:00.000Z",
            consumed_at: null,
          }],
          error: null,
        };
      }
      if (functionName === "resolve_authenticated_file_mutation_approver_membership") {
        return {
          data: [{
            approver_user_id: approverId,
            organization_id: organizationId,
            workspace_id: workspaceId,
            organization_role: "FOUNDER",
            workspace_role: "OWNER",
          }],
          error: null,
        };
      }
      if (functionName === "consume_file_mutation_approval_grant") {
        assert.equal(args.p_grant_id, "66666666-6666-4666-8666-666666666666");
        assert.equal("p_executor_user_id" in args, false);
        assert.equal("p_approver_user_id" in args, false);
        if (options.consumeGrantThrows) throw new Error("simulated consume transport failure");
        if (options.consumeGrant === false || grantConsumed) return { data: false, error: null };
        grantConsumed = true;
        return { data: true, error: null };
      }
      return { data: null, error: new Error(`unexpected RPC: ${functionName}`) };
    },
  };
  return { client: client as unknown as RequestScopedFileExecutionClient, calls };
}

let provisionCalls = 0;
let releaseCalls = 0;
let failProvisioning = false;
let throwProvisioning = false;
let throwWorkspaceExecution = false;
const provisioner: TenantWorkspaceProvisioner = {
  async provision(context) {
    provisionCalls += 1;
    executionOrder.push("workspace:provision");
    if (failProvisioning) {
      return { status: "NOT_YET_CONNECTED", reason: "test provider unavailable" };
    }
    if (throwProvisioning) throw new Error("test provider crashed");
    assert.equal(context.actor.userId, executorId);
    assert.equal(context.organizationId, organizationId);
    assert.equal(context.workspaceId, workspaceId);
    return {
      status: "PROVISIONED",
      binding: { userId: executorId, organizationId, workspaceId },
      storage: "ISOLATED_PERSISTENT_VOLUME",
      executor: {
        async executeOperation(operation) {
          executionOrder.push("workspace:execute");
          if (throwWorkspaceExecution) throw new Error("test workspace execution failure");
          return {
            action: operation.action,
            status: "COMPLETED",
            path: operation.path,
            ...(operation.action === "READ" ? { content: "scoped-read-content" } : {}),
            changedFiles: operation.action === "READ" ? [] : [operation.path],
            errors: [],
          };
        },
      },
    };
  },
  async release(context) {
    releaseCalls += 1;
    executionOrder.push("workspace:release");
    assert.equal(context.actor.userId, executorId);
    assert.equal(context.organizationId, organizationId);
    assert.equal(context.workspaceId, workspaceId);
  },
};

async function main() {
  assert.equal(HAPPY_FILE_APPROVAL_ROLE_POLICY("FOUNDER", "OWNER", "FOUNDER"), true);
  assert.equal(HAPPY_FILE_APPROVAL_ROLE_POLICY("ADMIN", "OWNER", "FOUNDER"), false);
  assert.equal(HAPPY_FILE_APPROVAL_ROLE_POLICY("ADMIN", "OWNER", "ADMIN"), true);
  assert.equal(HAPPY_FILE_APPROVAL_ROLE_POLICY("MEMBER", "OWNER", "ADMIN"), false);
  const unauthenticated = createClient({ authenticated: false });
  const denied = await createRequestScopedSupabaseFileExecutionAdapter(
    unauthenticated.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(denied.status, "BLOCKED");
  assert.equal(denied.adapter.status(), "NOT_YET_CONNECTED");
  assert.deepEqual(unauthenticated.calls, []);

  const unprovisioned = createClient();
  const notConnected = await createRequestScopedSupabaseFileExecutionAdapter(
    unprovisioned.client,
    request,
  );
  assert.equal(notConnected.status, "NOT_YET_CONNECTED");
  assert.equal(notConnected.adapter.status(), "NOT_YET_CONNECTED");
  assert.equal(unprovisioned.calls.includes("consume_file_mutation_approval_grant"), false);

  // READ must be rejected by composition before provisioning persistent
  // storage or attempting any mutation-grant lookup. A READY adapter without
  // a dedicated path-scoped read authorizer would misstate its capability.
  const readRequest: ExecutionRequest = {
    ...request,
    action: "READ",
    input: { operation: "READ", path: "notes.txt" },
  };
  const readClient = createClient({ request: readRequest });
  const provisionCallsBeforeRead = provisionCalls;
  const readComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    readClient.client,
    readRequest,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(readComposition.status, "NOT_YET_CONNECTED");
  assert.equal(readComposition.adapter.status(), "NOT_YET_CONNECTED");
  assert.equal(provisionCalls, provisionCallsBeforeRead);
  assert.equal(readClient.calls.includes("resolve_authenticated_file_mutation_approval_grant"), false);
  assert.equal(readClient.calls.includes("resolve_authenticated_file_mutation_approver_membership"), false);
  assert.equal(readClient.calls.includes("consume_file_mutation_approval_grant"), false);

  // A trusted path-scoped read policy can enable READ without touching the
  // mutation approval-grant lifecycle. The policy is injected server-side.
  const scopedReadClient = createClient({ request: readRequest });
  const scopedReadComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    scopedReadClient.client,
    readRequest,
    {
      workspaceProvisioner: provisioner,
      readAuthorizer: {
        async authorizeRead(_request, operation) {
          return operation.action === "READ" && operation.path === "notes.txt";
        },
      },
    },
  );
  assert.equal(scopedReadComposition.status, "READY");
  const scopedReadProvisionBefore = provisionCalls;
  const scopedReadReleaseBefore = releaseCalls;
  const scopedReadResult = await scopedReadComposition.adapter.execute(readRequest);
  assert.equal(provisionCalls, scopedReadProvisionBefore + 1,
    "authorized READ must provision a tenant workspace after path authorization");
  assert.equal(releaseCalls, scopedReadReleaseBefore + 1,
    "authorized READ must release its temporary workspace lease");
  assert.equal(scopedReadResult.status, "COMPLETED");
  assert.equal((scopedReadResult.output as { content?: string }).content, "scoped-read-content");
  assert.equal(scopedReadClient.calls.includes("resolve_authenticated_file_mutation_approval_grant"), false);
  assert.equal(scopedReadClient.calls.includes("consume_file_mutation_approval_grant"), false);

  const connected = createClient();
  executionOrder.length = 0;
  const provisionCallsBeforeAuthorizedExecution = provisionCalls;
  const composition = await createRequestScopedSupabaseFileExecutionAdapter(
    connected.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(composition.status, "READY");
  // Adapter construction must not provision or mount storage before a grant
  // is verified and atomically consumed by the execution authorizer.
  assert.equal(provisionCalls, provisionCallsBeforeAuthorizedExecution);

  const releaseCallsBeforeAuthorizedExecution = releaseCalls;
  const result = await composition.adapter.execute(request);
  assert.equal(result.status, "COMPLETED");
  assert.equal(provisionCalls, provisionCallsBeforeAuthorizedExecution + 1);
  assert.equal(releaseCalls, releaseCallsBeforeAuthorizedExecution + 1,
    "successful one-shot FILE execution must release its temporary workspace lease");
  assert.ok(executionOrder.indexOf("workspace:release") > executionOrder.indexOf("workspace:execute"),
    "workspace lease must be released after the authorized file operation");

  // A storage execution exception after the one-shot grant is consumed must
  // still release the temporary workspace mount/lease.
  const workspaceExecutionFailure = createClient();
  const releaseCallsBeforeWorkspaceFailure = releaseCalls;
  const workspaceFailureComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    workspaceExecutionFailure.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(workspaceFailureComposition.status, "READY");
  throwWorkspaceExecution = true;
  const workspaceFailureResult = await workspaceFailureComposition.adapter.execute(request);
  throwWorkspaceExecution = false;
  assert.equal(workspaceFailureResult.status, "FAILED");
  assert.equal(releaseCalls, releaseCallsBeforeWorkspaceFailure + 1,
    "workspace execution failure must still release its temporary lease");
  assert.equal(connected.calls.filter((name) => name === "consume_file_mutation_approval_grant").length, 1);
  assert.equal(connected.calls.includes("resolve_authenticated_file_mutation_approval_grant"), true);
  assert.equal(connected.calls.includes("resolve_authenticated_file_mutation_approver_membership"), true);
  const approverVerifiedAt = executionOrder.indexOf("rpc:resolve_authenticated_file_mutation_approver_membership");
  const workspacePreparedAt = executionOrder.indexOf("workspace:provision");
  const grantConsumedAt = executionOrder.indexOf("rpc:consume_file_mutation_approval_grant");
  assert.ok(approverVerifiedAt >= 0, "approver membership must be verified");
  assert.ok(workspacePreparedAt > approverVerifiedAt, "workspace must be prepared only after approver membership verification");
  assert.ok(grantConsumedAt > workspacePreparedAt, "grant must be consumed only after trusted workspace preparation");

  // The adapter serializes executions that share its request-scoped
  // authorization lease. A duplicate concurrent invocation must not reuse
  // the first invocation's prepared executor or consume the grant twice.
  const concurrentClient = createClient();
  const concurrentComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    concurrentClient.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(concurrentComposition.status, "READY");
  const concurrentProvisionBefore = provisionCalls;
  const concurrentReleaseBefore = releaseCalls;
  const [concurrentFirst, concurrentSecond] = await Promise.all([
    concurrentComposition.adapter.execute(request),
    concurrentComposition.adapter.execute(request),
  ]);
  assert.deepEqual(
    [concurrentFirst.status, concurrentSecond.status].sort(),
    ["COMPLETED", "WAITING_APPROVAL"].sort(),
    "only one concurrent invocation may consume and execute the one-shot grant",
  );
  assert.equal(
    concurrentClient.calls.filter((name) => name === "consume_file_mutation_approval_grant").length,
    2,
    "both invocations must attempt the atomic grant consume",
  );
  assert.equal(provisionCalls, concurrentProvisionBefore + 2);
  assert.equal(releaseCalls, concurrentReleaseBefore + 2,
    "both the winning operation and losing prepared lease must be released");

  // If revocation or a competing request wins the atomic consume race, release
  // the prepared mount/lease without deleting the tenant's persistent volume.
  const consumeRace = createClient({ consumeGrant: false });
  const releaseCallsBeforeRace = releaseCalls;
  const consumeRaceComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    consumeRace.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(consumeRaceComposition.status, "READY");
  const consumeRaceResult = await consumeRaceComposition.adapter.execute(request);
  assert.equal(consumeRaceResult.status, "WAITING_APPROVAL");
  assert.equal(releaseCalls, releaseCallsBeforeRace + 1);
  assert.ok(executionOrder.indexOf("workspace:release") > executionOrder.indexOf("workspace:provision"));

  // A transport error during atomic consume is ambiguous, but no file
  // operation has started. Release the temporary lease and fail closed.
  const consumeTransportFailure = createClient({ consumeGrantThrows: true });
  const releaseCallsBeforeTransportFailure = releaseCalls;
  const consumeTransportComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    consumeTransportFailure.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(consumeTransportComposition.status, "READY");
  const consumeTransportResult = await consumeTransportComposition.adapter.execute(request);
  assert.equal(consumeTransportResult.status, "WAITING_APPROVAL");
  assert.equal(releaseCalls, releaseCallsBeforeTransportFailure + 1);

  // A provider outage after a valid grant is discovered must not consume
  // that grant. The adapter returns to WAITING_APPROVAL and can be retried
  // after the trusted provider recovers.
  const providerFailure = createClient();
  failProvisioning = true;
  const providerFailureComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    providerFailure.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(providerFailureComposition.status, "READY");
  const providerFailureResult = await providerFailureComposition.adapter.execute(request);
  assert.equal(providerFailureResult.status, "WAITING_APPROVAL");
  assert.equal(providerFailure.calls.includes("consume_file_mutation_approval_grant"), false);
  failProvisioning = false;

  // A provider exception is also an unavailable preparation result: it must
  // fail closed without consuming the valid one-shot grant.
  const providerException = createClient();
  throwProvisioning = true;
  const providerExceptionComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    providerException.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(providerExceptionComposition.status, "READY");
  const providerExceptionResult = await providerExceptionComposition.adapter.execute(request);
  assert.equal(providerExceptionResult.status, "WAITING_APPROVAL");
  assert.equal(providerException.calls.includes("consume_file_mutation_approval_grant"), false);
  throwProvisioning = false;

  const noGrant = createClient({ grantApproved: false });
  const provisionCallsBeforeDeniedExecution = provisionCalls;
  const noGrantComposition = await createRequestScopedSupabaseFileExecutionAdapter(
    noGrant.client,
    request,
    { workspaceProvisioner: provisioner },
  );
  assert.equal(noGrantComposition.status, "READY");
  assert.equal(provisionCalls, provisionCallsBeforeDeniedExecution);
  const noGrantResult = await noGrantComposition.adapter.execute(request);
  assert.equal(noGrantResult.status, "WAITING_APPROVAL");
  assert.equal(noGrant.calls.includes("consume_file_mutation_approval_grant"), false);
  // An unapproved request must never allocate or mount a tenant workspace.
  assert.equal(provisionCalls, provisionCallsBeforeDeniedExecution);

  console.log("PASS: request-scoped FILE composition verifies session and durable request, uses one user JWT for tenant/grant/approver/atomic consume RPCs, requires an isolated workspace provider, fails closed for READ without a path-scoped authorizer, and fails closed without a mutation grant.");
}

void main();
