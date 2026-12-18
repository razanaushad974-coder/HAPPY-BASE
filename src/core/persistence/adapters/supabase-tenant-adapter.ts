import {
  getCompleteScope,
  TenantPersistenceError,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
  type TenantRecordQuery,
} from "../async-tenant-repository";
import type { EntityType } from "../types";
import type { TenantScope } from "../../state/types";
import type { Mission, MissionTask } from "../../mission/types";
import type { AtomicMissionGraphPersistence } from "../../mission/atomic-mission-graph-persistence";

type CompleteScope = TenantScope & { userId: string };
type DbResult<T = unknown> = { data: T; error: { code?: string; message?: string } | null };

export interface SupabaseTenantPersistenceClient {
  rpc(
    name: "happy_get_tenant_record" | "happy_list_tenant_records" | "happy_create_tenant_record" | "happy_update_tenant_record" | "happy_delete_tenant_record" | "happy_create_mission_graph" | "happy_transition_mission_task_atomic",
    args: Record<string, unknown>,
  ): PromiseLike<DbResult<unknown>>;
}

interface TenantRecordRow {
  organization_id: string;
  workspace_id: string;
  user_id: string;
  entity_type: EntityType;
  record_id: string;
  version: number | string;
  data: unknown;
  created_at: string;
  updated_at: string;
}

const ENTITY_TYPES = new Set<EntityType>([
  "USER", "WORKSPACE", "PROJECT", "COMMAND", "MISSION", "TASK", "EXECUTION",
  "VERIFICATION", "VERIFICATION_REQUEST", "EVIDENCE", "MEMORY", "APPROVAL", "AUDIT_EVENT",
]);

function completeScope(scope: TenantScope): CompleteScope {
  return getCompleteScope(scope);
}

function validateEntity(entityType: EntityType): void {
  if (!ENTITY_TYPES.has(entityType)) throw new TenantPersistenceError("INVALID_RECORD_DATA");
}

function validateGenericMutationEntity(entityType: EntityType): void {
  validateEntity(entityType);
  if (entityType === "MISSION" || entityType === "TASK") {
    throw new TenantPersistenceError(
      "INVALID_RECORD_DATA",
      "MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC",
    );
  }
}

function mapError(error: { code?: string; message?: string } | null): never {
  const code = error?.code;
  if (code === "23505") throw new TenantPersistenceError("RECORD_ALREADY_EXISTS");
  if (code === "40001") throw new TenantPersistenceError("VERSION_CONFLICT");
  if (code === "P0002") throw new TenantPersistenceError("RECORD_NOT_FOUND");
  if (code === "42501") throw new TenantPersistenceError("INVALID_TENANT_SCOPE");
  if (code === "22023" || code === "55000") throw new TenantPersistenceError("INVALID_RECORD_DATA");
  if (code === "PERSISTENCE_NOT_CONNECTED") throw new TenantPersistenceError("PERSISTENCE_NOT_CONNECTED");
  throw new Error(error?.message || "SUPABASE_TENANT_PERSISTENCE_FAILED");
}

function mapRow<T>(value: unknown, scope: CompleteScope): TenantPersistedRecord<T> {
  const row = (Array.isArray(value) ? value[0] : value) as TenantRecordRow | null;
  if (!row || row.organization_id !== scope.organizationId ||
      row.workspace_id !== scope.workspaceId || row.user_id !== scope.userId ||
      !ENTITY_TYPES.has(row.entity_type) || typeof row.record_id !== "string" ||
      !row.record_id.trim() || !Number.isSafeInteger(Number(row.version)) ||
      Number(row.version) < 1 || !row.data || typeof row.data !== "object" ||
      Array.isArray(row.data) || !Number.isFinite(Date.parse(row.created_at)) ||
      !Number.isFinite(Date.parse(row.updated_at))) {
    throw new Error("SUPABASE_TENANT_PERSISTENCE_INVALID_ROW");
  }
  return {
    id: row.record_id,
    entityType: row.entity_type,
    version: Number(row.version),
    createdAt: new Date(row.created_at).toISOString(),
    updatedAt: new Date(row.updated_at).toISOString(),
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    data: row.data as T,
  };
}

function serialize<T>(id: string, data: T): string {
  if (typeof id !== "string" || !id.trim() || !data ||
      typeof data !== "object" || Array.isArray(data)) {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
  try {
    const value = JSON.stringify(data);
    if (value === undefined || value.length > 256_000) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA");
    }
    return value;
  } catch {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
}

/**
 * Authenticated-user Supabase adapter. Reads are constrained by all tenant
 * keys and RLS; mutations use auth.uid()-derived CAS RPCs. It intentionally
 * refuses transaction callbacks because independent PostgREST calls are not
 * a single database transaction.
 */
export class SupabaseTenantPersistenceAdapter implements AsyncTenantPersistenceAdapter, AtomicMissionGraphPersistence {
  constructor(private readonly client: SupabaseTenantPersistenceClient) {}

  async get<T>(scopeInput: TenantScope, entityType: EntityType, id: string): Promise<TenantPersistedRecord<T> | undefined> {
    const scope = completeScope(scopeInput);
    validateEntity(entityType);
    if (typeof id !== "string" || !id.trim()) throw new TenantPersistenceError("INVALID_RECORD_DATA");
    const { data, error } = await this.client.rpc("happy_get_tenant_record", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: entityType,
      p_record_id: id,
    });
    if (error) mapError(error);
    if (data === null || data === undefined) return undefined;
    return mapRow<T>(data, scope);
  }

  async list<T>(scopeInput: TenantScope, query: TenantRecordQuery = {}): Promise<TenantPersistedRecord<T>[]> {
    const scope = completeScope(scopeInput);
    const limit = query.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Tenant record list limit must be between 1 and 500.");
    }
    if (query.entityType) validateEntity(query.entityType);
    const { data, error } = await this.client.rpc("happy_list_tenant_records", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: query.entityType ?? null,
      p_limit: limit,
    });
    if (error) mapError(error);
    if (!Array.isArray(data)) throw new Error("SUPABASE_TENANT_PERSISTENCE_INVALID_LIST");
    return data.map((row) => mapRow<T>(row, scope));
  }

  async create<T>(scopeInput: TenantScope, entityType: EntityType, id: string, data: T): Promise<TenantPersistedRecord<T>> {
    const scope = completeScope(scopeInput);
    validateGenericMutationEntity(entityType);
    const serialized = serialize(id, data);
    const { data: row, error } = await this.client.rpc("happy_create_tenant_record", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: entityType,
      p_record_id: id,
      p_data: JSON.parse(serialized) as Record<string, unknown>,
    });
    if (error) mapError(error);
    return mapRow<T>(row, scope);
  }

  async update<T>(scopeInput: TenantScope, entityType: EntityType, id: string, expectedVersion: number, data: T): Promise<TenantPersistedRecord<T>> {
    const scope = completeScope(scopeInput);
    validateGenericMutationEntity(entityType);
    const serialized = serialize(id, data);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TenantPersistenceError("VERSION_CONFLICT");
    const { data: row, error } = await this.client.rpc("happy_update_tenant_record", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: entityType,
      p_record_id: id,
      p_expected_version: expectedVersion,
      p_data: JSON.parse(serialized) as Record<string, unknown>,
    });
    if (error) mapError(error);
    return mapRow<T>(row, scope);
  }

  async delete(scopeInput: TenantScope, entityType: EntityType, id: string, expectedVersion: number): Promise<boolean> {
    const scope = completeScope(scopeInput);
    validateGenericMutationEntity(entityType);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) throw new TenantPersistenceError("VERSION_CONFLICT");
    const { data, error } = await this.client.rpc("happy_delete_tenant_record", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: entityType,
      p_record_id: id,
      p_expected_version: expectedVersion,
    });
    if (error) mapError(error);
    if (typeof data !== "boolean") throw new Error("SUPABASE_TENANT_PERSISTENCE_INVALID_DELETE_RESULT");
    return data;
  }

  async createMissionGraph(
    scopeInput: TenantScope,
    mission: Mission,
    tasks: readonly MissionTask[],
  ): Promise<void> {
    const scope = completeScope(scopeInput);
    if (!mission || typeof mission.id !== "string" || !mission.id.trim() ||
        !Array.isArray(mission.taskIds) || tasks.length < 1 || tasks.length > 1000 ||
        new Set(mission.taskIds).size !== mission.taskIds.length ||
        mission.taskIds.length !== tasks.length ||
        tasks.some((task) => !task || task.missionId !== mission.id ||
          typeof task.id !== "string" || !task.id.trim()) ||
        new Set(tasks.map((task) => task.id)).size !== tasks.length ||
        mission.taskIds.some((id) => !tasks.some((task) => task.id === id))) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Mission and task identifiers do not form one complete graph.");
    }

    const { data, error } = await this.client.rpc("happy_create_mission_graph", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_mission: JSON.parse(serialize(mission.id, mission)) as Record<string, unknown>,
      p_tasks: tasks.map((task) => JSON.parse(serialize(task.id, task)) as Record<string, unknown>),
    });
    if (error) mapError(error);

    const result = data as { mission?: { organization_id?: string; workspace_id?: string; user_id?: string; record_id?: string; version?: number }; task_count?: number } | null;
    if (!result || result.mission?.organization_id !== scope.organizationId ||
        result.mission.workspace_id !== scope.workspaceId ||
        result.mission.user_id !== scope.userId ||
        result.mission.record_id !== mission.id ||
        result.mission.version !== 1 ||
        result.task_count !== tasks.length) {
      throw new Error("SUPABASE_ATOMIC_MISSION_GRAPH_INVALID_RESULT");
    }
  }

  async transitionMissionTask(
    scopeInput: TenantScope,
    input: {
      missionId: string;
      taskId: string;
      expectedMissionVersion: number;
      expectedTaskVersion: number;
      nextMission: Mission;
      nextTask: MissionTask;
      verificationRequestId?: string;
    },
  ): Promise<void> {
    const scope = completeScope(scopeInput);
    if (!input.missionId.trim() || !input.taskId.trim() ||
        !Number.isSafeInteger(input.expectedMissionVersion) || input.expectedMissionVersion < 1 ||
        !Number.isSafeInteger(input.expectedTaskVersion) || input.expectedTaskVersion < 1 ||
        input.nextMission.id !== input.missionId ||
        input.nextTask.id !== input.taskId ||
        input.nextTask.missionId !== input.missionId ||
        !input.nextMission.taskIds.includes(input.taskId)) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Mission transition identifiers or expected versions are invalid.");
    }

    const { data, error } = await this.client.rpc("happy_transition_mission_task_atomic", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_mission_id: input.missionId,
      p_task_id: input.taskId,
      p_expected_mission_version: input.expectedMissionVersion,
      p_expected_task_version: input.expectedTaskVersion,
      p_next_mission: JSON.parse(serialize(input.missionId, input.nextMission)) as Record<string, unknown>,
      p_next_task: JSON.parse(serialize(input.taskId, input.nextTask)) as Record<string, unknown>,
      p_verification_request_id: input.verificationRequestId ?? null,
    });
    if (error) mapError(error);

    const result = data as {
      mission?: { version?: number; data?: { id?: string } };
      task?: { version?: number; data?: { id?: string; missionId?: string } };
    } | null;
    if (!result ||
        result.mission?.version !== input.expectedMissionVersion + 1 ||
        result.mission.data?.id !== input.missionId ||
        result.task?.version !== input.expectedTaskVersion + 1 ||
        result.task.data?.id !== input.taskId ||
        result.task.data.missionId !== input.missionId) {
      throw new Error("SUPABASE_ATOMIC_MISSION_TRANSITION_INVALID_RESULT");
    }
  }

  async transaction<T>(_scopeInput: TenantScope, _operation: (transaction: AsyncTenantPersistenceAdapter) => Promise<T>): Promise<T> {
    throw new TenantPersistenceError(
      "PERSISTENCE_NOT_CONNECTED",
      "Supabase PostgREST requests cannot provide a shared transaction across multiple calls.",
    );
  }
}