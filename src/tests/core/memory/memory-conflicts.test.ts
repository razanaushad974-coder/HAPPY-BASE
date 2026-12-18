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

  const duplicates = findMemoryDuplicates([
    memory({ id: "copy-a", key: "release-channel", value: "staging" }),
    memory({ id: "copy-b", key: "RELEASE-CHANNEL", value: "staging", updatedAt: "2026-12-02T00:00:00.000Z" }),
    memory({ id: "different-project", key: "release-channel", value: "staging", projectId: "project-2" }),
    memory({ id: "different-value", key: "release-channel", value: "production" }),
    memory({ id: "expired-copy", key: "release-channel", value: "staging", expiresAt: "2000-01-01T00:00:00.000Z" }),
  ], Date.parse("2026-12-18T00:00:00.000Z"));
  assert(duplicates.length === 1, "Only identical scoped memory copies should be reported as duplicates.");
  assert(duplicates[0].memoryIds.join(",") === "copy-a,copy-b", "Duplicate detector must preserve exact matching record IDs.");
  console.log("Scoped memory conflict and duplicate detection: PASS");
}

try {
  main();
} catch (error) {
  console.error(error);
  process.exitCode = 1;
}
