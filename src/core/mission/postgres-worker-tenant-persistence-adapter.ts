import {
  requireCompleteScope,
  TenantBoundTransactionAdapter,
  TenantPersistenceError,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
  type TenantRecordQuery,
} from "../persistence/async-tenant-repository";
import type { EntityType } from "../persistence/types";
import type { TenantScope } from "../state/types";
import type { PgQueryable } from "../persistence/adapters/postgres-tenant-adapter";
import type { WorkerDatabaseSessionProvider } from "./postgres-worker-database-broker";

type CompleteScope = TenantScope & { userId: string };

interface WorkerTenantRecordRow {
  organization_id: string;
  workspace_id: string;
  user_id: string;
  entity_type: EntityType;
  record_id: string;
  version: number | string;
  data: unknown;
  created_at: string | Date;
  updated_at: string | Date;
}

const ENTITY_TYPES = new Set<EntityType>([
  "USER", "WORKSPACE", "PROJECT", "COMMAND", "MISSION", "TASK", "EXECUTION",
  "VERIFICATION", "VERIFICATION_REQUEST", "EVIDENCE", "MEMORY", "APPROVAL", "AUDIT_EVENT",
]);

function validateScope(scope: TenantScope): asserts scope is CompleteScope {
  requireCompleteScope(scope);
}

function validateIdAndData<T>(id: string, data: T): string {
  if (typeof id !== "string" || !id.trim() || typeof data !== "object" ||
      data === null || Array.isArray(data)) {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
  let serialized: string | undefined;
  try { serialized = JSON.stringify(data); } catch {
    throw new TenantPersistenceError("INVALID_RECORD_DATA");
  }
  if (serialized === undefined) throw new TenantPersistenceError("INVALID_RECORD_DATA");
  return serialized;
}

function validateEntityType(entityType: EntityType): void {
  if (!ENTITY_TYPES.has(entityType)) throw new TenantPersistenceError("INVALID_RECORD_DATA");
}

function mapDatabaseError(error: unknown): never {
  const code = typeof error === "object" && error !== null && "code" in error
    ? String((error as { code: unknown }).code) : "";
  if (code === "23505") throw new TenantPersistenceError("RECORD_ALREADY_EXISTS");
  if (code === "40001") throw new TenantPersistenceError("VERSION_CONFLICT");
  if (code === "P0002") throw new TenantPersistenceError("RECORD_NOT_FOUND");
  if (code === "42501") throw new TenantPersistenceError("INVALID_TENANT_SCOPE");
  if (code === "22023") throw new TenantPersistenceError("INVALID_RECORD_DATA");
  throw error;
}

function mapRecord<T>(row: WorkerTenantRecordRow, scope: CompleteScope): TenantPersistedRecord<T> {
  if (!row || row.organization_id !== scope.organizationId ||
      row.workspace_id !== scope.workspaceId || row.user_id !== scope.userId ||
      !ENTITY_TYPES.has(row.entity_type) || typeof row.record_id !== "string" ||
      !row.record_id.trim()) {
    throw new Error("WORKER_TENANT_PERSISTENCE_INVALID_DATABASE_ROW");
  }
  const version = Number(row.version);
  const createdAt = row.created_at instanceof Date ? row.created_at : new Date(row.created_at);
  const updatedAt = row.updated_at instanceof Date ? row.updated_at : new Date(row.updated_at);
  let data = row.data;
  if (typeof data === "string") {
    try { data = JSON.parse(data) as unknown; } catch {
      throw new Error("WORKER_TENANT_PERSISTENCE_INVALID_DATABASE_ROW");
    }
  }
  if (!Number.isSafeInteger(version) || version < 1 ||
      !Number.isFinite(createdAt.getTime()) || !Number.isFinite(updatedAt.getTime()) ||
      typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error("WORKER_TENANT_PERSISTENCE_INVALID_DATABASE_ROW");
  }
  return Object.freeze({
    id: row.record_id,
    entityType: row.entity_type,
    version,
    createdAt: createdAt.toISOString(),
    updatedAt: updatedAt.toISOString(),
    organizationId: row.organization_id,
    workspaceId: row.workspace_id,
    userId: row.user_id,
    data: data as T,
  });
}

class WorkerTenantTransactionAdapter implements AsyncTenantPersistenceAdapter {
  constructor(
    private readonly scope: CompleteScope,
    private readonly client: PgQueryable,
    private readonly savepointSequence: { value: number } = { value: 0 },
  ) {}

  private assertScope(scope: CompleteScope): void {
    validateScope(scope);
    if (scope.organizationId !== this.scope.organizationId ||
        scope.workspaceId !== this.scope.workspaceId || scope.userId !== this.scope.userId) {
      throw new TenantPersistenceError("INVALID_TENANT_SCOPE");
    }
  }

  async get<T>(scope: CompleteScope, entityType: EntityType, id: string): Promise<TenantPersistedRecord<T> | undefined> {
    this.assertScope(scope);
    validateEntityType(entityType);
    if (typeof id !== "string" || !id.trim()) throw new TenantPersistenceError("INVALID_RECORD_DATA");
    try {
      const result = await this.client.query<WorkerTenantRecordRow>(
        "select (private.happy_worker_get_tenant_record($1,$2,$3,$4,$5)).*",
        [this.scope.organizationId, this.scope.workspaceId, this.scope.userId, entityType, id],
      );
      const row = result.rows[0];
      if (!row || !row.record_id) return undefined;
      return mapRecord<T>(row, this.scope);
    } catch (error) { return mapDatabaseError(error); }
  }

  async list<T>(scope: CompleteScope, query: TenantRecordQuery = {}): Promise<TenantPersistedRecord<T>[]> {
    this.assertScope(scope);
    const limit = query.limit ?? 100;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 500) {
      throw new TenantPersistenceError("INVALID_RECORD_DATA", "Tenant record list limit must be between 1 and 500.");
    }
    if (query.entityType !== undefined) validateEntityType(query.entityType);
    try {
      const result = await this.client.query<WorkerTenantRecordRow>(
        "select * from private.happy_worker_list_tenant_records($1,$2,$3,$4,$5)",
        [this.scope.organizationId, this.scope.workspaceId, this.scope.userId, query.entityType ?? null, limit],
      );
      return result.rows.map((row) => mapRecord<T>(row, this.scope));
    } catch (error) { return mapDatabaseError(error); }
  }

  async create<T>(scope: CompleteScope, entityType: EntityType, id: string, data: T): Promise<TenantPersistedRecord<T>> {
    this.assertScope(scope);
    validateEntityType(entityType);
    const serialized = validateIdAndData(id, data);
    try {
      const result = await this.client.query<WorkerTenantRecordRow>(
        "select * from private.happy_worker_create_tenant_record($1,$2,$3,$4,$5,$6::jsonb)",
        [this.scope.organizationId, this.scope.workspaceId, this.scope.userId, entityType, id, serialized],
      );
      if (!result.rows[0]) throw new Error("WORKER_TENANT_PERSISTENCE_EMPTY_CREATE_RESULT");
      return mapRecord<T>(result.rows[0], this.scope);
    } catch (error) { return mapDatabaseError(error); }
  }

  async update<T>(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number, data: T): Promise<TenantPersistedRecord<T>> {
    this.assertScope(scope);
    validateEntityType(entityType);
    const serialized = validateIdAndData(id, data);
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new TenantPersistenceError("VERSION_CONFLICT");
    }
    try {
      const result = await this.client.query<WorkerTenantRecordRow>(
        "select * from private.happy_worker_update_tenant_record($1,$2,$3,$4,$5,$6,$7::jsonb)",
        [this.scope.organizationId, this.scope.workspaceId, this.scope.userId, entityType, id, expectedVersion, serialized],
      );
      if (!result.rows[0]) throw new Error("WORKER_TENANT_PERSISTENCE_EMPTY_UPDATE_RESULT");
      return mapRecord<T>(result.rows[0], this.scope);
    } catch (error) { return mapDatabaseError(error); }
  }

  async delete(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number): Promise<boolean> {
    this.assertScope(scope);
    validateEntityType(entityType);
    if (typeof id !== "string" || !id.trim()) throw new TenantPersistenceError("INVALID_RECORD_DATA");
    if (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new TenantPersistenceError("VERSION_CONFLICT");
    }
    try {
      const result = await this.client.query<{ deleted: boolean }>(
        "select private.happy_worker_delete_tenant_record($1,$2,$3,$4,$5,$6) as deleted",
        [this.scope.organizationId, this.scope.workspaceId, this.scope.userId, entityType, id, expectedVersion],
      );
      if (typeof result.rows[0]?.deleted !== "boolean") {
        throw new Error("WORKER_TENANT_PERSISTENCE_INVALID_DELETE_RESULT");
      }
      return result.rows[0].deleted;
    } catch (error) { return mapDatabaseError(error); }
  }

  async transaction<T>(scope: CompleteScope, operation: (transaction: AsyncTenantPersistenceAdapter) => Promise<T>): Promise<T> {
    this.assertScope(scope);
    if (typeof operation !== "function") throw new TypeError("Worker tenant transaction callback is required.");
    const savepoint = `happy_worker_nested_${++this.savepointSequence.value}`;
    await this.client.query(`SAVEPOINT ${savepoint}`);
    try {
      const result = await operation(new TenantBoundTransactionAdapter(
        this.scope,
        new WorkerTenantTransactionAdapter(this.scope, this.client, this.savepointSequence),
      ));
      await this.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      return result;
    } catch (error) {
      try {
        await this.client.query(`ROLLBACK TO SAVEPOINT ${savepoint}`);
        await this.client.query(`RELEASE SAVEPOINT ${savepoint}`);
      } catch { /* Preserve the original failure; outer transaction will roll back. */ }
      throw error;
    }
  }
}

/**
 * Worker-only implementation of AsyncTenantPersistenceAdapter. Every operation
 * calls one of the five fixed SECURITY DEFINER RPCs; it never reads the tenant
 * table directly and never fabricates an authenticated-user JWT. The injected
 * session provider must establish the dedicated PostgreSQL worker LOGIN.
 */
export class PostgresWorkerTenantPersistenceAdapter implements AsyncTenantPersistenceAdapter {
  constructor(private readonly sessions: WorkerDatabaseSessionProvider) {}

  async get<T>(scope: CompleteScope, entityType: EntityType, id: string): Promise<TenantPersistedRecord<T> | undefined> {
    validateScope(scope);
    return this.sessions.withTransaction((client) =>
      new WorkerTenantTransactionAdapter(scope, client).get(scope, entityType, id));
  }

  async list<T>(scope: CompleteScope, query: TenantRecordQuery = {}): Promise<TenantPersistedRecord<T>[]> {
    validateScope(scope);
    return this.sessions.withTransaction((client) =>
      new WorkerTenantTransactionAdapter(scope, client).list<T>(scope, query));
  }

  async create<T>(scope: CompleteScope, entityType: EntityType, id: string, data: T): Promise<TenantPersistedRecord<T>> {
    validateScope(scope);
    return this.sessions.withTransaction((client) =>
      new WorkerTenantTransactionAdapter(scope, client).create(scope, entityType, id, data));
  }

  async update<T>(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number, data: T): Promise<TenantPersistedRecord<T>> {
    validateScope(scope);
    return this.sessions.withTransaction((client) =>
      new WorkerTenantTransactionAdapter(scope, client).update(scope, entityType, id, expectedVersion, data));
  }

  async delete(scope: CompleteScope, entityType: EntityType, id: string, expectedVersion: number): Promise<boolean> {
    validateScope(scope);
    return this.sessions.withTransaction((client) =>
      new WorkerTenantTransactionAdapter(scope, client).delete(scope, entityType, id, expectedVersion));
  }

  async transaction<T>(scope: CompleteScope, operation: (transaction: AsyncTenantPersistenceAdapter) => Promise<T>): Promise<T> {
    validateScope(scope);
    if (typeof operation !== "function") throw new TypeError("Worker tenant transaction callback is required.");
    return this.sessions.withTransaction(async (client) => operation(
      new TenantBoundTransactionAdapter(scope, new WorkerTenantTransactionAdapter(scope, client)),
    ));
  }
}
