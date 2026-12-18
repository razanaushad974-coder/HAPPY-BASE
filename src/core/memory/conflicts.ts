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
  userId?: string;
  workspaceId?: string;
  projectId?: string;
  missionId?: string;
  taskId?: string;
  candidates: MemoryConflictCandidate[];
}

/**
 * Detect contradictory active memories without choosing a winner or mutating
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
      memory.userId ?? null,
      memory.workspaceId ?? null,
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
    const distinctValues = new Set(group.map((memory) => memory.value.trim()));
    if (distinctValues.size < 2) continue;

    const ordered = [...group].sort((a, b) => {
      const aTime = Date.parse(a.updatedAt);
      const bTime = Date.parse(b.updatedAt);
      const safeATime = Number.isFinite(aTime) ? aTime : 0;
      const safeBTime = Number.isFinite(bTime) ? bTime : 0;
      return safeBTime - safeATime || a.id.localeCompare(b.id);
    });
    const first = ordered[0];
    conflicts.push({
      key: first.key,
      type: first.type,
      scope: first.scope,
      userId: first.userId,
      workspaceId: first.workspaceId,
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


export interface MemoryDuplicate {
  key: string;
  type: HappyMemory["type"];
  scope: HappyMemory["scope"];
  userId?: string;
  workspaceId?: string;
  projectId?: string;
  missionId?: string;
  taskId?: string;
  value: string;
  memoryIds: string[];
}

/**
 * Identifies repeated copies of the same scoped fact. Duplicates are not
 * treated as independent corroboration and are never deleted automatically.
 */
export function findMemoryDuplicates(
  memories: readonly HappyMemory[],
  now = Date.now(),
): MemoryDuplicate[] {
  const groups = new Map<string, HappyMemory[]>();

  for (const memory of memories) {
    if (memory.expiresAt && Date.parse(memory.expiresAt) <= now) continue;
    const identity = JSON.stringify([
      memory.key.trim().toLocaleLowerCase("en"),
      memory.type,
      memory.scope,
      memory.userId ?? null,
      memory.workspaceId ?? null,
      memory.projectId ?? null,
      memory.missionId ?? null,
      memory.taskId ?? null,
      memory.value.trim(),
    ]);
    const group = groups.get(identity) ?? [];
    group.push(memory);
    groups.set(identity, group);
  }

  const duplicates: MemoryDuplicate[] = [];
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const first = group[0];
    duplicates.push({
      key: first.key,
      type: first.type,
      scope: first.scope,
      userId: first.userId,
      workspaceId: first.workspaceId,
      projectId: first.projectId,
      missionId: first.missionId,
      taskId: first.taskId,
      value: first.value.slice(0, 1200),
      memoryIds: group.map((memory) => memory.id),
    });
  }
  return duplicates;
}
