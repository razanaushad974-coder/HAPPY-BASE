import assert from "node:assert/strict";
import type { Mission, MissionTask } from "../../mission/types";
import { SupabaseTenantPersistenceAdapter, type SupabaseTenantPersistenceClient } from "./supabase-tenant-adapter";

type Row = {
  organization_id: string; workspace_id: string; user_id: string; entity_type: "MEMORY";
  record_id: string; version: number; data: unknown; created_at: string; updated_at: string;
};

function fixture(): { adapter: SupabaseTenantPersistenceAdapter; calls: Array<{ method: string; args: unknown[] }>; rows: Row[] } {
  const calls: Array<{ method: string; args: unknown[] }> = [];
  const rows: Row[] = [];
  const client = {
    from(table: string) {
      calls.push({ method: "from", args: [table] });
      const filters: Array<[string, string | number]> = [];
      let single = false;
      const builder = {
        select(columns: string) { calls.push({ method: "select", args: [columns] }); return builder; },
        eq(column: string, value: string | number) { filters.push([column, value]); calls.push({ method: "eq", args: [column, value] }); return builder; },
        order(column: string, options?: { ascending?: boolean }) { calls.push({ method: "order", args: [column, options] }); return builder; },
        limit(count: number) { calls.push({ method: "limit", args: [count] }); return builder; },
        maybeSingle() {
          single = true;
          const row = rows.find((item) => filters.every(([key, value]) => (item as unknown as Record<string, unknown>)[key] === value)) ?? null;
          return Promise.resolve({ data: row, error: null });
        },
        then(resolve: (value: { data: unknown; error: null }) => unknown) {
          const result = rows.filter((item) => filters.every(([key, value]) => (item as unknown as Record<string, unknown>)[key] === value));
          return Promise.resolve(resolve({ data: single ? result[0] ?? null : result, error: null }));
        },
      };
      return builder;
    },
    async rpc(name: string, args: Record<string, unknown>) {
      calls.push({ method: name, args: [args] });
      if (name === "happy_get_tenant_record") {
        const row = rows.find((item) => item.organization_id === args.p_organization_id &&
          item.workspace_id === args.p_workspace_id && item.user_id === "user-1" &&
          item.entity_type === args.p_entity_type && item.record_id === args.p_record_id) ?? null;
        return { data: row, error: null };
      }
      if (name === "happy_list_tenant_records") {
        const selected = rows.filter((item) => item.organization_id === args.p_organization_id &&
          item.workspace_id === args.p_workspace_id && item.user_id === "user-1" &&
          (args.p_entity_type === null || item.entity_type === args.p_entity_type));
        return { data: selected.slice(0, Number(args.p_limit)), error: null };
      }
      if (name === "happy_list_tenant_records_page") {
        const selected = rows.filter((item) => item.organization_id === args.p_organization_id &&
          item.workspace_id === args.p_workspace_id && item.user_id === "user-1" &&
          (args.p_entity_type === null || item.entity_type === args.p_entity_type))
          .sort((a, b) => a.entity_type < b.entity_type ? -1 : a.entity_type > b.entity_type ? 1 :
            a.record_id < b.record_id ? -1 : a.record_id > b.record_id ? 1 : 0)
          .filter((item) => args.p_cursor_entity_type === null ||
            item.entity_type > String(args.p_cursor_entity_type) ||
            (item.entity_type === args.p_cursor_entity_type && item.record_id > String(args.p_cursor_record_id)));
        return { data: selected.slice(0, Number(args.p_limit)), error: null };
      }
      if (name === "happy_create_tenant_record") {
        const row: Row = {
          organization_id: String(args.p_organization_id), workspace_id: String(args.p_workspace_id),
          user_id: "user-1", entity_type: "MEMORY", record_id: String(args.p_record_id),
          version: 1, data: args.p_data, created_at: "2026-12-08T00:00:00.000Z", updated_at: "2026-12-08T00:00:00.000Z",
        };
        rows.push(row);
        return { data: row, error: null };
      }
      if (name === "happy_update_tenant_record") {
        const row = rows.find((item) => item.record_id === args.p_record_id);
        if (!row || row.version !== args.p_expected_version) return { data: null, error: { code: "40001" } };
        row.data = args.p_data; row.version += 1;
        return { data: row, error: null };
      }
      if (name === "happy_delete_tenant_record") {
        const index = rows.findIndex((item) => item.record_id === args.p_record_id && item.version === args.p_expected_version);
        if (index < 0) return { data: false, error: null };
        rows.splice(index, 1);
        return { data: true, error: null };
      }
      if (name === "happy_create_mission_graph") {
        const mission = args.p_mission as { id: string };
        const tasks = args.p_tasks as unknown[];
        return {
          data: {
            mission: {
              organization_id: args.p_organization_id,
              workspace_id: args.p_workspace_id,
              user_id: "user-1",
              record_id: mission.id,
              version: 1,
            },
            task_count: tasks.length,
          },
          error: null,
        };
      }
      if (name === "happy_transition_mission_task_atomic") {
        const missionId = String(args.p_mission_id);
        const taskId = String(args.p_task_id);
        return {
          data: {
            mission: { version: Number(args.p_expected_mission_version) + 1, data: { id: missionId } },
            task: { version: Number(args.p_expected_task_version) + 1, data: { id: taskId, missionId } },
          },
          error: null,
        };
      }
      return { data: null, error: { code: "P0002" } };
    },
  } as unknown as SupabaseTenantPersistenceClient;
  return { adapter: new SupabaseTenantPersistenceAdapter(client, { enableKeysetPagination: true }), calls, rows };
}

async function main(): Promise<void> {
  const { adapter, calls, rows } = fixture();
  const scope = { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-1" };
  let scopeGetterExecuted = false;
  const getterScope = Object.defineProperties({}, {
    organizationId: { enumerable: true, get() { scopeGetterExecuted = true; return "org-1"; } },
    workspaceId: { enumerable: true, value: "workspace-1" },
    userId: { enumerable: true, value: "user-1" },
  });
  const beforeHostileScope = calls.length;
  await assert.rejects(() => adapter.get(getterScope as never, "MEMORY", "no-read"));
  assert.equal(scopeGetterExecuted, false, "Supabase adapter must not invoke tenant-scope getters");
  assert.equal(calls.length, beforeHostileScope, "invalid tenant scope must be rejected before any RPC");

  let proxyGetExecuted = false;
  const proxyScope = new Proxy({
    organizationId: "org-1",
    workspaceId: "workspace-1",
    userId: "user-1",
  }, {
    get(target, property, receiver) {
      proxyGetExecuted = true;
      return Reflect.get(target, property, receiver);
    },
  });
  const beforeProxyScope = calls.length;
  await adapter.get(proxyScope as never, "MEMORY", "no-read");
  assert.equal(proxyGetExecuted, false, "Supabase adapter must use descriptor snapshots, not Proxy get traps");
  assert.equal(calls.length, beforeProxyScope + 1, "validated Proxy scope should make exactly one tenant-bound RPC");
  const proxyArgs = calls[calls.length - 1].args[0] as Record<string, unknown>;
  assert.equal(proxyArgs.p_organization_id, "org-1");
  assert.equal(proxyArgs.p_workspace_id, "workspace-1");

  let nestedGetterExecuted = false;
  const nestedAccessorPayload = {
    metadata: Object.defineProperty({}, "secret", {
      enumerable: true,
      get() { nestedGetterExecuted = true; return "must-not-run"; },
    }),
  };
  const beforeNestedAccessor = calls.length;
  await assert.rejects(() => adapter.create(scope, "MEMORY", "nested-accessor", nestedAccessorPayload));
  assert.equal(nestedGetterExecuted, false, "Supabase payload serialization must not invoke nested getters");
  assert.equal(calls.length, beforeNestedAccessor, "accessor-bearing payload must be rejected before RPC");

  let toJsonExecuted = false;
  const customToJsonPayload = {
    key: "safe",
    metadata: { tags: ["one", "two"] },
    toJSON() { toJsonExecuted = true; return { forged: true }; },
  };
  const safePayload = await adapter.create(scope, "MEMORY", "custom-to-json", customToJsonPayload);
  assert.equal(toJsonExecuted, false, "Supabase payload serialization must not invoke custom toJSON");
  assert.deepEqual(safePayload.data, { key: "safe", metadata: { tags: ["one", "two"] } }, "custom serialization hooks must not control persisted payload");

  const cyclicPayload: { self?: unknown } = {};
  cyclicPayload.self = cyclicPayload;
  await assert.rejects(() => adapter.create(scope, "MEMORY", "cyclic", cyclicPayload));

  const memory = { key: "language", value: "Hindi", source: "TEST" };
  const created = await adapter.create(scope, "MEMORY", "mem-1", memory);
  assert.equal(created.version, 1);
  assert.equal(created.userId, "user-1");
  assert.deepEqual(rows.find((row) => row.record_id === "mem-1")?.data, memory);

  const fetched = await adapter.get<typeof memory>(scope, "MEMORY", "mem-1");
  assert.deepEqual(fetched?.data, memory);
  const getArgs = calls.find((call) => call.method === "happy_get_tenant_record" && (call.args[0] as Record<string, unknown>).p_record_id === "mem-1")?.args[0] as Record<string, unknown>;
  assert.deepEqual(getArgs, {
    p_organization_id: "org-1", p_workspace_id: "workspace-1",
    p_entity_type: "MEMORY", p_record_id: "mem-1",
  });
  const listed = await adapter.list(scope, { entityType: "MEMORY", limit: 20 });
  assert.equal(listed.length, 2, "list must include both tenant-scoped MEMORY records created by this fixture");
  assert.deepEqual(new Set(listed.map((record) => record.id)), new Set(["custom-to-json", "mem-1"]));
  const listArgs = calls.find((call) => call.method === "happy_list_tenant_records")?.args[0] as Record<string, unknown>;
  assert.deepEqual(listArgs, {
    p_organization_id: "org-1", p_workspace_id: "workspace-1",
    p_entity_type: "MEMORY", p_limit: 20,
  });

  let pageLimitGetterExecuted = false;
  const hostilePageQuery = Object.defineProperty({}, "limit", {
    enumerable: true,
    get() { pageLimitGetterExecuted = true; return 1; },
  });
  const beforeHostilePageQuery = calls.length;
  await assert.rejects(() => adapter.listPage(scope, hostilePageQuery as never));
  assert.equal(pageLimitGetterExecuted, false, "page query validation must not invoke accessors");
  assert.equal(calls.length, beforeHostilePageQuery, "hostile page query must be rejected before RPC");

  let cursorGetterExecuted = false;
  const hostileCursor = Object.defineProperty({ entityType: "MEMORY" }, "recordId", {
    enumerable: true,
    get() { cursorGetterExecuted = true; return "mem-1"; },
  });
  const beforeHostileCursor = calls.length;
  await assert.rejects(() => adapter.listPage(scope, {
    entityType: "MEMORY", limit: 1, cursor: hostileCursor as never,
  }));
  assert.equal(cursorGetterExecuted, false, "cursor validation must not invoke accessors");
  assert.equal(calls.length, beforeHostileCursor, "hostile cursor must be rejected before RPC");

  await assert.rejects(() => adapter.listPage(scope, {
    entityType: "MEMORY", limit: 1, unexpected: true,
  } as never));
  assert.equal(calls.length, beforeHostileCursor, "unknown page query keys must be rejected before RPC");

  let pageQueryGetExecuted = false;
  const proxyPageQuery = new Proxy({ entityType: "MEMORY", limit: 1 }, {
    get(target, property, receiver) {
      pageQueryGetExecuted = true;
      return Reflect.get(target, property, receiver);
    },
  });
  const beforeProxyPageQuery = calls.length;
  const proxyPage = await adapter.listPage(scope, proxyPageQuery as never);
  assert.equal(pageQueryGetExecuted, false, "page query must not be re-read through a Proxy get trap");
  assert.equal(proxyPage.hasMore, true, "Proxy query values must be read from the validated snapshot");
  assert.equal(calls.length, beforeProxyPageQuery + 1, "validated Proxy page query should make exactly one page RPC");

  const firstPage = await adapter.listPage(scope, { entityType: "MEMORY", limit: 1 });
  assert.equal(firstPage.records.length, 1);
  assert.equal(firstPage.hasMore, true);
  assert.deepEqual(firstPage.nextCursor, { entityType: "MEMORY", recordId: "custom-to-json" });
  const secondPage = await adapter.listPage(scope, {
    entityType: "MEMORY", limit: 1, cursor: firstPage.nextCursor,
  });
  assert.equal(secondPage.records.length, 1);
  assert.equal(secondPage.hasMore, false);
  const pageCalls = calls.filter((call) => call.method === "happy_list_tenant_records_page");
  const pageArgs = pageCalls[0].args[0] as Record<string, unknown>;
  assert.deepEqual(pageArgs, {
    p_organization_id: "org-1", p_workspace_id: "workspace-1",
    p_entity_type: "MEMORY", p_cursor_entity_type: null,
    p_cursor_record_id: null, p_limit: 2,
  });
  assert.deepEqual(pageCalls[1].args[0], {
    p_organization_id: "org-1", p_workspace_id: "workspace-1",
    p_entity_type: "MEMORY", p_cursor_entity_type: null,
    p_cursor_record_id: null, p_limit: 2,
  });
  assert.deepEqual(pageCalls[2].args[0], {
    p_organization_id: "org-1", p_workspace_id: "workspace-1",
    p_entity_type: "MEMORY", p_cursor_entity_type: "MEMORY",
    p_cursor_record_id: "custom-to-json", p_limit: 2,
  });
  const paginationDisabled = new SupabaseTenantPersistenceAdapter(
    (adapter as unknown as { client: SupabaseTenantPersistenceClient }).client,
  );
  assert.equal(paginationDisabled.supportsListPages, false);
  const beforeDisabledPage = calls.length;
  await assert.rejects(
    () => paginationDisabled.listPage(scope, { entityType: "MEMORY", limit: 10 }),
    (error: unknown) => error instanceof Error && "code" in error && error.code === "PERSISTENCE_NOT_CONNECTED",
  );
  assert.equal(calls.length, beforeDisabledPage, "disabled keyset pagination must not issue an unavailable RPC");

  const updated = await adapter.update(scope, "MEMORY", "mem-1", 1, { ...memory, value: "Hindi + English" });
  assert.equal(updated.version, 2);
  await assert.rejects(
    () => adapter.update(scope, "MEMORY", "mem-1", 1, memory),
    (error: unknown) => typeof error === "object" && error !== null && "code" in error && error.code === "VERSION_CONFLICT",
  );

  assert.equal(await adapter.delete(scope, "MEMORY", "mem-1", 2), true);
  assert.equal(await adapter.get(scope, "MEMORY", "mem-1"), undefined);
  await assert.rejects(() => adapter.get({ ...scope, userId: "" }, "MEMORY", "mem-1"));
  await assert.rejects(() => adapter.transaction(scope, async () => "not atomic"));

  const mission = {
    id: "mission-atomic", goal: "atomic persistence", planId: "plan-1",
    status: "READY", taskIds: ["task-atomic"], rootTaskIds: ["task-atomic"],
    completedTaskIds: [], failedTaskIds: [], blockedTaskIds: [],
    progressPercent: 0, createdAt: "2026-12-13T00:00:00.000Z",
    updatedAt: "2026-12-13T00:00:00.000Z",
  } as Mission;
  const task = {
    id: "task-atomic", missionId: mission.id, action: "CREATE",
    title: "Atomic task", description: "Create task",
    status: "PENDING", dependencyIds: [], dependentTaskIds: [], order: 1,
    retryCount: 0, maxRetries: 3, requiresApproval: false,
    verificationRequired: false, createdAt: mission.createdAt, updatedAt: mission.updatedAt,
  } as MissionTask;
  const genericMutationCallCount = calls.length;
  await assert.rejects(() => adapter.create(scope, "MISSION", mission.id, mission));
  await assert.rejects(() => adapter.create(scope, "TASK", task.id, task));
  await assert.rejects(() => adapter.update(scope, "MISSION", mission.id, 1, mission));
  await assert.rejects(() => adapter.update(scope, "TASK", task.id, 1, task));
  await assert.rejects(() => adapter.delete(scope, "MISSION", mission.id, 1));
  await assert.rejects(() => adapter.delete(scope, "TASK", task.id, 1));
  assert.equal(calls.length, genericMutationCallCount, "generic mission/task writes must fail before reaching PostgREST");

  await adapter.createMissionGraph(scope, mission, [task]);
  const createGraphArgs = calls.find((call) => call.method === "happy_create_mission_graph")?.args[0] as Record<string, unknown>;
  assert.equal(createGraphArgs.p_organization_id, scope.organizationId);
  assert.equal(createGraphArgs.p_workspace_id, scope.workspaceId);
  assert.deepEqual(createGraphArgs.p_mission, mission);
  assert.deepEqual(createGraphArgs.p_tasks, [task]);

  await adapter.transitionMissionTask(scope, {
    missionId: mission.id, taskId: task.id,
    expectedMissionVersion: 1, expectedTaskVersion: 1,
    nextMission: { ...mission, status: "RUNNING" as const },
    nextTask: { ...task, status: "RUNNING" as const },
  });
  const transitionArgs = calls.find((call) => call.method === "happy_transition_mission_task_atomic")?.args[0] as Record<string, unknown>;
  assert.equal(transitionArgs.p_expected_mission_version, 1);
  assert.equal(transitionArgs.p_expected_task_version, 1);
  assert.equal(transitionArgs.p_verification_request_id, null);

  await assert.rejects(() => adapter.createMissionGraph(scope, mission, [task, task]));

  let missionGetterExecuted = false;
  const getterMission = { ...mission };
  Object.defineProperty(getterMission, "id", {
    enumerable: true,
    get() { missionGetterExecuted = true; return mission.id; },
  });
  const beforeHostileMission = calls.length;
  await assert.rejects(() => adapter.createMissionGraph(scope, getterMission as Mission, [task]));
  assert.equal(missionGetterExecuted, false, "mission getters must be rejected before graph validation");
  assert.equal(calls.length, beforeHostileMission, "hostile mission input must not reach PostgREST");

  let taskGetterExecuted = false;
  const getterTask = { ...task };
  Object.defineProperty(getterTask, "missionId", {
    enumerable: true,
    get() { taskGetterExecuted = true; return mission.id; },
  });
  const beforeHostileTask = calls.length;
  await assert.rejects(() => adapter.createMissionGraph(scope, mission, [getterTask as MissionTask]));
  assert.equal(taskGetterExecuted, false, "task getters must be rejected before graph validation");
  assert.equal(calls.length, beforeHostileTask, "hostile task input must not reach PostgREST");

  let transitionGetterExecuted = false;
  const getterTransition = {
    missionId: mission.id,
    taskId: task.id,
    expectedMissionVersion: 1,
    expectedTaskVersion: 1,
    nextMission: { ...mission, status: "RUNNING" as const },
    nextTask: { ...task, status: "RUNNING" as const },
  };
  Object.defineProperty(getterTransition, "missionId", {
    enumerable: true,
    get() { transitionGetterExecuted = true; return mission.id; },
  });
  const beforeHostileTransition = calls.length;
  await assert.rejects(() => adapter.transitionMissionTask(scope, getterTransition));
  assert.equal(transitionGetterExecuted, false, "transition getters must be rejected before validation");
  assert.equal(calls.length, beforeHostileTransition, "hostile transition input must not reach PostgREST");

  console.log("Supabase authenticated tenant persistence adapter: PASS");
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });