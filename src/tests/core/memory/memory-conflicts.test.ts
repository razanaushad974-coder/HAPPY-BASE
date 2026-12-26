import { findMemoryConflicts, findMemoryDuplicates } from "../../../core/memory/conflicts";
import type { HappyMemory } from "../../../core/memory/types";

function memory(
  overrides: Partial<HappyMemory> & Pick<HappyMemory, "id" | "key" | "value">,
): HappyMemory {
  return {
    type: "DECISION",
    scope: "PROJECT",
    userId: "user-1",
    workspaceId: "workspace-1",
    projectId: "project-1",
    confidence: "HIGH",
    source: "MEMORY_CONFLICT_TEST",
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    ...overrides,
  };
}

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function main(): void {
  const conflicts = findMemoryConflicts([
    memory({ id: "old", key: "deployment-target", value: "staging", updatedAt: "2026-12-01T00:00:00.000Z" }),
    memory({ id: "new", key: "Deployment-Target", value: "production", updatedAt: "2026-12-02T00:00:00.000Z" }),
    memory({ id: "same", key: "deployment-target", value: "staging", projectId: "project-2" }),
    memory({ id: "duplicate", key: "deployment-target", value: "staging", updatedAt: "2026-12-03T00:00:00.000Z" }),
    memory({ id: "expired", key: "deployment-target", value: "retired", expiresAt: "2000-01-01T00:00:00.000Z" }),
  ], Date.parse("2026-12-18T00:00:00.000Z"));

  assert(conflicts.length === 1, "Only contradictory memories with the same scoped identity should conflict.");
  assert(conflicts[0].candidates.length === 3, "Conflict should preserve all active candidates, including duplicate values.");
  assert(conflicts[0].candidates[0].id === "duplicate", "Candidates should be ordered newest-first for display only.");
  assert(conflicts[0].candidates.some((candidate) => candidate.id === "old"), "Older conflicting candidate was lost.");
  assert(!conflicts[0].candidates.some((candidate) => candidate.id === "expired"), "Expired memory must not participate.");
  assert(!conflicts.some((conflict) => conflict.projectId === "project-2"), "Different project bindings must not conflict.");
  const tenantSeparatedConflicts = findMemoryConflicts([
    memory({ id: "tenant-a-old", key: "tenant-setting", value: "one", userId: "user-a", workspaceId: "workspace-a" }),
    memory({ id: "tenant-b-new", key: "tenant-setting", value: "two", userId: "user-b", workspaceId: "workspace-b", updatedAt: "2026-12-18T00:00:00.000Z" }),
  ]);
  assert(tenantSeparatedConflicts.length === 0, "Different tenant identities must never be grouped into one conflict.");

  const duplicates = findMemoryDuplicates([
    memory({ id: "copy-a", key: "release-channel", value: "staging" }),
    memory({ id: "copy-b", key: "RELEASE-CHANNEL", value: "staging", updatedAt: "2026-12-02T00:00:00.000Z" }),
    memory({ id: "different-project", key: "release-channel", value: "staging", projectId: "project-2" }),
    memory({ id: "different-value", key: "release-channel", value: "production" }),
    memory({ id: "expired-copy", key: "release-channel", value: "staging", expiresAt: "2000-01-01T00:00:00.000Z" }),
  ], Date.parse("2026-12-18T00:00:00.000Z"));
  assert(duplicates.length === 1, "Only identical scoped memory copies should be reported as duplicates.");
  assert(duplicates[0].memoryIds.join(",") === "copy-a,copy-b", "Duplicate detector must preserve exact matching record IDs.");
  const tenantSeparatedDuplicates = findMemoryDuplicates([
    memory({ id: "user-a-copy", key: "same", value: "same", userId: "user-a", workspaceId: "workspace-a" }),
    memory({ id: "user-b-copy", key: "same", value: "same", userId: "user-b", workspaceId: "workspace-b" }),
  ]);
  assert(tenantSeparatedDuplicates.length === 0, "Different tenant identities must never be grouped as duplicates.");

  const stableOrdering = findMemoryConflicts([
    memory({ id: "invalid-date", key: "sort-key", value: "a", updatedAt: "not-a-date" }),
    memory({ id: "valid-date", key: "sort-key", value: "b", updatedAt: "2026-12-18T00:00:00.000Z" }),
  ]);
  assert(stableOrdering[0].candidates[0].id === "valid-date", "Invalid timestamps must not destabilize candidate ordering.");
  console.log("Scoped memory conflict and duplicate detection: PASS");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
