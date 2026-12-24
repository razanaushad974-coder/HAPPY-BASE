import type { TenantScope } from "../state/types";
import type { AsyncTenantPersistenceAdapter } from "../persistence/async-tenant-repository";
import type { Mission, MissionTask } from "./types";

/**
 * Specialized single-RPC persistence boundary for mission graphs.
 * Implementations must make each operation atomic inside PostgreSQL.
 */
export interface AtomicMissionGraphPersistence extends AsyncTenantPersistenceAdapter {
  createMissionGraph(
    scope: TenantScope & { userId: string },
    mission: Mission,
    tasks: readonly MissionTask[],
  ): Promise<void>;

  transitionMissionTask(
    scope: TenantScope & { userId: string },
    input: {
      missionId: string;
      taskId: string;
      expectedMissionVersion: number;
      expectedTaskVersion: number;
      nextMission: Mission;
      nextTask: MissionTask;
      verificationRequestId?: string;
    },
  ): Promise<void>;
}

export function supportsAtomicMissionGraphPersistence(
  value: unknown,
): value is AtomicMissionGraphPersistence {
  if (!value || typeof value !== "object") return false;
  const candidate = value as Partial<AtomicMissionGraphPersistence>;
  return typeof candidate.createMissionGraph === "function" &&
    typeof candidate.transitionMissionTask === "function";
}