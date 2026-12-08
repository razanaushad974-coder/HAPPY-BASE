import assert from "node:assert/strict";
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
      return { data: null, error: { code: "P0002" } };
    },
  } as unknown as SupabaseTenantPersistenceClient;
  return { adapter: new SupabaseTenantPersistenceAdapter(client), calls, rows };
}

async function main(): Promise<void> {
  const { adapter, calls, rows } = fixture();
  const scope = { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-1" };
  const memory = { key: "language", value: "Hindi", source: "TEST" };
  const created = await adapter.create(scope, "MEMORY", "mem-1", memory);
  assert.equal(created.version, 1);
  assert.equal(created.userId, "user-1");
  assert.deepEqual(rows[0].data, memory);

  const fetched = await adapter.get<typeof memory>(scope, "MEMORY", "mem-1");
  assert.deepEqual(fetched?.data, memory);
  const filters = calls.filter((call) => call.method === "eq").map((call) => call.args);
  assert.deepEqual(filters.slice(0, 5), [
    ["organization_id", "org-1"], ["workspace_id", "workspace-1"],
    ["user_id", "user-1"], ["entity_type", "MEMORY"], ["record_id", "mem-1"],
  ]);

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
  console.log("Supabase authenticated tenant persistence adapter: PASS");
}

void main().catch((error: unknown) => { console.error(error); process.exitCode = 1; });
