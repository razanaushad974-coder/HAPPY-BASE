import assert from "node:assert/strict";
import { TenantPersistenceError } from "../persistence/async-tenant-repository";
import type { PgQueryable } from "../persistence/adapters/postgres-tenant-adapter";
import type { WorkerDatabaseSessionProvider } from "./postgres-worker-database-broker";
import { PostgresWorkerTenantPersistenceAdapter } from "./postgres-worker-tenant-persistence-adapter";

const scope = Object.freeze({
  organizationId: "11111111-1111-4111-8111-111111111111",
  workspaceId: "22222222-2222-4222-8222-222222222222",
  userId: "33333333-3333-4333-8333-333333333333",
});
const row = {
  organization_id: scope.organizationId,
  workspace_id: scope.workspaceId,
  user_id: scope.userId,
  entity_type: "PROJECT" as const,
  record_id: "project-1",
  version: 2,
  data: { title: "HAPPY" },
  created_at: "2026-12-04T00:00:00.000Z",
  updated_at: "2026-12-04T00:01:00.000Z",
};

async function main(): Promise<void> {
  let transactionCount = 0;
  const calls: Array<{ sql: string; values: readonly unknown[] }> = [];
  let nextRows: unknown[] = [row];
  let nextError: unknown = null;
  const client: PgQueryable = {
    async query<Row>(sql: string, values: readonly unknown[] = []) {
      calls.push({ sql, values });
      if (nextError) {
        const error = nextError;
        nextError = null;
        throw error;
      }
      return { rows: nextRows as Row[], rowCount: nextRows.length };
    },
  };
  const sessions: WorkerDatabaseSessionProvider = {
    async withTransaction<T>(operation: (client: PgQueryable) => Promise<T>): Promise<T> {
      transactionCount += 1;
      return operation(client);
    },
  };
  const adapter = new PostgresWorkerTenantPersistenceAdapter(sessions);

  const got = await adapter.get<typeof row.data>(scope, "PROJECT", "project-1");
  assert.equal(got?.id, "project-1");
  assert.equal(got?.version, 2);
  assert.equal(got?.organizationId, scope.organizationId);
  assert.deepEqual(got?.data, { title: "HAPPY" });
  assert.match(calls.at(-1)!.sql, /happy_worker_get_tenant_record/);
  assert.deepEqual(calls.at(-1)!.values, [scope.organizationId, scope.workspaceId, scope.userId, "PROJECT", "project-1"]);

  nextRows = [row, { ...row, record_id: "project-2" }];
  const listed = await adapter.list(scope, { entityType: "PROJECT", limit: 2 });
  assert.equal(listed.length, 2);
  assert.match(calls.at(-1)!.sql, /happy_worker_list_tenant_records/);
  assert.deepEqual(calls.at(-1)!.values, [scope.organizationId, scope.workspaceId, scope.userId, "PROJECT", 2]);

  nextRows = [{ ...row, version: 1 }];
  const created = await adapter.create(scope, "PROJECT", "project-1", { title: "HAPPY" });
  assert.equal(created.version, 1);
  assert.match(calls.at(-1)!.sql, /happy_worker_create_tenant_record/);

  nextRows = [row];
  const updated = await adapter.update(scope, "PROJECT", "project-1", 1, { title: "HAPPY" });
  assert.equal(updated.version, 2);
  assert.match(calls.at(-1)!.sql, /happy_worker_update_tenant_record/);
  assert.equal(calls.at(-1)!.values[5], 1);

  nextRows = [{ deleted: true }];
  assert.equal(await adapter.delete(scope, "PROJECT", "project-1", 2), true);
  assert.match(calls.at(-1)!.sql, /happy_worker_delete_tenant_record/);

  nextRows = [{ ...row, organization_id: "99999999-9999-4999-8999-999999999999" }];
  await assert.rejects(() => adapter.get(scope, "PROJECT", "project-1"), /INVALID_DATABASE_ROW/);

  nextRows = [];
  await assert.rejects(
    () => adapter.list(scope, { limit: 501 }),
    (error: unknown) => error instanceof TenantPersistenceError && error.code === "INVALID_RECORD_DATA",
  );

  nextError = Object.assign(new Error("version conflict"), { code: "40001" });
  await assert.rejects(
    () => adapter.update(scope, "PROJECT", "project-1", 1, { title: "stale" }),
    (error: unknown) => error instanceof TenantPersistenceError && error.code === "VERSION_CONFLICT",
  );
  nextError = Object.assign(new Error("scope denied"), { code: "42501" });
  await assert.rejects(
    () => adapter.get(scope, "PROJECT", "project-1"),
    (error: unknown) => error instanceof TenantPersistenceError && error.code === "INVALID_TENANT_SCOPE",
  );

  const beforeTransaction = transactionCount;
  nextRows = [{ ...row, version: 3 }];
  const transactionResult = await adapter.transaction(scope, async (tx) =>
    tx.transaction(scope, async (nested) =>
      nested.transaction(scope, async (deep) => deep.update(scope, "PROJECT", "project-1", 2, { title: "nested" }))),
  );
  assert.equal(transactionResult.version, 3);
  assert.equal(transactionCount, beforeTransaction + 1, "nested transactions must reuse one worker DB session");
  const savepointSql = calls.filter((call) => /^(SAVEPOINT|RELEASE SAVEPOINT|ROLLBACK TO SAVEPOINT)/.test(call.sql));
  assert.deepEqual(savepointSql.map((call) => call.sql), [
    "SAVEPOINT happy_worker_nested_1",
    "SAVEPOINT happy_worker_nested_2",
    "RELEASE SAVEPOINT happy_worker_nested_2",
    "RELEASE SAVEPOINT happy_worker_nested_1",
  ]);

  const beforeWrongScope = calls.length;
  await assert.rejects(
    () => adapter.transaction(scope, async (tx) =>
      tx.get({ ...scope, workspaceId: "44444444-4444-4444-8444-444444444444" }, "PROJECT", "project-1")),
    (error: unknown) => error instanceof TenantPersistenceError && error.code === "INVALID_TENANT_SCOPE",
  );
  assert.equal(calls.length, beforeWrongScope, "cross-scope nested calls must fail before RPC execution");

  console.log("PostgreSQL worker tenant persistence adapter: PASS");
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
