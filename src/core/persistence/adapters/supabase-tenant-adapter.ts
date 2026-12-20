import {
  getCompleteScope,
  TenantPersistenceError,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
  type TenantRecordQuery,
  type TenantRecordPageQuery,
  type TenantRecordPage,
} from "../async-tenant-repository";
import type { EntityType } from "../types";
import type { TenantScope } from "../../state/types";
import type { Mission, MissionTask } from "../../mission/types";
import type { AtomicMissionGraphPersistence } from "../../mission/atomic-mission-graph-persistence";

type CompleteScope = TenantScope & { userId: string };
type DbResult<T = unknown> = { data: T; error: { code?: string; message?: string } | null };

export interface SupabaseTenantPersistenceClient {
  rpc(
    name: "happy_get_tenant_record" | "happy_list_tenant_records" | "happy_list_tenant_records_page" | "happy_create_tenant_record" | "happy_update_tenant_record" | "happy_delete_tenant_record" | "happy_create_mission_graph" | "happy_transition_mission_task_atomic",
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

function normalizePageQuery(query: TenantRecordPageQuery): TenantRecordPageQuery {
  try {
    if (!query || typeof query !== "object" || Array.isArray(query)) {
      throw new Error("invalid page query");
    }
    const prototype = Object.getPrototypeOf(query);
    if (prototype !== Object.prototype && prototype !== null) throw new Error("invalid page query prototype");
    const descriptors = Object.getOwnPropertyDescriptors(query);
    for (const key of Reflect.ownKeys(descriptors)) {
      if (typeof key !== "string" || !["limit", "entityType", "cursor"].includes(key)) {
        throw new Error("unknown page query property");
      }
      if (!("value" in descriptors[key])) throw new Error("page query accessors are not allowed");
    }
    const rawLimit = descriptors.limit?.value;
    const entityType = descriptors.entityType?.value as EntityType | undefined;
    const cursorValue = descriptors.cursor?.value;
    if (typeof rawLimit !== "number" || !Number.isSafeInteger(rawLimit) || rawLimit < 1 || rawLimit > 500) {
      throw new Error("invalid page size");
    }
    if (entityType !== undefined) validateEntity(entityType);
    let cursor: TenantRecordPageQuery["cursor"];
    if (cursorValue !== undefined) {
      if (!cursorValue || typeof cursorValue !== "object" || Array.isArray(cursorValue)) {
        throw new Error("invalid cursor");
      }
      const cursorPrototype = Object.getPrototypeOf(cursorValue);
      if (cursorPrototype !== Object.prototype && cursorPrototype !== null) throw new Error("invalid cursor prototype");
      const cursorDescriptors = Object.getOwnPropertyDescriptors(cursorValue);
      for (const key of Reflect.ownKeys(cursorDescriptors)) {
        if (typeof key !== "string" || !["entityType", "recordId"].includes(key) ||
            !("value" in cursorDescriptors[key])) {
          throw new Error("invalid cursor properties");
        }
      }
      const cursorEntityType = cursorDescriptors.entityType?.value as EntityType | undefined;
      const recordId = cursorDescriptors.recordId?.value;
      if (!cursorEntityType || !ENTITY_TYPES.has(cursorEntityType) ||
          typeof recordId !== "string" || !recordId.trim() ||
          (entityType !== undefined && cursorEntityType !== entityType)) {
        throw new Error("invalid cursor values");
      }
      cursor = { entityType: cursorEntityType, recordId };
    }
    return { limit: rawLimit, ...(entityType ? { entityType } : {}), ...(cursor ? { cursor } : {}) };
  } catch {
    throw new TenantPersistenceError(
      "INVALID_RECORD_DATA",
      "Tenant record page query must contain only own data properties and a valid bounded cursor.",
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

const OMIT_JSON_VALUE = Symbol("HAPPY_OMIT_JSON_VALUE");

function cloneJsonSafeValue(
  value: unknown,
  seen: WeakSet<object>,
  depth: number,
  arraySlot = false,
): unknown | typeof OMIT_JSON_VALUE {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "undefined" || typeof value === "function" || typeof value === "symbol") {
    return arraySlot ? null : OMIT_JSON_VALUE;
  }
  if (typeof value === "bigint" || typeof value !== "object") {
    throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload contains a non-JSON value.");
  }
  if (depth > 64 || seen.has(value)) {
    throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload is cyclic or too deeply nested.");
  }

  seen.add(value);
  try {
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const ownKeys = Reflect.ownKeys(descriptors);

    if (Array.isArray(value)) {
      const length = descriptors.length;
      if (!length || !("value" in length) || !Number.isSafeInteger(length.value) ||
          length.value < 0 || length.value > 256_000) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence array length is invalid.");
      }
      const result: unknown[] = new Array(length.value);
      for (const key of ownKeys) {
        if (typeof key === "symbol") {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload cannot contain symbol keys.");
        }
        if (key === "length") continue;
        const descriptor = descriptors[key];
        if (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= length.value) {
          if (descriptor.enumerable) {
            throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence arrays cannot contain custom enumerable properties.");
          }
          continue;
        }
        if (!("value" in descriptor)) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload cannot contain accessor properties.");
        }
      }
      for (let index = 0; index < length.value; index += 1) {
        const descriptor = descriptors[String(index)];
        if (!descriptor) {
          result[index] = null;
          continue;
        }
        const item = cloneJsonSafeValue(descriptor.value, seen, depth + 1, true);
        result[index] = item === OMIT_JSON_VALUE ? null : item;
      }
      return result;
    }

    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload objects must be plain objects.");
    }
    const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
    for (const key of ownKeys) {
      if (typeof key === "symbol") {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload cannot contain symbol keys.");
      }
      const descriptor = descriptors[key];
      if (!("value" in descriptor)) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload cannot contain accessor properties.");
      }
      if (!descriptor.enumerable) continue;
      const item = cloneJsonSafeValue(descriptor.value, seen, depth + 1);
      if (item !== OMIT_JSON_VALUE) {
        Object.defineProperty(result, key, {
          value: item,
          enumerable: true,
          configurable: true,
          writable: true,
        });
      }
    }
    return result;
  } catch (error) {
    if (error instanceof TenantPersistenceError) throw error;
    throw new TenantPersistenceError("INVALID_RECORD_DATA", "Persistence payload descriptors could not be inspected safely.");
  } finally {
    seen.delete(value);
  }
}

function serialize<T>(id: string, data: T): string {
  if (typeof id !== "string" || !id.trim() || !data ||
      typeof data !== "object" || Array.isArray(data)) {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
  const safe = cloneJsonSafeValue(data, new WeakSet<object>(), 0);
  if (safe === OMIT_JSON_VALUE) throw new TenantPersistenceError("INVALID_RECORD_DATA");
  const value = JSON.stringify(safe);
  if (value === undefined || value.length > 256_000) {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
  return value;
}

/**
 * Snapshot an untrusted record before inspecting any business fields. This
 * prevents getters or Proxy get traps from running during graph validation.
 */
function snapshotJsonObject<T>(value: unknown, label: string): T {
  try {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("record must be an object");
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      throw new Error("record must be a plain object");
    }
    const safe = cloneJsonSafeValue(value, new WeakSet<object>(), 0);
    if (safe === OMIT_JSON_VALUE || !safe || typeof safe !== "object" || Array.isArray(safe)) {
      throw new Error("record snapshot is invalid");
    }
    const serialized = JSON.stringify(safe);
    if (!serialized || serialized.length > 256_000) throw new Error("record snapshot is too large");
    return JSON.parse(serialized) as T;
  } catch (error) {
    if (error instanceof TenantPersistenceError) throw error;
    throw new TenantPersistenceError("INVALID_RECORD_DATA", `${label} must be a bounded plain JSON object without accessors.`);
  }
}

function snapshotJsonArray<T>(value: unknown, label: string): T[] {
  try {
    if (!Array.isArray(value)) throw new Error("value must be an array");
    const safe = cloneJsonSafeValue(value, new WeakSet<object>(), 0);
    if (!Array.isArray(safe)) throw new Error("array snapshot is invalid");
    const serialized = JSON.stringify(safe);
    if (!serialized || serialized.length > 1_000_000) throw new Error("array snapshot is too large");
    return JSON.parse(serialized) as T[];
  } catch (error) {
    if (error instanceof TenantPersistenceError) throw error;
    throw new TenantPersistenceError("INVALID_RECORD_DATA", `${label} must be a bounded JSON array without accessors.`);
  }
}

/**
 * Authenticated-user Supabase adapter. Reads are constrained by all tenant
 * keys and RLS; mutations use auth.uid()-derived CAS RPCs. It intentionally
 * refuses transaction callbacks because independent PostgREST calls are not
 * a single database transaction.
 */
export class SupabaseTenantPersistenceAdapter implements AsyncTenantPersistenceAdapter, AtomicMissionGraphPersistence {
  constructor(
    private readonly client: SupabaseTenantPersistenceClient,
    private readonly options: { enableKeysetPagination?: boolean } = {},
  ) {}

  get supportsListPages(): boolean {
    return this.options.enableKeysetPagination === true;
  }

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

  async listPage<T>(scopeInput: TenantScope, query: TenantRecordPageQuery): Promise<TenantRecordPage<T>> {
    if (!this.supportsListPages) {
      throw new TenantPersistenceError(
        "PERSISTENCE_NOT_CONNECTED",
        "Tenant keyset pagination is disabled until its reviewed SQL migration is applied.",
      );
    }
    const scope = completeScope(scopeInput);
    const pageQuery = normalizePageQuery(query);
    const { data, error } = await this.client.rpc("happy_list_tenant_records_page", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_entity_type: pageQuery.entityType ?? null,
      p_cursor_entity_type: pageQuery.cursor?.entityType ?? null,
      p_cursor_record_id: pageQuery.cursor?.recordId ?? null,
      p_limit: pageQuery.limit + 1,
    });
    if (error) mapError(error);
    // Use the validated descriptor snapshot, never re-read caller-controlled
    // properties after normalization (a Proxy may expose a throwing get trap).
    if (!Array.isArray(data) || data.length > pageQuery.limit + 1) {
      throw new Error("SUPABASE_TENANT_PERSISTENCE_INVALID_PAGE");
    }
    const selected = data.map((row) => mapRow<T>(row, scope));
    const hasMore = selected.length > pageQuery.limit;
    const records = selected.slice(0, pageQuery.limit);
    const last = records[records.length - 1];
    return {
      records,
      hasMore,
      ...(hasMore && last ? { nextCursor: { entityType: last.entityType, recordId: last.id } } : {}),
    };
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
    const missionSnapshot = snapshotJsonObject<Mission>(mission, "Mission");
    const taskSnapshots = snapshotJsonArray<MissionTask>(tasks, "Mission tasks");
    if (typeof missionSnapshot.id !== "string" || !missionSnapshot.id.trim() ||
        !Array.isArray(missionSnapshot.taskIds) || taskSnapshots.length < 1 || taskSnapshots.length > 1000 ||
        new Set(missionSnapshot.taskIds).size !== missionSnapshot.taskIds.length ||
        missionSnapshot.taskIds.length !== taskSnapshots.length ||
        taskSnapshots.some((task) => !task || task.missionId !== missionSnapshot.id ||
          typeof task.id !== "string" || !task.id.trim()) ||
        new Set(taskSnapshots.map((task) => task.id)).size !== taskSnapshots.length ||
        missionSnapshot.taskIds.some((id) => !taskSnapshots.some((task) => task.id === id))) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Mission and task identifiers do not form one complete graph.");
    }

    const { data, error } = await this.client.rpc("happy_create_mission_graph", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_mission: JSON.parse(serialize(missionSnapshot.id, missionSnapshot)) as Record<string, unknown>,
      p_tasks: taskSnapshots.map((task) => JSON.parse(serialize(task.id, task)) as Record<string, unknown>),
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
    const transition = snapshotJsonObject<{
      missionId: string;
      taskId: string;
      expectedMissionVersion: number;
      expectedTaskVersion: number;
      nextMission: Mission;
      nextTask: MissionTask;
      verificationRequestId?: string;
    }>(input, "Mission transition");
    if (typeof transition.missionId !== "string" || !transition.missionId.trim() ||
        typeof transition.taskId !== "string" || !transition.taskId.trim() ||
        !Number.isSafeInteger(transition.expectedMissionVersion) || transition.expectedMissionVersion < 1 ||
        !Number.isSafeInteger(transition.expectedTaskVersion) || transition.expectedTaskVersion < 1 ||
        !transition.nextMission || transition.nextMission.id !== transition.missionId ||
        !transition.nextTask || transition.nextTask.id !== transition.taskId ||
        transition.nextTask.missionId !== transition.missionId ||
        !Array.isArray(transition.nextMission.taskIds) ||
        !transition.nextMission.taskIds.includes(transition.taskId) ||
        (transition.verificationRequestId !== undefined &&
          (typeof transition.verificationRequestId !== "string" || !transition.verificationRequestId.trim()))) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Mission transition identifiers or expected versions are invalid.");
    }

    const { data, error } = await this.client.rpc("happy_transition_mission_task_atomic", {
      p_organization_id: scope.organizationId,
      p_workspace_id: scope.workspaceId,
      p_mission_id: transition.missionId,
      p_task_id: transition.taskId,
      p_expected_mission_version: transition.expectedMissionVersion,
      p_expected_task_version: transition.expectedTaskVersion,
      p_next_mission: JSON.parse(serialize(transition.missionId, transition.nextMission)) as Record<string, unknown>,
      p_next_task: JSON.parse(serialize(transition.taskId, transition.nextTask)) as Record<string, unknown>,
      p_verification_request_id: transition.verificationRequestId ?? null,
    });
    if (error) mapError(error);

    const result = data as {
      mission?: { version?: number; data?: { id?: string } };
      task?: { version?: number; data?: { id?: string; missionId?: string } };
    } | null;
    if (!result ||
        result.mission?.version !== transition.expectedMissionVersion + 1 ||
        result.mission.data?.id !== transition.missionId ||
        result.task?.version !== transition.expectedTaskVersion + 1 ||
        result.task.data?.id !== transition.taskId ||
        result.task.data.missionId !== transition.missionId) {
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