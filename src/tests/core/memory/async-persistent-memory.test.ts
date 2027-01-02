import { AsyncPersistentMemoryService } from "../../../core/memory/async-persistent-service";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import type { TenantScope } from "../../../core/state/types";
import type { EntityType } from "../../../core/persistence/types";
import type {
  TenantPersistedRecord,
  TenantRecordQuery,
  TenantRecordPageQuery,
  TenantRecordPage,
} from "../../../core/persistence/async-tenant-repository";

class FullPageReadAdapter extends InMemoryTenantPersistenceAdapter {
  returnFullPage = false;
  listCalls = 0;
  getCalls = 0;
  lastRequestedLimit: number | undefined;

  override async get<T>(
    scope: TenantScope & { userId: string },
    entityType: EntityType,
    id: string,
  ): Promise<TenantPersistedRecord<T> | undefined> {
    this.getCalls += 1;
    return super.get<T>(scope, entityType, id);
  }

  override async list<T>(
    scope: TenantScope & { userId: string },
    query?: TenantRecordQuery,
  ): Promise<TenantPersistedRecord<T>[]> {
    this.listCalls += 1;
    this.lastRequestedLimit = query?.limit;
    const records = await super.list<T>(scope, query);
    if (!this.returnFullPage || records.length === 0) return records;
    const first = records[0];
    return Array.from({ length: 500 }, (_, index) => ({
      ...first,
      id: `synthetic-memory-${index}`,
      data: { ...(first.data as object), id: `synthetic-memory-${index}` } as T,
    }));
  }

  pageCalls = 0;

  override async listPage<T>(
    scope: TenantScope & { userId: string },
    query: import("../../../core/persistence/async-tenant-repository").TenantRecordPageQuery,
  ) {
    this.pageCalls += 1;
    return super.listPage<T>(scope, query);
  }
}

class CrossScopeReadAdapter extends InMemoryTenantPersistenceAdapter {
  override async get<T>(
    scope: TenantScope & { userId: string },
    entityType: EntityType,
    id: string,
  ): Promise<TenantPersistedRecord<T> | undefined> {
    const record = await super.get<T>(scope, entityType, id);
    return record ? { ...record, userId: "foreign-user" } : undefined;
  }

  override async list<T>(
    scope: TenantScope & { userId: string },
    query?: TenantRecordQuery,
  ): Promise<TenantPersistedRecord<T>[]> {
    const records = await super.list<T>(scope, query);
    return records.map((record) => ({ ...record, userId: "foreign-user" }));
  }

  override async listPage<T>(
    scope: TenantScope & { userId: string },
    query: TenantRecordPageQuery,
  ): Promise<TenantRecordPage<T>> {
    const page = await super.listPage<T>(scope, query);
    return {
      ...page,
      records: page.records.map((record) => ({ ...record, userId: "foreign-user" })),
    };
  }
}

async function main(): Promise<void> {
  let scopeGetterExecuted = false;
  const getterBackedScope = Object.defineProperties({}, {
    organizationId: { enumerable: true, get() { scopeGetterExecuted = true; return "org-hostile"; } },
    workspaceId: { enumerable: true, value: "workspace-1" },
    userId: { enumerable: true, value: "user-1" },
  });
  let rejectedGetterScope = false;
  try {
    new AsyncPersistentMemoryService(getterBackedScope as never, new InMemoryTenantPersistenceAdapter());
  } catch (error) {
    rejectedGetterScope = error instanceof Error &&
      "code" in error && error.code === "INVALID_TENANT_SCOPE";
  }
  if (!rejectedGetterScope || scopeGetterExecuted) {
    throw new Error("Async memory constructor read a tenant-scope getter before validating the scope.");
  }

  let proxyGetExecuted = false;
  const proxyScope = new Proxy({
    organizationId: "org-proxy",
    workspaceId: "workspace-proxy",
    userId: "user-proxy",
  }, {
    get(target, property, receiver) {
      proxyGetExecuted = true;
      return Reflect.get(target, property, receiver);
    },
  });
  new AsyncPersistentMemoryService(proxyScope as never, new InMemoryTenantPersistenceAdapter());
  if (proxyGetExecuted) {
    throw new Error("Async memory constructor used a Proxy get trap instead of the validated descriptor snapshot.");
  }

  const adapter = new InMemoryTenantPersistenceAdapter();
  const owner = new AsyncPersistentMemoryService(
    { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-1" },
    adapter,
  );
  const otherUser = new AsyncPersistentMemoryService(
    { organizationId: "org-1", workspaceId: "workspace-1", userId: "user-2" },
    adapter,
  );

  for (const invalidInput of [
    null,
    [],
    new Date(),
    Object.assign(Object.create({ type: "FACT" }), {
      scope: "USER", key: "inherited", value: "blocked", source: "TEST",
    }),
    { type: "FACT", scope: "USER", key: "unknown", value: "blocked", source: "TEST", unexpected: true },
  ] as unknown[]) {
    let rejectedInvalidInput = false;
    try {
      await owner.remember(invalidInput as never);
    } catch (error) {
      rejectedInvalidInput = error instanceof Error && error.message.startsWith("Memory input");
    }
    if (!rejectedInvalidInput) {
      throw new Error("Async memory creation accepted a malformed or unsupported runtime input.");
    }
  }

  let accessorInputExecuted = false;
  const accessorInput = Object.defineProperty({}, "type", {
    enumerable: true,
    get() { accessorInputExecuted = true; return "FACT"; },
  });
  let rejectedAccessorInput = false;
  try { await owner.remember(accessorInput as never); }
  catch (error) {
    rejectedAccessorInput = error instanceof Error &&
      error.message === "Memory input cannot contain accessor properties.";
  }
  if (!rejectedAccessorInput || accessorInputExecuted) {
    throw new Error("Async memory creation invoked or accepted a caller-supplied getter.");
  }

  let accessorQueryExecuted = false;
  const accessorQuery = Object.defineProperty({}, "type", {
    enumerable: true,
    get() { accessorQueryExecuted = true; return "FACT"; },
  });
  let rejectedAccessorQuery = false;
  try { await owner.search(accessorQuery as never); }
  catch (error) {
    rejectedAccessorQuery = error instanceof Error &&
      error.message === "Memory query cannot contain accessor properties.";
  }
  if (!rejectedAccessorQuery || accessorQueryExecuted) {
    throw new Error("Async memory query invoked or accepted a caller-supplied getter.");
  }

  const created = await owner.remember({
    type: "PREFERENCE",
    scope: "USER",
    // Caller-supplied identity must never override the authenticated scope.
    userId: "user-2",
    workspaceId: "workspace-other",
    key: "response-language",
    value: "Hindi",
    confidence: "HIGH",
    source: "ASYNC_MEMORY_TEST",
  });

  let accessorPatchExecuted = false;
  const accessorPatch = Object.defineProperty({}, "value", {
    enumerable: true,
    get() { accessorPatchExecuted = true; return "hostile"; },
  });
  let rejectedAccessorPatch = false;
  try { await owner.update(created.id, accessorPatch as never); }
  catch (error) {
    rejectedAccessorPatch = error instanceof Error &&
      error.message === "Memory update patch cannot contain accessor properties.";
  }
  if (!rejectedAccessorPatch || accessorPatchExecuted) {
    throw new Error("Async memory update invoked or accepted a caller-supplied getter.");
  }

  if (created.userId !== "user-1" || created.workspaceId !== "workspace-1") {
    throw new Error("Memory identity was not derived from the authenticated tenant scope.");
  }
  if ((await owner.search({ key: "response-language" })).length !== 1) {
    throw new Error("Owner could not search the memory they created.");
  }
  if ((await otherUser.search()).length !== 0 || await otherUser.recall(created.id)) {
    throw new Error("Memory leaked across authenticated user scopes.");
  }
  if ((await owner.search({ userId: "user-2" })).length !== 0) {
    throw new Error("A caller query escaped the repository's authenticated user scope.");
  }

  const hostilePatch = {
    value: "Still tenant-owned",
    userId: "attacker-user",
    workspaceId: "attacker-workspace",
    id: "attacker-memory-id",
    type: "INSTRUCTION",
  } as unknown as Parameters<typeof owner.update>[1];
  const safelyUpdated = await owner.update(created.id, hostilePatch);
  if (
    safelyUpdated.userId !== "user-1" ||
    safelyUpdated.workspaceId !== "workspace-1" ||
    safelyUpdated.id !== created.id
  ) {
    throw new Error("Memory update accepted caller-supplied identity or tenant fields.");
  }

  const updated = await owner.update(created.id, { value: "Hindi and English" });
  if (updated.value !== "Hindi and English") {
    throw new Error("Tenant-scoped memory update failed.");
  }

  for (const invalidPatch of [
    null,
    undefined,
    [],
    "invalid",
    new Date(),
    Object.assign(Object.create({ value: "inherited" }), {}),
  ] as unknown[]) {
    let rejectedInvalidPatch = false;
    try {
      await owner.update(created.id, invalidPatch as never);
    } catch (error) {
      rejectedInvalidPatch = error instanceof Error &&
        error.message === "Memory update patch must be a plain object.";
    }
    if (!rejectedInvalidPatch) {
      throw new Error("Memory update did not reject a malformed runtime patch before property access.");
    }
  }


  const validationAdapter = new FullPageReadAdapter();
  const validationMemory = new AsyncPersistentMemoryService(
    { organizationId: "org-validation", workspaceId: "workspace-validation", userId: "user-validation" },
    validationAdapter,
  );
  const validationRecord = await validationMemory.remember({
    type: "FACT",
    scope: "USER",
    key: "invalid-confidence-boundary",
    value: "must reject before reading",
    source: "ASYNC_MEMORY_TEST",
  });
  const readsBeforeInvalidConfidence = validationAdapter.getCalls;
  let rejectedInvalidConfidence = false;
  try {
    await validationMemory.update(validationRecord.id, {
      confidence: "UNTRUSTED" as never,
    });
  } catch (error) {
    rejectedInvalidConfidence = error instanceof Error &&
      error.message === "Memory confidence is invalid.";
  }
  if (!rejectedInvalidConfidence ||
      validationAdapter.getCalls !== readsBeforeInvalidConfidence) {
    throw new Error("Async memory update did not reject invalid confidence before reading persistence.");
  }

  for (const invalidQuery of [
    null,
    [],
    { userId: "" },
    { workspaceId: " " },
    { type: "UNKNOWN" },
    { scope: "UNKNOWN" },
    { limit: -1 },
    { limit: 1.5 },
    { limit: Number.NaN },
    { limit: 1001 },
    new Date(),
    Object.assign(Object.create({ type: "FACT" }), { key: "inherited-query" }),
    { unsupported: true },
  ] as unknown[]) {
    let rejectedInvalidQuery = false;
    try {
      await owner.search(invalidQuery as never);
    } catch (error) {
      rejectedInvalidQuery = error instanceof Error && error.message.startsWith("Memory query");
    }
    if (!rejectedInvalidQuery) {
      throw new Error("Async memory search accepted a malformed query or unsafe limit.");
    }
  }

  let rejectedInvalidEnum = false;
  try {
    await owner.remember({
      type: "NOT_A_MEMORY_TYPE" as never,
      scope: "USER",
      key: "invalid-type",
      value: "must not be stored",
      source: "ASYNC_MEMORY_TEST",
    });
  } catch (error) {
    rejectedInvalidEnum = error instanceof Error && error.message.includes("type is invalid");
  }
  if (!rejectedInvalidEnum) throw new Error("Memory accepted an unsupported memory type.");

  let rejectedInvalidExpiry = false;
  try {
    await owner.remember({
      type: "EPISODIC",
      scope: "SESSION",
      key: "invalid-expiry",
      value: "must not be stored",
      source: "ASYNC_MEMORY_TEST",
      expiresAt: "not-a-date",
    });
  } catch (error) {
    rejectedInvalidExpiry = error instanceof Error &&
      error.message.includes("valid timestamp");
  }
  if (!rejectedInvalidExpiry) {
    throw new Error("Memory accepted an invalid expiry timestamp.");
  }

  const expired = await owner.remember({
    type: "EPISODIC",
    scope: "SESSION",
    key: "expired-session",
    value: "must not be recalled",
    source: "ASYNC_MEMORY_TEST",
    expiresAt: "2000-01-01T00:00:00.000Z",
  });
  if (await owner.recall(expired.id) === undefined) {
    throw new Error("Expired memory should remain addressable by ID for explicit cleanup.");
  }
  if ((await owner.search({ key: "expired-session" })).length !== 0) {
    throw new Error("Expired memory appeared in search results.");
  }

  if (!(await owner.forget(expired.id)) || await owner.recall(expired.id)) {
    throw new Error("Tenant-scoped memory deletion failed.");
  }

  const poisonedAdapter = new CrossScopeReadAdapter();
  const guardedMemory = new AsyncPersistentMemoryService(
    { organizationId: "org-guard", workspaceId: "workspace-guard", userId: "user-guard" },
    poisonedAdapter,
  );
  const guardedRecord = await guardedMemory.remember({
    type: "FACT",
    scope: "USER",
    key: "guarded-memory",
    value: "must reject a forged persisted row",
    source: "ASYNC_MEMORY_TEST",
  });
  let rejectedForeignRead = false;
  try {
    await guardedMemory.recall(guardedRecord.id);
  } catch (error) {
    rejectedForeignRead = error instanceof Error &&
      error.message.includes("malformed or cross-scope");
  }
  if (!rejectedForeignRead) {
    throw new Error("Memory recall trusted a cross-scope row returned by its adapter.");
  }
  let rejectedForeignUpdate = false;
  try {
    await guardedMemory.update(guardedRecord.id, { value: "must never be written" });
  } catch (error) {
    rejectedForeignUpdate = error instanceof Error &&
      error.message.includes("malformed or cross-scope");
  }
  if (!rejectedForeignUpdate) {
    throw new Error("Memory update used a cross-scope adapter read before validation.");
  }
  let rejectedForeignSearch = false;
  try {
    await guardedMemory.search();
  } catch (error) {
    rejectedForeignSearch = error instanceof Error &&
      error.message.includes("malformed or cross-scope");
  }
  if (!rejectedForeignSearch) {
    throw new Error("Memory search trusted a cross-scope row returned by its adapter.");
  }

  const fullPageAdapter = new FullPageReadAdapter();
  const legacyAdapter = new Proxy(fullPageAdapter, {
    get(target, property, receiver) {
      if (property === "listPage") return undefined;
      return Reflect.get(target, property, receiver);
    },
  });
  const fullPageMemory = new AsyncPersistentMemoryService(
    { organizationId: "org-page", workspaceId: "workspace-page", userId: "user-page" },
    legacyAdapter,
  );
  await fullPageMemory.remember({
    type: "FACT",
    scope: "USER",
    key: "page-boundary",
    value: "do not silently truncate",
    source: "ASYNC_MEMORY_TEST",
  });
  fullPageAdapter.returnFullPage = true;
  for (const operation of [
    () => fullPageMemory.search(),
    () => fullPageMemory.count(),
  ]) {
    let rejectedPotentialTruncation = false;
    try {
      await operation();
    } catch (error) {
      rejectedPotentialTruncation = error instanceof Error &&
        error.message.includes("MEMORY_RESULT_SET_MAY_BE_TRUNCATED");
    }
    if (!rejectedPotentialTruncation) {
      throw new Error("Persistent memory silently accepted a potentially truncated 500-row result.");
    }
    if (fullPageAdapter.lastRequestedLimit !== 500) {
      throw new Error("Persistent memory did not request the adapter's maximum 500-row page.");
    }
  }
  const readsBeforeZeroLimit = fullPageAdapter.listCalls + fullPageAdapter.pageCalls;
  if ((await fullPageMemory.search({ limit: 0 })).length !== 0) {
    throw new Error("A zero-limit memory search should not fetch or return rows.");
  }
  if (fullPageAdapter.listCalls + fullPageAdapter.pageCalls !== readsBeforeZeroLimit) {
    throw new Error("A zero-limit memory search unexpectedly queried persistent storage.");
  }

  const pagedAdapter = new InMemoryTenantPersistenceAdapter();
  const pagedMemory = new AsyncPersistentMemoryService(
    { organizationId: "org-paged", workspaceId: "workspace-paged", userId: "user-paged" },
    pagedAdapter,
  );
  for (let index = 0; index < 503; index += 1) {
    await pagedMemory.remember({
      type: "FACT", scope: "USER", key: `page-${index}`,
      value: `memory-${index}`, source: "ASYNC_MEMORY_TEST",
    });
  }
  const pagedResults = await pagedMemory.search({ limit: 1000 });
  if (pagedResults.length !== 503 || await pagedMemory.count() !== 503) {
    throw new Error("Keyset memory pagination did not return the complete multi-page dataset.");
  }

  console.log("Async tenant-scoped persistent memory: PASS");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
