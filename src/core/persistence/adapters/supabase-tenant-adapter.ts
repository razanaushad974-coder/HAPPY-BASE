import {
  requireCompleteScope,
  TenantPersistenceError,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
  type TenantRecordQuery,
} from "../async-tenant-repository";
import type { EntityType } from "../types";
import type { TenantScope } from "../../state/types";

type CompleteScope = TenantScope & { userId: string };
type DbResult<T = unknown> = { data: T; error: { code?: string; message?: string } | null };

interface SupabaseQuery extends PromiseLike<DbResult<unknown>> {
  select(columns: string): SupabaseQuery;
  eq(column: string, value: string | number): SupabaseQuery;
  order(column: string, options?: { ascending?: boolean }): SupabaseQuery;
  limit(count: number): SupabaseQuery;
  maybeSingle(): PromiseLike<DbResult<unknown>>;
}

export interface SupabaseTenantPersistenceClient {
  from(table: "happy_tenant_records"): SupabaseQuery;
  rpc(
    name: "happy_create_tenant_record" | "happy_update_tenant_record" | "happy_delete_tenant_record",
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

function completeScope(scope: TenantScope): asserts scope is CompleteScope {
  requireCompleteScope(scope);
}

function validateEntity(entityType: EntityType): void {
  if (!ENTITY_TYPES.has(entityType)) throw new TenantPersistenceError("INVALID_RECORD_DATA");
}

function mapError(error: { code?: string; message?: string } | null): never {
  const code = error?.code;
  if (code === "23505") throw new TenantPersistenceError("RECORD_ALREADY_EXISTS");
  if (code === "40001") throw new TenantPersistenceError("VERSION_CONFLICT");
  if (code === "P0002") throw new TenantPersistenceError("RECORD_NOT_FOUND");
  if (code === "42501") throw new TenantPersistenceError("INVALID_TENANT_SCOPE");
  if (code === "22023") throw new TenantPersistenceError("INVALID_RECORD_DATA");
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
export class SupabaseTenantPersistenceAdapter implements AsyncTenantPersistenceAdapter {
  constructor(private readonly client: SupabaseTenantPersistenceClient) {}

  async get<T>(scope: CompleteScope, entityType: EntityType, id: string): Promise<TenantPersistedRecord<T> | undefined> {
    completeScope(scope);
    validateEntity(entityType);
    const { data, error } = await this.client.from("happy_tenant_records")
      .select("organization_id,workspace_id,user_id,entity_type,record_id,version,data,created_at,updated_at")
      .eq("organization_id", scope.organizationId)
      .eq("workspace_id", scope.workspaceId)
      .eq("user_id", scope.userId)
      .eq("entity_type", entityType)
      .eq("record_id", id)
      .maybeSingle();
    if (error) mapError(error);
    if (data === null || data === undefined) return undefined;
    return mapRow<T>(data, scope);
  }

  async list<T>(scope: CompleteScope, query: TenantRecordQuery = {}): Promise<TenantPersistedRecord<T>[]> {
    completeScope(scope);
    const limit = query.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Tenant record list limit must be between 1 and 500.");
    }
    if (query.entityType) validateEntity(query.entityType);
    let builder = this.client.from("happy_tenant_records")
      .select("organization_id,workspace_id,user_id,entity_type,record_id,version,data,created_at,updated_at")
      .eq("organization_id", scope.organizationId)
      .eq("workspace_id", scope.workspaceId)
      .eq("user_id", scope.userId);
    if (query.entityType) builder = builder.eq("entity_type", query.entityType);
    const { data, error } = await builder.order("updated_at", { ascending: false }).limit(limit);
    if (error) mapError(error);
    if (!Array.isArray(data)) throw new Error("SUPABASE_TENANT_PERSISTENCE_INVALID_LIST");
    return data.map((row) => mapRow<T>(row, scope));
  }

  async create<T>(scope: CompleteScope, entityType: EntityType, id: string, data: T): Promise<TenantPersistedRecord<T>> {
    completeScope(scope);
    validateEntity(entityType);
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

  async update<T>(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number, data: T): Promise<TenantPersistedRecord<T>> {
    completeScope(scope);
    validateEntity(entityType);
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

  async delete(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number): Promise<boolean> {
    completeScope(scope);
    validateEntity(entityType);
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

  async transaction<T>(_scope: CompleteScope, _operation: (transaction: AsyncTenantPersistenceAdapter) => Promise<T>): Promise<T> {
    throw new TenantPersistenceError(
      "PERSISTENCE_NOT_CONNECTED",
      "Supabase PostgREST requests cannot provide a shared transaction across multiple calls.",
    );
  }
}
