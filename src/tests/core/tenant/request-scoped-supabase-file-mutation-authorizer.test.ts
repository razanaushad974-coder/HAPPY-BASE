import assert from "node:assert/strict";

import type { ExecutionRequest } from "../../../core/execution/types";
import type { WorkspaceFileOperationRequest } from "../../../core/execution/workspace-code-executor";
import { RequestScopedSupabaseFileMutationAuthorizer } from "../../../core/tenant/request-scoped-supabase-file-mutation-authorizer";

const request: ExecutionRequest = {
  id: "request-1",
  taskId: "task-1",
  missionId: "mission-1",
  capability: "FILE",
  action: "MODIFY",
  input: { operation: "MODIFY", path: "docs/plan.md", content: "updated" },
  targetReference: {
    token: "file-ref-1",
    entityType: "FILE",
    entityId: "file-1",
    confidence: "HIGH",
    source: "ACTIVE_CONTEXT",
  },
  requiresApproval: true,
  approved: false,
  risk: "HIGH",
  createdAt: "2026-12-14T12:00:00.000Z",
};

const operation: WorkspaceFileOperationRequest = {
  action: "MODIFY",
  path: "docs/plan.md",
  content: "updated",
};

async function run(): Promise<void> {
  let calls = 0;
  const unavailable = new RequestScopedSupabaseFileMutationAuthorizer({
    async createForCurrentRequest() {
      calls += 1;
      throw new Error("Supabase environment unavailable");
    },
  });
  assert.equal(await unavailable.authorize(request, operation), false);
  assert.equal(calls, 1, "A fresh request client must be requested for each authorization attempt.");

  let rpcCalls = 0;
  const invalidSession = new RequestScopedSupabaseFileMutationAuthorizer({
    async createForCurrentRequest() {
      calls += 1;
      return {
        auth: {
          async getUser() {
            return { data: { user: null }, error: { message: "Invalid session" } };
          },
        },
        async rpc() {
          rpcCalls += 1;
          return { data: null, error: null };
        },
      };
    },
  });
  assert.equal(await invalidSession.authorize(request, operation), false);
  assert.equal(calls, 2);
  assert.equal(rpcCalls, 0, "No tenant/grant RPC may run before session verification.");

  const noDurableRequest = new RequestScopedSupabaseFileMutationAuthorizer({
    async createForCurrentRequest() {
      calls += 1;
      return {
        auth: {
          async getUser() {
            return { data: { user: { id: "executor-1" } }, error: null };
          },
        },
        async rpc() {
          rpcCalls += 1;
          return { data: [], error: null };
        },
      };
    },
  });
  assert.equal(await noDurableRequest.authorize(request, operation), false);
  assert.equal(calls, 3);
  assert.equal(rpcCalls, 1, "Only the durable execution-request lookup is allowed before it resolves.");
  console.log("Request-scoped Supabase FILE mutation composition: PASS");
}

void run();
