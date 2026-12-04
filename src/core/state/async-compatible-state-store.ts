import type { EntityType } from "../persistence/types";
import {
  AsyncTenantScopedRepository,
  requireCompleteScope,
  type AsyncTenantPersistenceAdapter,
  type TenantPersistedRecord,
} from "../persistence/async-tenant-repository";
import type { TenantScope } from "./types";

/**
 * Async tenant-backed state facade with the same repository surface used by
 * the orchestration engine. Every read and write is bound to the authenticated
 * organization/workspace/user tuple; updates use storage-level version CAS.
 */
class AsyncCompatibleRepository<T> {
  private readonly repository: AsyncTenantScopedRepository<T>;

  constructor(
    entityType: EntityType,
    private readonly scope: TenantScope & { userId: string },
    adapter: AsyncTenantPersistenceAdapter,
  ) {
    this.repository = new AsyncTenantScopedRepository<T>(entityType, scope, adapter);
  }

  create(id: string, data: T, userId?: string): Promise<TenantPersistedRecord<T>> {
    if (userId !== undefined && userId !== this.scope.userId) {
      throw new Error("USER_SCOPE_VIOLATION");
    }
    return this.repository.create(id, data);
  }

  get(id: string): Promise<TenantPersistedRecord<T> | undefined> {
    return this.repository.get(id);
  }

  list(): Promise<TenantPersistedRecord<T>[]> {
    return this.repository.list();
  }

  async update(id: string, data: T): Promise<TenantPersistedRecord<T>> {
    const existing = await this.repository.get(id);
    if (!existing) throw new Error("RECORD_NOT_FOUND");
    return this.repository.update(id, existing.version, data);
  }

  async delete(id: string): Promise<boolean> {
    const existing = await this.repository.get(id);
    if (!existing) return false;
    return this.repository.delete(id, existing.version);
  }

  async count(): Promise<number> {
    return (await this.repository.list()).length;
  }
}

export class AsyncCompatibleStateStore {
  private readonly scope: TenantScope & { userId: string };

  constructor(
    private readonly adapter: AsyncTenantPersistenceAdapter,
    scope: TenantScope,
  ) {
    requireCompleteScope(scope);
    this.scope = { ...scope, userId: scope.userId };
  }

  repository<T>(entityType: EntityType): AsyncCompatibleRepository<T> {
    return new AsyncCompatibleRepository<T>(entityType, this.scope, this.adapter);
  }

  memory<T = unknown>() { return this.repository<T>("MEMORY"); }
  mission<T = unknown>() { return this.repository<T>("MISSION"); }
  task<T = unknown>() { return this.repository<T>("TASK"); }
  execution<T = unknown>() { return this.repository<T>("EXECUTION"); }
  verification<T = unknown>() { return this.repository<T>("VERIFICATION"); }
  evidence<T = unknown>() { return this.repository<T>("EVIDENCE"); }
  approval<T = unknown>() { return this.repository<T>("APPROVAL"); }
  audit<T = unknown>() { return this.repository<T>("AUDIT_EVENT"); }
}
