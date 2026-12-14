import { AsyncPersistentMemoryService } from "../../../core/memory/async-persistent-service";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";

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

  const updated = await owner.update(created.id, { value: "Hindi and English" });
  if (updated.value !== "Hindi and English") {
    throw new Error("Tenant-scoped memory update failed.");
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

  console.log("Async tenant-scoped persistent memory: PASS");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
