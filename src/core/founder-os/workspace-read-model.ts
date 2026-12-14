import type { MissionStatus, TaskStatus } from "../mission/types";

export interface FounderReadModelRow {
  entity_type: string;
  record_id: string;
  data: unknown;
  updated_at: string;
}

export interface FounderMissionSummary {
  id: string;
  goal: string;
  status: MissionStatus;
  progressPercent: number;
  updatedAt: string;
}

export interface FounderWorkspaceMetrics {
  missionCount: number;
  missionsByStatus: Record<MissionStatus, number>;
  taskCount: number;
  tasksByStatus: Record<TaskStatus, number>;
  executionCount: number;
  verificationCount: number;
  evidenceCount: number;
  approvalRecordCount: number;
  recentMissions: FounderMissionSummary[];
  source: "HAPPY_TENANT_RECORDS_RLS";
}

const MISSION_STATUSES: readonly MissionStatus[] = [
  "DRAFT", "PLANNED", "WAITING_APPROVAL", "READY", "RUNNING",
  "VERIFYING", "COMPLETED", "FAILED", "BLOCKED", "CANCELLED",
];
const TASK_STATUSES: readonly TaskStatus[] = [
  "PENDING", "BLOCKED", "READY", "RUNNING", "VERIFYING",
  "COMPLETED", "FAILED", "CANCELLED",
];
const SUPPORTED_ENTITY_TYPES = new Set([
  "USER", "WORKSPACE", "PROJECT", "COMMAND", "MISSION", "TASK",
  "EXECUTION", "VERIFICATION", "VERIFICATION_REQUEST", "EVIDENCE",
  "MEMORY", "APPROVAL", "AUDIT_EVENT",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function emptyCounts<T extends string>(values: readonly T[]): Record<T, number> {
  return Object.fromEntries(values.map((value) => [value, 0])) as Record<T, number>;
}

/**
 * Converts a bounded, RLS-filtered tenant record result into a deliberately
 * small founder read model. Invalid rows fail the whole projection; the
 * dashboard never presents partial or fabricated operational metrics.
 */
export function buildFounderWorkspaceMetrics(
  rows: readonly FounderReadModelRow[],
): FounderWorkspaceMetrics {
  const missionsByStatus = emptyCounts(MISSION_STATUSES);
  const tasksByStatus = emptyCounts(TASK_STATUSES);
  let missionCount = 0;
  let taskCount = 0;
  let executionCount = 0;
  let verificationCount = 0;
  let evidenceCount = 0;
  let approvalRecordCount = 0;
  const recentMissions: FounderMissionSummary[] = [];

  for (const row of rows) {
    if (!SUPPORTED_ENTITY_TYPES.has(row.entity_type) || !row.record_id?.trim() ||
        !isRecord(row.data) || !row.updated_at?.trim()) {
      throw new Error("FOUNDER_READ_MODEL_INVALID_ROW");
    }

    const data = row.data;
    if (data.id !== row.record_id) {
      throw new Error("FOUNDER_READ_MODEL_IDENTITY_MISMATCH");
    }

    switch (row.entity_type) {
      case "MISSION": {
        if (typeof data.status !== "string" ||
            !MISSION_STATUSES.includes(data.status as MissionStatus) ||
            typeof data.goal !== "string" || !data.goal.trim() ||
            typeof data.progressPercent !== "number" ||
            !Number.isFinite(data.progressPercent) ||
            data.progressPercent < 0 || data.progressPercent > 100) {
          throw new Error("FOUNDER_READ_MODEL_INVALID_MISSION");
        }
        missionCount += 1;
        missionsByStatus[data.status as MissionStatus] += 1;
        recentMissions.push({
          id: row.record_id,
          goal: data.goal.trim().slice(0, 160),
          status: data.status as MissionStatus,
          progressPercent: data.progressPercent,
          updatedAt: row.updated_at,
        });
        break;
      }
      case "TASK": {
        if (typeof data.status !== "string" ||
            !TASK_STATUSES.includes(data.status as TaskStatus)) {
          throw new Error("FOUNDER_READ_MODEL_INVALID_TASK");
        }
        taskCount += 1;
        tasksByStatus[data.status as TaskStatus] += 1;
        break;
      }
      case "EXECUTION": executionCount += 1; break;
      case "VERIFICATION": verificationCount += 1; break;
      case "EVIDENCE": evidenceCount += 1; break;
      case "APPROVAL": approvalRecordCount += 1; break;
      // Valid tenant entities outside the dashboard's current metric surface
      // are intentionally ignored, not treated as malformed records.
      case "USER":
      case "WORKSPACE":
      case "PROJECT":
      case "COMMAND":
      case "VERIFICATION_REQUEST":
      case "MEMORY":
      case "AUDIT_EVENT":
        break;
    }
  }

  recentMissions.sort((left, right) =>
    right.updatedAt.localeCompare(left.updatedAt) || left.id.localeCompare(right.id),
  );

  return {
    missionCount,
    missionsByStatus,
    taskCount,
    tasksByStatus,
    executionCount,
    verificationCount,
    evidenceCount,
    approvalRecordCount,
    recentMissions: recentMissions.slice(0, 10),
    source: "HAPPY_TENANT_RECORDS_RLS",
  };
}
