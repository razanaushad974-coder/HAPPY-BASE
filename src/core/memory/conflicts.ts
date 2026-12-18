import type { HappyMemory } from "./types";

export interface MemoryConflictCandidate {
  id: string;
  value: string;
  confidence: HappyMemory["confidence"];
  source: string;
  updatedAt: string;
}

export interface MemoryConflict {
  key: string;
  type: HappyMemory["type"];
  scope: HappyMemory["scope"];
  projectId?: string;
  missionId?: string;
  taskId?: string;
  candidates: MemoryConflictCandidate[];
}

/**
 * Detects contradictory active memories without choosing a winner or mutating
 * storage. Identity includes type, scope and entity bindings so unrelated
 * project/mission/task memories never conflict merely because their keys match.
 */
export function findMemoryConflicts(
  memories: readonly HappyMemory[],
  now = Date.now(),
): MemoryConflict[] {
  const groups = new Map<string, HappyMemory[]>();

  for (const memory of memories) {
    if (memory.expiresAt && Date.parse(memory.expiresAt) <= now) continue;

    const identity = JSON.stringify([
      memory.key.trim().toLocaleLowerCase("en"),
      memory.type,
      memory.scope,
      memory.projectId ?? null,
      memory.missionId ?? null,
      memory.taskId ?? null,
    ]);
    const group = groups.get(identity) ?? [];
    group.push(memory);
    groups.set(identity, group);
  }

  const conflicts: MemoryConflict[] = [];
  for (const group of groups.values()) {
    const distinctValues = new Set(
      group.map((memory) => memory.value.trim()),
    );
    if (distinctValues.size < 2) continue;

    const ordered = [...group].sort(
      (a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt),
    );
    const first = ordered[0];
    conflicts.push({
      key: first.key,
      type: first.type,
      scope: first.scope,
      projectId: first.projectId,
      missionId: first.missionId,
      taskId: first.taskId,
      candidates: ordered.map((memory) => ({
        id: memory.id,
        value: memory.value.slice(0, 1200),
        confidence: memory.confidence,
        source: memory.source.slice(0, 120),
        updatedAt: memory.updatedAt,
      })),
    });
  }

  return conflicts;
}
