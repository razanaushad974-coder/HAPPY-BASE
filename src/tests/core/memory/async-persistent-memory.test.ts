import { AsyncPersistentMemoryService } from "../../../core/memory/async-persistent-service";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";
import type { TenantScope } from "../../../core/state/types";
import type { EntityType } from "../../../core/persistence/types";
import type {
  TenantPersistedRecord,
  TenantRecordQuery,
} from "../../../core/persistence/async-tenant-repository";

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
}

async function main(): Promise<void> {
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

  console.log("Async tenant-scoped persistent memory: PASS");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
