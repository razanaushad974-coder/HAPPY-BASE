import { randomUUID } from "node:crypto";

import type { TenantScope } from "../state/types";
import {
  AsyncTenantScopedRepository,
  getCompleteScope,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
  TenantPersistenceError,
} from "../persistence/async-tenant-repository";
import type { HappyMemory, CreateMemoryInput, MemoryQuery } from "./types";

/**
 * Tenant-scoped async memory service.
 *
 * This service is deliberately adapter-injected: it does not silently fall
 * back to JSON files or an in-memory provider. Production callers must supply
 * a durable adapter that enforces tenant predicates and atomic CAS writes.
 */
function assertNoMemoryAccessors(value: object, label: string): void {
  let descriptors: PropertyDescriptorMap;
  try {
    descriptors = Object.getOwnPropertyDescriptors(value);
  } catch {
    throw new Error(`${label} must not expose hostile property descriptors.`);
  }
  for (const descriptor of Object.values(descriptors)) {
    if (!Object.prototype.hasOwnProperty.call(descriptor, "value")) {
      throw new Error(`${label} cannot contain accessor properties.`);
    }
  }
}

export class AsyncPersistentMemoryService {
  private readonly repository: AsyncTenantScopedRepository<HappyMemory>;

  constructor(
    scope: TenantScope,
    adapter: AsyncTenantPersistenceAdapter,
  ) {
    const validatedScope = getCompleteScope(scope);
    this.scopeOrganizationId = validatedScope.organizationId;
    this.scopeUserId = validatedScope.userId;
    this.scopeWorkspaceId = validatedScope.workspaceId;
    this.repository = new AsyncTenantScopedRepository<HappyMemory>(
      "MEMORY",
      validatedScope,
      adapter,
    );
  }

  async remember(input: CreateMemoryInput): Promise<HappyMemory> {
    if (!input || typeof input !== "object" || Array.isArray(input) ||
      (Object.getPrototypeOf(input) !== Object.prototype &&
        Object.getPrototypeOf(input) !== null)) {
      throw new Error("Memory input must be a plain object.");
    }
    assertNoMemoryAccessors(input, "Memory input");
    const allowedFields = new Set([
      "type", "scope", "userId", "workspaceId", "projectId", "missionId",
      "taskId", "key", "value", "confidence", "source", "expiresAt",
    ]);
    for (const field of Object.keys(input)) {
      if (!allowedFields.has(field)) {
        throw new Error(`Memory input field is not supported: ${field}.`);
      }
    }
    if (typeof input.key !== "string" || !input.key.trim()) throw new Error("Memory key cannot be empty.");
    if (typeof input.value !== "string" || !input.value.trim()) throw new Error("Memory value cannot be empty.");
    if (typeof input.source !== "string" || !input.source.trim()) throw new Error("Memory source cannot be empty.");
    if (!["FACT", "PREFERENCE", "EPISODIC", "PROJECT", "MISSION", "TASK", "DECISION", "INSTRUCTION"].includes(input.type)) {
      throw new Error("Memory type is invalid.");
    }
    if (!["USER", "WORKSPACE", "PROJECT", "MISSION", "TASK", "SESSION"].includes(input.scope)) {
      throw new Error("Memory scope is invalid.");
    }
    const confidence = input.confidence ?? "MEDIUM";
    if (!["HIGH", "MEDIUM", "LOW"].includes(confidence)) throw new Error("Memory confidence is invalid.");
    for (const [field, value] of [["projectId", input.projectId], ["missionId", input.missionId], ["taskId", input.taskId]] as const) {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        throw new Error(`Memory ${field} must be a non-empty identifier.`);
      }
    }
    this.assertOptionalTimestamp(input.expiresAt);

    const now = new Date().toISOString();
    const memory: HappyMemory = {
      id: `mem_${randomUUID()}`,
      type: input.type,
      scope: input.scope,
      // Tenant identity is always derived from the authenticated repository
      // scope, never from caller-provided memory fields.
      userId: this.repositoryScopeUserId(),
      workspaceId: this.repositoryScopeWorkspaceId(),
      projectId: input.projectId,
      missionId: input.missionId,
      taskId: input.taskId,
      key: input.key.trim(),
      value: input.value.trim(),
      confidence,
      source: input.source.trim(),
      createdAt: now,
      updatedAt: now,
      expiresAt: input.expiresAt,
    };

    const persisted = await this.repository.create(memory.id, memory);
    this.assertPersistedRecord(persisted, memory.id);
    return memory;
  }

  async recall(id: string): Promise<HappyMemory | undefined> {
    const record = await this.repository.get(id);
    if (!record) return undefined;
    this.assertPersistedRecord(record, id);
    return record.data;
  }

  async search(query: MemoryQuery = {}): Promise<HappyMemory[]> {
    this.assertMemoryQuery(query);
    // User/workspace filters can only narrow the already scoped result set.
    if (
      (query.userId && query.userId !== this.repositoryScopeUserId()) ||
      (query.workspaceId && query.workspaceId !== this.repositoryScopeWorkspaceId())
    ) return [];

    if (query.limit === 0) return [];
    const rows = await this.loadCompleteMemoryRows();
    for (const row of rows) this.assertPersistedRecord(row);
    const text = query.text?.trim().toLowerCase();
    const results = rows
      .map((row) => row.data)
      .filter((memory) => {
        if (memory.expiresAt && Date.parse(memory.expiresAt) <= Date.now()) return false;
        if (query.projectId && memory.projectId !== query.projectId) return false;
        if (query.missionId && memory.missionId !== query.missionId) return false;
        if (query.taskId && memory.taskId !== query.taskId) return false;
        if (query.type && memory.type !== query.type) return false;
        if (query.scope && memory.scope !== query.scope) return false;
        if (query.key && memory.key.toLowerCase() !== query.key.toLowerCase()) return false;
        if (text && !memory.key.toLowerCase().includes(text) && !memory.value.toLowerCase().includes(text)) return false;
        return true;
      });

    results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
    return results.slice(0, Math.max(0, query.limit ?? 50));
  }

  async update(
    id: string,
    patch: Partial<Pick<HappyMemory, "value" | "confidence" | "expiresAt">>,
  ): Promise<HappyMemory> {
    // Runtime callers can bypass the TypeScript signature. Validate the
    // container before reading any patch property so null/array payloads fail
    // with a deliberate validation error rather than an incidental TypeError.
    if (!patch || typeof patch !== "object" || Array.isArray(patch) ||
      (Object.getPrototypeOf(patch) !== Object.prototype &&
        Object.getPrototypeOf(patch) !== null)) {
      throw new Error("Memory update patch must be a plain object.");
    }
    assertNoMemoryAccessors(patch, "Memory update patch");
    if (patch.value !== undefined &&
      (typeof patch.value !== "string" || !patch.value.trim())) {
      throw new Error("Memory value cannot be empty.");
    }
    if (patch.confidence !== undefined &&
      !["HIGH", "MEDIUM", "LOW"].includes(patch.confidence)) {
      throw new Error("Memory confidence is invalid.");
    }
    if (patch.expiresAt !== undefined) this.assertOptionalTimestamp(patch.expiresAt);

    // Reject malformed patches before touching persistence. Besides reducing
    // unnecessary reads, this keeps invalid caller input from reaching any
    // adapter boundary.
    const existing = await this.repository.get(id);
    if (!existing) throw new Error(`Memory not found: ${id}`);
    // Validate the read before using its data to construct a write. Checking
    // only the update response would allow a poisoned adapter read to influence
    // a tenant-scoped write before the response is rejected.
    this.assertPersistedRecord(existing, id);

    // Copy only explicitly supported mutable fields. Runtime callers may pass
    // extra keys despite TypeScript's Pick type; never spread those into a
    // persisted memory record (especially tenant or identity fields).
    const updated: HappyMemory = {
      ...existing.data,
      ...(patch.value !== undefined ? { value: patch.value.trim() } : {}),
      ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
      ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
      updatedAt: new Date().toISOString(),
    };
    const persisted = await this.repository.update(id, existing.version, updated);
    this.assertPersistedRecord(persisted, id);
    return updated;
  }

  async forget(id: string): Promise<boolean> {
    const existing = await this.repository.get(id);
    if (!existing) return false;
    this.assertPersistedRecord(existing, id);
    return this.repository.delete(id, existing.version);
  }

  async count(): Promise<number> {
    const rows = await this.loadCompleteMemoryRows();
    for (const row of rows) this.assertPersistedRecord(row);
    return rows.length;
  }

  /**
   * Read every memory page without silently accepting a truncated result.
   * Legacy adapters remain supported only when their capped result is below
   * the cap. A hard ceiling protects a single search/count from unbounded scans.
   */
  private async loadCompleteMemoryRows(): Promise<TenantPersistedRecord<HappyMemory>[]> {
    if (!this.repository.supportsListPages) {
      const rows = await this.repository.list({ limit: 500 });
      if (rows.length >= 500) {
        throw new TenantPersistenceError(
          "INVALID_RECORD_DATA",
          "MEMORY_RESULT_SET_MAY_BE_TRUNCATED: adapter pagination is not connected; refusing an incomplete memory result.",
        );
      }
      return rows;
    }

    const rows: TenantPersistedRecord<HappyMemory>[] = [];
    const seenIds = new Set<string>();
    // Database text collation defines keyset order. Do not compare cursor IDs
    // with JavaScript's UTF-16 ordering; detect repeated cursors instead.
    const seenCursors = new Set<string>();
    let cursor: { entityType: "MEMORY"; recordId: string } | undefined;
    let pages = 0;
    while (true) {
      if (++pages > 200) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_RESULT_SET_EXCEEDS_SAFE_SCAN_LIMIT: maximum 100000 records per operation.");
      }
      const page = await this.repository.listPage({ limit: 500, ...(cursor ? { cursor } : {}) });
      if (page.records.length > 500 || (page.hasMore && page.records.length !== 500)) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_PAGE_CONTRACT_INVALID: page size and hasMore disagree.");
      }
      for (const row of page.records) {
        if (seenIds.has(row.id)) {
          throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_PAGE_CURSOR_DID_NOT_ADVANCE: duplicate record returned.");
        }
        seenIds.add(row.id);
        rows.push(row);
      }
      if (!page.hasMore) {
        if (page.nextCursor !== undefined) throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_PAGE_CONTRACT_INVALID: terminal page included a cursor.");
        return rows;
      }
      const last = page.records[page.records.length - 1];
      if (!last || !page.nextCursor || page.nextCursor.entityType !== last.entityType ||
          page.nextCursor.recordId !== last.id) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_PAGE_CURSOR_DID_NOT_ADVANCE: continuation cursor is invalid.");
      }
      const cursorKey = `${page.nextCursor.entityType}\u0000${page.nextCursor.recordId}`;
      if (seenCursors.has(cursorKey)) {
        throw new TenantPersistenceError("INVALID_RECORD_DATA", "MEMORY_PAGE_CURSOR_DID_NOT_ADVANCE: repeated continuation cursor.");
      }
      seenCursors.add(cursorKey);
      cursor = { entityType: "MEMORY", recordId: page.nextCursor.recordId };
    }
  }

  private assertMemoryQuery(query: MemoryQuery): void {
    if (!query || typeof query !== "object" || Array.isArray(query) ||
      (Object.getPrototypeOf(query) !== Object.prototype &&
        Object.getPrototypeOf(query) !== null)) {
      throw new Error("Memory query must be a plain object.");
    }
    assertNoMemoryAccessors(query, "Memory query");
    const allowedFields = new Set([
      "userId", "workspaceId", "projectId", "missionId", "taskId",
      "type", "scope", "key", "text", "limit",
    ]);
    for (const field of Object.keys(query)) {
      if (!allowedFields.has(field)) {
        throw new Error(`Memory query field is not supported: ${field}.`);
      }
    }
    for (const [field, value] of [
      ["userId", query.userId],
      ["workspaceId", query.workspaceId],
      ["projectId", query.projectId],
      ["missionId", query.missionId],
      ["taskId", query.taskId],
      ["key", query.key],
    ] as const) {
      if (value !== undefined && (typeof value !== "string" || !value.trim())) {
        throw new Error(`Memory query ${field} must be a non-empty string.`);
      }
    }
    if (query.text !== undefined && typeof query.text !== "string") {
      throw new Error("Memory query text must be a string.");
    }
    if (query.type !== undefined &&
      !["FACT", "PREFERENCE", "EPISODIC", "PROJECT", "MISSION", "TASK", "DECISION", "INSTRUCTION"].includes(query.type)) {
      throw new Error("Memory query type is invalid.");
    }
    if (query.scope !== undefined &&
      !["USER", "WORKSPACE", "PROJECT", "MISSION", "TASK", "SESSION"].includes(query.scope)) {
      throw new Error("Memory query scope is invalid.");
    }
    if (query.limit !== undefined &&
      (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 1000)) {
      throw new Error("Memory query limit must be an integer between 0 and 1000.");
    }
  }

  /**
   * Storage adapters are an untrusted boundary: tenant predicates are required
   * at the database, but returned rows are independently checked before their
   * contents are exposed to memory consumers.
   */
  private assertPersistedRecord(
    record: TenantPersistedRecord<HappyMemory>,
    expectedId?: string,
  ): void {
    const memory = record?.data;
    if (
      !record ||
      record.entityType !== "MEMORY" ||
      !Number.isSafeInteger(record.version) || record.version < 1 ||
      !Number.isFinite(Date.parse(record.createdAt)) ||
      !Number.isFinite(Date.parse(record.updatedAt)) ||
      record.organizationId !== this.scopeOrganizationId ||
      record.workspaceId !== this.scopeWorkspaceId ||
      record.userId !== this.scopeUserId ||
      typeof record.id !== "string" || !record.id.trim() ||
      (expectedId !== undefined && record.id !== expectedId) ||
      !memory || typeof memory !== "object" ||
      memory.id !== record.id ||
      !["FACT", "PREFERENCE", "EPISODIC", "PROJECT", "MISSION", "TASK", "DECISION", "INSTRUCTION"].includes(memory.type) ||
      !["USER", "WORKSPACE", "PROJECT", "MISSION", "TASK", "SESSION"].includes(memory.scope) ||
      !["HIGH", "MEDIUM", "LOW"].includes(memory.confidence) ||
      memory.userId !== this.scopeUserId ||
      memory.workspaceId !== this.scopeWorkspaceId ||
      (memory.projectId !== undefined && (typeof memory.projectId !== "string" || !memory.projectId.trim())) ||
      (memory.missionId !== undefined && (typeof memory.missionId !== "string" || !memory.missionId.trim())) ||
      (memory.taskId !== undefined && (typeof memory.taskId !== "string" || !memory.taskId.trim())) ||
      typeof memory.key !== "string" || !memory.key.trim() ||
      typeof memory.value !== "string" || !memory.value.trim() ||
      typeof memory.source !== "string" || !memory.source.trim() ||
      !Number.isFinite(Date.parse(memory.createdAt)) ||
      !Number.isFinite(Date.parse(memory.updatedAt)) ||
      (memory.expiresAt !== undefined && !Number.isFinite(Date.parse(memory.expiresAt)))
    ) {
      throw new TenantPersistenceError(
        "INVALID_RECORD_DATA",
        "Persistent memory adapter returned a malformed or cross-scope record.",
      );
    }
  }

  // These are immutable values captured from the validated repository scope.
  // Kept private so callers cannot override tenant identity.
  private assertOptionalTimestamp(value: string | undefined): void {
    if (value !== undefined &&
      (typeof value !== "string" || !value.trim() || !Number.isFinite(Date.parse(value)))) {
      throw new Error("Memory expiry must be a valid timestamp.");
    }
  }

  private repositoryScopeUserId(): string {
    return this.scopeUserId;
  }

  private repositoryScopeWorkspaceId(): string {
    return this.scopeWorkspaceId;
  }

  private readonly scopeOrganizationId: string;
  private readonly scopeUserId: string;
  private readonly scopeWorkspaceId: string;
}
