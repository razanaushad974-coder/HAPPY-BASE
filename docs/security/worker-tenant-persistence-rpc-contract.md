# Worker tenant-persistence RPC contract (design candidate)

- Status: **DESIGN ONLY — NOT IMPLEMENTED OR APPLIED**
- Scope: the ECS worker's tenant-scoped persistence port
- Related runtime contract: `AsyncTenantPersistenceAdapter`
- Database principal target: dedicated `happy_worker_dispatch` LOGIN
- Security rule: no user JWT, Supabase service-role key, synthetic user identity, or caller-provided tenant ID is an authorization source.

## 1. Why a separate worker adapter is required

The current `PostgresTenantPersistenceAdapter` is explicitly user-session-bound. It obtains a verified user identity, executes `SET LOCAL ROLE authenticated`, sets Supabase JWT claim GUCs, and uses `auth.uid()` in read predicates. The ECS worker instead authenticates as a dedicated workload principal. Reusing that adapter with a fabricated user identity or fabricated JWT claims would collapse workload identity into user identity and is prohibited.

The existing `PostgresWorkerTenantGrantSource` enumerates only scopes returned by `private.happy_worker_list_tenant_grants`. That scope enumeration is not a persistence authorization check. Each CRUD operation must independently revalidate the active worker registration, capability, tenant grant, and canonical active membership inside the database transaction that performs the operation.

## 2. Non-negotiable authorization model

For every operation, the database must derive the worker principal from the authenticated PostgreSQL session, not from a function argument:

- Require `session_user = 'happy_worker_dispatch'` (or an explicitly approved exact staging worker LOGIN).
- Require `current_user` to remain the dedicated LOGIN on entry. Do not grant the LOGIN membership in registry-owner, scheduler-owner, tenant-owner, or superuser roles.
- Resolve the registered worker using the server-controlled database principal mapping for `session_user`; require enabled, not revoked, expected issuer/subject/environment, and the required capability.
- Require the exact organization/workspace/user tuple to match a current worker tenant grant.
- Recheck canonical active organization and workspace membership for that user and tenant. A grant must not outlive a revoked membership.
- Never trust organization/workspace/user IDs from a task payload as proof of authorization. They are selectors only and must match the database-side grant and membership predicates.
- Fail closed if any registry, grant, membership, schema, or policy lookup is missing or ambiguous.

The database function must not accept a caller-supplied worker principal ID. If an internal helper needs a principal ID, it must derive it from `session_user` in the same trusted function boundary.

## 3. Proposed narrow function surface

The names below are proposed contract names, not existing deployed functions. Each function should be owned by a dedicated non-login, non-bypass owner role with only the table privileges required by its body. Use a fixed `pg_catalog` search path and schema-qualified object references. Revoke default PUBLIC execution and grant EXECUTE only to the exact dedicated worker LOGIN after review.

| Function | Required behavior |
|---|---|
| `private.happy_worker_get_tenant_record(org, workspace, user, entity_type, record_id)` | Return zero or one record, scoped by the exact tuple and current grant/membership |
| `private.happy_worker_list_tenant_records(org, workspace, user, entity_type nullable, limit)` | Return only exact-scope records; enforce a hard database limit (1–500); deterministic ordering |
| `private.happy_worker_create_tenant_record(org, workspace, user, entity_type, record_id, data)` | Insert one JSON object at version 1; reject duplicate key; return the inserted row |
| `private.happy_worker_update_tenant_record(org, workspace, user, entity_type, record_id, expected_version, data)` | Atomic compare-and-swap update; increment version only when expected version matches |
| `private.happy_worker_delete_tenant_record(org, workspace, user, entity_type, record_id, expected_version)` | Atomic compare-and-swap delete; never read-then-delete in application code |

The exact table names, constraints, canonical membership relations, role ownership, and entity-type enum must be confirmed from the target migration history before any SQL implementation is authored. Do not infer or create replacement tenant tables from this document.

## 4. Data and concurrency contract

- Record payload must be a JSON object, never a scalar or array.
- Validate record ID and entity type against the existing application/database contract.
- Persist organization, workspace, and user IDs on every row; every predicate includes all three.
- Reads return no record for a non-matching scope; do not disclose whether another tenant owns the same record ID.
- Create uses a unique constraint over the existing canonical tenant key and record identity.
- Update and delete use one SQL statement with the full tenant tuple, record identity, and expected version in the predicate.
- A stale version returns a stable conflict signal; a missing or unauthorized row must not leak cross-tenant existence.
- List limit is enforced in SQL, not only in TypeScript.
- Nested `transaction()` behavior must be implemented using one PostgreSQL transaction and savepoints; it must not open a new pool connection for each nested call.
- Every function must have bounded statement execution under the worker host's configured statement timeout.

## 5. ACL and RLS requirements

Before an implementation can be considered:

1. Inventory the real target schema and migration history; identify exact tenant record table, key constraints, entity type, membership relations, worker registry, grant tables, and owner roles.
2. Prove the worker LOGIN has no direct SELECT/INSERT/UPDATE/DELETE on tenant tables and no membership in privileged owner roles.
3. Prove the worker LOGIN can execute only the five exact functions; no schema-wide or PUBLIC EXECUTE.
4. Prove function owners are non-login, non-superuser, and `NOBYPASSRLS`; if a function uses SECURITY DEFINER, document exactly how it enforces the complete tenant and membership predicates without relying on caller-controlled GUCs.
5. Use fixed `search_path = pg_catalog` and fully qualified object names. Avoid dynamic SQL; if unavoidable, quote identifiers and allowlist them.
6. Test unauthorized session role, unknown/revoked worker, missing capability, missing grant, revoked membership, cross-organization, cross-workspace, cross-user, invalid entity type, malformed JSON, duplicate create, stale CAS, and concurrent CAS.
7. Run tests against a disposable database initialized from the actual reviewed migration, not a hand-written approximation.

RLS is defense in depth, not a substitute for the RPC's explicit scope predicates. Do not add `auth.uid()`-based policies to the worker path unless the actual worker session has a separately approved, independently verified user identity—which is not the current design.

## 6. Adapter mapping requirements

A future `PostgresWorkerTenantPersistenceAdapter` may implement `AsyncTenantPersistenceAdapter`, but it must:

- Accept only the dedicated `WorkerDatabaseSessionProvider` and a verified worker context from the trusted identity resolver.
- Obtain a verified registration and tenant grant before each operation; do not trust a cached grant indefinitely.
- Bind the worker principal to the database session using the database's independently verified `session_user`; do not pass a principal ID as an authorization claim.
- Pass the exact tenant tuple as selector arguments; rely on the database function to independently authorize it.
- Use only fixed parameterized function calls; no arbitrary SQL, table names, schema names, or query fragments.
- Validate every returned row's organization/workspace/user IDs against the requested scope and validate entity type, version, JSON-object payload, and timestamps.
- Map unique, missing, authorization, and serialization errors to the existing `TenantPersistenceError` codes without exposing cross-tenant record existence.
- Implement nested transactions on one database transaction with savepoints; reject cross-scope nested calls.
- Have tests proving denial happens before persistence when workload identity or registration is invalid, and database-side denial still holds if TypeScript checks are bypassed.

A structural interface check such as the current ECS host startup check is not evidence that these requirements are met.

## 7. Current blockers and explicit boundary

Repository inspection confirms the current user-bound adapter's behavior and the worker grant-source RPC call. It does **not** establish the exact canonical tenant table schema, deployed migration set, owner-role names, or an existing worker CRUD RPC implementation suitable for safe reuse. Code search did not locate a source definition for the proposed worker CRUD functions.

Therefore this document deliberately does not add a TypeScript adapter that would call nonexistent functions, and does not invent DDL against unverified schema. The next source-only step is to inspect the complete migration history and canonical schema definitions on the intended branch, then write a migration-backed candidate and PostgreSQL integration tests. If the schema cannot be grounded, stop and report the missing source rather than guessing.

No migration, grant, role, secret, hosted database query, AWS resource, worker process, or deployment is performed or authorized by this design document.
