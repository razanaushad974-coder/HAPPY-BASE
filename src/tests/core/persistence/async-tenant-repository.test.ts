import { readFileSync } from "node:fs";

import {
  AsyncTenantScopedRepository,
  TenantBoundTransactionAdapter,
  TenantPersistenceError,
} from "../../../core/persistence/async-tenant-repository";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";

async function main(): Promise<void> {
  const adapter = new InMemoryTenantPersistenceAdapter();
  const scopeA = { organizationId: "org-a", workspaceId: "ws-a", userId: "user-a" };
  const scopeB = { organizationId: "org-a", workspaceId: "ws-a", userId: "user-b" };
  const repoA = new AsyncTenantScopedRepository<{ value: string }>("MISSION", scopeA, adapter);
  const repoB = new AsyncTenantScopedRepository<{ value: string }>("MISSION", scopeB, adapter);

  const transactionAdapter = new TenantBoundTransactionAdapter(scopeA, adapter);
  let transactionGetterExecuted = false;
  const getterScope = Object.defineProperties({}, {
    organizationId: { enumerable: true, get() { transactionGetterExecuted = true; return "org-a"; } },
    workspaceId: { enumerable: true, value: "ws-a" },
    userId: { enumerable: true, value: "user-a" },
  });
  let transactionGetterDenied = false;
  try {
    await transactionAdapter.get(getterScope as never, "MISSION", "mission-1");
  } catch (error) {
    transactionGetterDenied = error instanceof TenantPersistenceError &&
      error.code === "INVALID_TENANT_SCOPE";
  }
  if (!transactionGetterDenied || transactionGetterExecuted) {
    throw new Error("Transaction adapter read a hostile tenant-scope getter.");
  }

  let transactionProxyGetExecuted = false;
  const proxyScope = new Proxy({ ...scopeA }, {
    get(target, property, receiver) {
      transactionProxyGetExecuted = true;
      return Reflect.get(target, property, receiver);
    },
  });
  await transactionAdapter.list(proxyScope as never);
  if (transactionProxyGetExecuted) {
    throw new Error("Transaction adapter used a Proxy get trap instead of the validated descriptor snapshot.");
  }


  const created = await repoA.create("mission-1", { value: "initial" });
  if (created.version !== 1 || created.userId !== "user-a") {
    throw new Error("Create must persist the complete tenant and principal scope.");
  }
  if (await repoB.get("mission-1")) {
    throw new Error("A different user principal must not read the record.");
  }
  if ((await repoB.list()).length !== 0) {
    throw new Error("A different user principal must not list the record.");
  }

  const updated = await repoA.update("mission-1", 1, { value: "updated" });
  if (updated.version !== 2 || updated.data.value !== "updated") {
    throw new Error("Update must increment the persisted version.");
  }

  let staleConflict = false;
  try {
    await repoA.update("mission-1", 1, { value: "stale write" });
  } catch (error) {
    staleConflict = error instanceof TenantPersistenceError &&
      error.code === "VERSION_CONFLICT";
  }
  if (!staleConflict) throw new Error("A stale expected version must conflict.");

  const concurrent = await Promise.allSettled([
    repoA.update("mission-1", 2, { value: "winner-a" }),
    repoA.update("mission-1", 2, { value: "winner-b" }),
  ]);
  if (concurrent.filter((item) => item.status === "fulfilled").length !== 1) {
    throw new Error("Exactly one concurrent update may win for a given version.");
  }
  if (concurrent.filter((item) => item.status === "rejected").length !== 1) {
    throw new Error("The losing concurrent update must be rejected.");
  }

  const latest = await repoA.get("mission-1");
  if (!latest || latest.version !== 3) {
    throw new Error("The winning update must be visible at the next version.");
  }

  const deleted = await repoA.delete("mission-1", 3);
  if (!deleted || await repoA.get("mission-1")) {
    throw new Error("Delete must require the current version and remove the row.");
  }

  let missingUserDenied = false;
  try {
    new AsyncTenantScopedRepository("MISSION", {
      organizationId: "org-a",
      workspaceId: "ws-a",
    }, adapter);
  } catch (error) {
    missingUserDenied = error instanceof TenantPersistenceError &&
      error.code === "INVALID_TENANT_SCOPE";
  }
  if (!missingUserDenied) throw new Error("A missing authenticated user must fail closed.");

  for (const invalidScope of [
    null,
    [],
    new Date(),
    Object.assign(Object.create({ organizationId: "inherited-org" }), {
      workspaceId: "ws-a",
      userId: "user-a",
    }),
    new (class {
      organizationId = "org-a";
      workspaceId = "ws-a";
      userId = "user-a";
    })(),
    Object.defineProperties({}, {
      organizationId: { get: () => "org-a", enumerable: true },
      workspaceId: { value: "ws-a", enumerable: true },
      userId: { value: "user-a", enumerable: true },
    }),
    new Proxy({}, { getPrototypeOf: () => { throw new Error("blocked"); } }),
    { organizationId: 7, workspaceId: "ws-a", userId: "user-a" },
    { organizationId: "org-a", workspaceId: null, userId: "user-a" },
    { organizationId: "org-a", workspaceId: "ws-a", userId: 9 },
    { organizationId: " ", workspaceId: "ws-a", userId: "user-a" },
    { organizationId: "org-a", workspaceId: " ", userId: "user-a" },
    { organizationId: "org-a", workspaceId: "ws-a", userId: " " },
  ] as unknown[]) {
    let malformedScopeDenied = false;
    try {
      new AsyncTenantScopedRepository(
        "MISSION",
        invalidScope as never,
        adapter,
      );
    } catch (error) {
      malformedScopeDenied = error instanceof TenantPersistenceError &&
        error.code === "INVALID_TENANT_SCOPE";
    }
    if (!malformedScopeDenied) {
      throw new Error("A malformed runtime tenant scope must fail closed with INVALID_TENANT_SCOPE.");
    }
  }

  // Keyset cursors must use the same byte ordering in memory and PostgreSQL.
  // U+10000 sorts before U+E000 in UTF-16, but after it in UTF-8/C collation.
  const unicodeAdapter = new InMemoryTenantPersistenceAdapter();
  await unicodeAdapter.create(scopeA, "MISSION", "\u{10000}", { value: "non-BMP" });
  await unicodeAdapter.create(scopeA, "MISSION", "\uE000", { value: "BMP" });
  const unicodePage = await unicodeAdapter.listPage(scopeA, {
    entityType: "MISSION",
    limit: 2,
  });
  const expectedBinaryOrder = ["\uE000", "\u{10000}"];
  if (JSON.stringify(unicodePage.records.map((record) => record.id)) !==
      JSON.stringify(expectedBinaryOrder)) {
    throw new Error("In-memory keyset order must match PostgreSQL UTF-8 C collation for Unicode IDs.");
  }
  const unicodeContinuation = await unicodeAdapter.listPage(scopeA, {
    entityType: "MISSION",
    limit: 1,
    cursor: { entityType: "MISSION", recordId: expectedBinaryOrder[0] },
  });
  if (unicodeContinuation.records.length !== 1 ||
      unicodeContinuation.records[0].id !== expectedBinaryOrder[1]) {
    throw new Error("Unicode keyset cursor continuation must not skip or reorder records.");
  }

  const keysetSql = readFileSync(
    "supabase/drafts/20261218_tenant_record_keyset_pagination_candidate.sql",
    "utf8",
  );
  if (!/r\.entity_type COLLATE "C"[\s\S]*r\.record_id COLLATE "C"[\s\S]*>\s*\([\s\S]*p_cursor_entity_type COLLATE "C"[\s\S]*p_cursor_record_id COLLATE "C"/.test(keysetSql) ||
      !/ORDER BY r\.entity_type COLLATE "C" ASC, r\.record_id COLLATE "C" ASC/.test(keysetSql)) {
    throw new Error("Tenant keyset SQL must apply PostgreSQL C collation to both cursor comparison and ordering.");
  }

  console.log("Async tenant repository contract: PASS");
  console.log({
    principalIsolation: true,
    tenantScopedListing: true,
    optimisticConcurrency: true,
    concurrentSingleWinner: true,
    versionedDelete: true,
    missingPrincipalDenied: true,
    adapterDurability: "IN_MEMORY_TEST_ONLY",
  });
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
