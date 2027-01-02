import type {
    CreateMemoryInput,
    HappyMemory,
    MemoryQuery,
} from "./types";

import {
    JsonFileStateAdapter,
} from "../persistence/adapters/json-file-adapter";

import {
    PersistenceService,
} from "../persistence/service";

import {
    createHappyStateStore,
} from "../state/factory";

const MEMORY_TYPES = [
    "FACT", "PREFERENCE", "EPISODIC", "PROJECT",
    "MISSION", "TASK", "DECISION", "INSTRUCTION",
] as const;
const MEMORY_SCOPES = [
    "USER", "WORKSPACE", "PROJECT", "MISSION", "TASK", "SESSION",
] as const;
const MEMORY_CONFIDENCE = ["HIGH", "MEDIUM", "LOW"] as const;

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

export class PersistentMemoryService {
    private readonly persistence: PersistenceService;

    constructor(
        private readonly organizationId: string,
        private readonly workspaceId: string,
        private readonly userId?: string,
        persistenceFile = ".happy-state/memory-state.json",
        sharedPersistence?: PersistenceService,
    ) {
        this.persistence =
            sharedPersistence ??
            new PersistenceService(
                new JsonFileStateAdapter(persistenceFile),
            );
    }

    private repository() {
        return createHappyStateStore(
            this.persistence,
            this.organizationId,
            this.workspaceId,
            this.userId,
        ).memory<HappyMemory>();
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
        if (typeof input.key !== "string" || !input.key.trim()) {
            throw new Error("Memory key cannot be empty.");
        }
        if (typeof input.value !== "string" || !input.value.trim()) {
            throw new Error("Memory value cannot be empty.");
        }
        if (typeof input.source !== "string" || !input.source.trim()) {
            throw new Error("Memory source cannot be empty.");
        }
        if (!(MEMORY_TYPES as readonly string[]).includes(input.type)) {
            throw new Error("Memory type is invalid.");
        }
        if (!(MEMORY_SCOPES as readonly string[]).includes(input.scope)) {
            throw new Error("Memory scope is invalid.");
        }
        const confidence = input.confidence ?? "MEDIUM";
        if (!(MEMORY_CONFIDENCE as readonly string[]).includes(confidence)) {
            throw new Error("Memory confidence is invalid.");
        }
        this.assertOptionalTimestamp(input.expiresAt);
        for (const [field, value] of [
            ["projectId", input.projectId],
            ["missionId", input.missionId],
            ["taskId", input.taskId],
        ] as const) {
            if (value !== undefined && (typeof value !== "string" || !value.trim())) {
                throw new Error(`Memory ${field} must be a non-empty identifier.`);
            }
        }

        const now = new Date().toISOString();
        const memory: HappyMemory = {
            id: `mem_${crypto.randomUUID()}`,
            type: input.type,
            scope: input.scope,
            // The authenticated service scope, not request payload fields,
            // owns the memory's user/workspace identity.
            userId: this.userId,
            workspaceId: this.workspaceId,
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

        await this.repository().create(memory.id, memory, this.userId);
        return memory;
    }

    async recall(id: string): Promise<HappyMemory | undefined> {
        const record = await this.repository().get(id);
        if (!record) return undefined;
        this.assertMemoryScope(record.data, id);
        return record.data;
    }

    async search(query: MemoryQuery = {}): Promise<HappyMemory[]> {
        this.assertMemoryQuery(query);
        if (
            (query.userId !== undefined && query.userId !== this.userId) ||
            (query.workspaceId !== undefined && query.workspaceId !== this.workspaceId)
        ) return [];

        // Keep local and async memory semantics aligned: a zero-result request
        // must not touch the persistence adapter or read the complete store.
        if (query.limit === 0) return [];

        const records = await this.repository().list();
        for (const record of records) this.assertMemoryScope(record.data, record.id);
        const text = query.text?.trim().toLowerCase();

        const results = records
            .map((record) => record.data)
            .filter((memory) => {
                if (memory.expiresAt && Date.parse(memory.expiresAt) <= Date.now()) return false;
                if (query.projectId && memory.projectId !== query.projectId) return false;
                if (query.missionId && memory.missionId !== query.missionId) return false;
                if (query.taskId && memory.taskId !== query.taskId) return false;
                if (query.type && memory.type !== query.type) return false;
                if (query.scope && memory.scope !== query.scope) return false;
                if (query.key && memory.key.toLowerCase() !== query.key.toLowerCase()) return false;
                if (text && !memory.key.toLowerCase().includes(text) &&
                    !memory.value.toLowerCase().includes(text)) return false;
                return true;
            });

        results.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
        return results.slice(0, Math.max(0, query.limit ?? 50));
    }

    async update(
        id: string,
        patch: Partial<Pick<HappyMemory, "value" | "confidence" | "expiresAt">>,
    ): Promise<HappyMemory> {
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
            !(MEMORY_CONFIDENCE as readonly string[]).includes(patch.confidence)) {
            throw new Error("Memory confidence is invalid.");
        }
        if (patch.expiresAt !== undefined) this.assertOptionalTimestamp(patch.expiresAt);

        const existing = await this.recall(id);
        if (!existing) throw new Error(`Memory not found: ${id}`);

        // Whitelist mutable fields; never spread runtime-supplied identity,
        // tenant, scope, type, or relationship fields into persisted data.
        const updated: HappyMemory = {
            ...existing,
            ...(patch.value !== undefined ? { value: patch.value.trim() } : {}),
            ...(patch.confidence !== undefined ? { confidence: patch.confidence } : {}),
            ...(patch.expiresAt !== undefined ? { expiresAt: patch.expiresAt } : {}),
            updatedAt: new Date().toISOString(),
        };

        await this.repository().update(id, updated);
        this.assertMemoryScope(updated, id);
        return updated;
    }

    async forget(id: string): Promise<boolean> {
        const existing = await this.recall(id);
        if (!existing) return false;
        return this.repository().delete(id);
    }

    async count(): Promise<number> {
        const records = await this.repository().list();
        for (const record of records) this.assertMemoryScope(record.data, record.id);
        return records.length;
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
        if (query.type !== undefined && !(MEMORY_TYPES as readonly string[]).includes(query.type)) {
            throw new Error("Memory query type is invalid.");
        }
        if (query.scope !== undefined && !(MEMORY_SCOPES as readonly string[]).includes(query.scope)) {
            throw new Error("Memory query scope is invalid.");
        }
        if (query.limit !== undefined &&
            (!Number.isSafeInteger(query.limit) || query.limit < 0 || query.limit > 1000)) {
            throw new Error("Memory query limit must be an integer between 0 and 1000.");
        }
    }

    private assertMemoryScope(memory: HappyMemory, expectedId: string): void {
        if (
            !memory || typeof memory !== "object" ||
            memory.id !== expectedId ||
            memory.userId !== this.userId ||
            memory.workspaceId !== this.workspaceId ||
            !(MEMORY_TYPES as readonly string[]).includes(memory.type) ||
            !(MEMORY_SCOPES as readonly string[]).includes(memory.scope) ||
            !(MEMORY_CONFIDENCE as readonly string[]).includes(memory.confidence) ||
            typeof memory.key !== "string" || !memory.key.trim() ||
            typeof memory.value !== "string" || !memory.value.trim() ||
            typeof memory.source !== "string" || !memory.source.trim() ||
            !Number.isFinite(Date.parse(memory.createdAt)) ||
            !Number.isFinite(Date.parse(memory.updatedAt)) ||
            (memory.expiresAt !== undefined &&
                !Number.isFinite(Date.parse(memory.expiresAt))) ||
            (memory.projectId !== undefined &&
                (typeof memory.projectId !== "string" || !memory.projectId.trim())) ||
            (memory.missionId !== undefined &&
                (typeof memory.missionId !== "string" || !memory.missionId.trim())) ||
            (memory.taskId !== undefined &&
                (typeof memory.taskId !== "string" || !memory.taskId.trim()))
        ) {
            throw new Error("PERSISTED_MEMORY_SCOPE_OR_DATA_INVALID");
        }
    }

    private assertOptionalTimestamp(value: string | undefined): void {
        if (value !== undefined &&
            (typeof value !== "string" || !value.trim() ||
                !Number.isFinite(Date.parse(value)))) {
            throw new Error("Memory expiry must be a valid timestamp.");
        }
    }
}
