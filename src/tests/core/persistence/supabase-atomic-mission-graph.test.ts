import assert from "node:assert/strict";

import { SupabaseTenantPersistenceAdapter } from "../../../core/persistence/adapters/supabase-tenant-adapter";

async function main(): Promise<void> {
  const calls: Array<{ name: string; args: Record<string, unknown> }> = [];
  const adapter = new SupabaseTenantPersistenceAdapter({
    async rpc(name, args) {
      calls.push({ name, args });
      return { data: { missionId: "mission-1", taskCount: 1, status: "CREATED" }, error: null };
    },
  });

  const scope = {
    organizationId: "11111111-1111-4111-8111-111111111111",
    workspaceId: "22222222-2222-4222-8222-222222222222",
    userId: "33333333-3333-4333-8333-333333333333",
  };
  const mission = {
    id: "mission-1",
    goal: "Create a durable mission",
    planId: "plan-1",
    status: "READY" as const,
    taskIds: ["task-1"],
    rootTaskIds: ["task-1"],
    completedTaskIds: [],
    failedTaskIds: [],
    blockedTaskIds: [],
    progressPercent: 0,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
  };
  const tasks = [{
    id: "task-1",
    missionId: "mission-1",
    action: "RESEARCH" as const,
    title: "Research",
    description: "Research the requested topic",
    status: "PENDING" as const,
    dependencyIds: [],
    dependentTaskIds: [],
    order: 1,
    retryCount: 0,
    maxRetries: 3,
    requiresApproval: false,
    verificationRequired: true,
    createdAt: "2026-12-23T00:00:00.000Z",
    updatedAt: "2026-12-23T00:00:00.000Z",
  }];

  await adapter.createMissionGraph(scope, mission, tasks);
  assert.equal(calls.length, 1, "mission and tasks must be committed through one RPC");
  assert.equal(calls[0].name, "happy_create_mission_graph");
  assert.equal(calls[0].args.p_organization_id, scope.organizationId);
  assert.equal(calls[0].args.p_workspace_id, scope.workspaceId);
  assert.deepEqual(calls[0].args.p_mission, mission);
  assert.deepEqual(calls[0].args.p_tasks, tasks);

  await assert.rejects(
    adapter.createMissionGraph(scope, mission, []),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "INVALID_RECORD_DATA",
  );
  assert.equal(calls.length, 1, "invalid graph must not reach the database");

  console.log("Atomic Supabase mission graph adapter: PASS");
}

void main();
