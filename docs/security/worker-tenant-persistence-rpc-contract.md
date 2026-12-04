# Worker tenant-persistence RPC contract (design candidate)

- Status: **WORKER TYPESCRIPT ADAPTER IMPLEMENTED; SQL CANDIDATE NOT PROMOTED OR HOSTED-APPLIED**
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

## 3. Repository migration findings and proposed worker function surface

The intended PR branch contains ordered SQL files `0001` through `0018` under `supabase/migrations`. Their own headers/comments mark them as design candidates and explicitly say not to apply them to a connected/shared/production Supabase project. Their presence in Git is not evidence that they are deployed to the hosted project.

The repository schema is now grounded enough to identify the candidate data model:

- `0001_canonical_tenant_identity.sql` defines `private.organizations`, `private.workspaces`, `private.organization_memberships`, and `private.workspace_memberships`, with organization/workspace/user UUID keys and ACTIVE/SUSPENDED/REVOKED lifecycle state.
- `0008_async_tenant_persistence.sql` defines `public.happy_tenant_records`, keyed by organization, workspace, user, entity type, and record ID. It constrains `data` to a JSON object and starts records at version 1. Its entity-type allowlist is USER, WORKSPACE, PROJECT, COMMAND, MISSION, TASK, EXECUTION, VERIFICATION, VERIFICATION_REQUEST, EVIDENCE, MEMORY, APPROVAL, and AUDIT_EVENT.
- That same `0008` candidate defines authenticated-user persistence functions `happy_create_tenant_record`, `happy_update_tenant_record`, and `happy_delete_tenant_record`, plus `happy_has_active_tenant_scope` and `happy_lock_active_tenant_scope`. Their actor identity is derived through `auth.uid()`; they are not worker-session RPCs and must not be reused by inventing JWT claims for the worker.
- `0009_tenant_scope_owner_privileges.sql` assigns those user-bound functions to `happy_tenant_scope_rpc_owner` and defines their narrow table/identity access. This owner is not the proposed worker persistence owner.
- `0015_worker_principal_registry.sql` defines `private.happy_worker_principal_registry` and `private.happy_worker_tenant_grants`, derives workload identity from PostgreSQL `session_user`, and defines `happy_require_worker_principal` and `happy_require_worker_tenant_scope`. Its header says no RPC execution or worker-login table grants are provided.
- `0016_worker_registry_owner_privileges.sql` assigns the registry helpers to `happy_worker_registry_owner` and exposes the scope-policy helper to the scheduler owner. It does not define worker tenant-record CRUD functions or grant worker LOGINs direct tenant-record access.
- `0017_worker_scheduler_rpcs.sql` and `0018_worker_scheduler_owner_privileges.sql` cover mission/task leases, dispatch outbox, execution-request status and reconciliation evidence. They are scheduler operations, not the five general tenant-record persistence operations.

Therefore the five worker function names below remain proposed contract names, not existing functions:

| Function | Required behavior |
|---|---|
| `private.happy_worker_get_tenant_record(org, workspace, user, entity_type, record_id)` | Return zero or one record, scoped by the exact tuple and current grant/membership |
| `private.happy_worker_list_tenant_records(org, workspace, user, entity_type nullable, limit)` | Return only exact-scope records; enforce a hard database limit (1–500); deterministic ordering |
| `private.happy_worker_create_tenant_record(org, workspace, user, entity_type, record_id, data)` | Insert one JSON object at version 1; reject duplicate key; return the inserted row |
| `private.happy_worker_update_tenant_record(org, workspace, user, entity_type, record_id, expected_version, data)` | Atomic compare-and-swap update; increment version only when expected version matches |
| `private.happy_worker_delete_tenant_record(org, workspace, user, entity_type, record_id, expected_version)` | Atomic compare-and-swap delete; never read-then-delete in application code |

A separate non-login, non-superuser, NOBYPASSRLS worker-persistence function owner and exact grants/policies are proposed in the current SQL candidate. The candidate explicitly grants that owner EXECUTE on the registry-owned `happy_worker_tenant_scope_policy` helper; this is required for the SECURITY DEFINER CRUD functions to authorize the worker session. It remains unverified until PostgreSQL integration. Do not grant the worker LOGIN membership in any function-owner role. Do not grant it the user-bound RPCs or scheduler RPCs as a shortcut.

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

`PostgresWorkerTenantPersistenceAdapter` now implements `AsyncTenantPersistenceAdapter` in `src/core/mission/postgres-worker-tenant-persistence-adapter.ts`. The ECS host constructs it over `PostgresWorkerDatabaseSessionProvider`; the adapter must continue to satisfy these requirements:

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

## 7. Existing PostgreSQL/Supabase test infrastructure (scope distinction)

The branch already contains reusable isolated test infrastructure; do not create a second competing harness:

- `.github/workflows/staging-migration-chain.yml` starts a disposable local Supabase stack, replays the ordered 18-migration chain from an empty database, runs real Supabase Auth JWT tenant-isolation checks, and inspects local migration history. Its trigger is currently limited to `security/staging-migration-chain`; it is not automatically a PR #16 check.
- `docs/security/supabase-staging-migration-chain.md` records a prior local migration replay and real Supabase JWT tenant-isolation run (#15) as passing. This is repository-recorded evidence, not a fresh run performed for this change.
- `scripts/security/supabase-local-jwt-tenant-isolation.sh` exercises the user-bound tenant record RPC and RLS surface using individual local Auth JWTs. It does not authenticate as a dedicated PostgreSQL worker LOGIN.
- `.github/workflows/postgres-security-integration.yml` provisions a disposable PostgreSQL 17 service and invokes `postgres-worker-principal-registry-integration.sh`.
- That worker-principal script creates a small hand-built schema, applies the worker registry draft and tenant-grant-page draft, and verifies a fresh TCP login, session_user-derived identity, capability/scope denial, revocation, and pagination. It does **not** replay the full 18-migration chain, test the new tenant-record CRUD surface, or prove hosted Supabase pooler behavior.
- The full migration-replay workflow and worker-principal integration workflow have different branch/path triggers. Neither is currently evidence that worker tenant CRUD has passed on this PR head.

The migration chain document labels the chain as a local-replay candidate, not approved for hosted apply. The `0008` SQL header also contains an older note saying no standalone Stage 0 baseline exists; the later generated chain includes `0001` as that baseline candidate, but this does not promote either file to hosted-approved status. Preserve that distinction and do not rewrite migration SQL/checksums merely to make the comments look current.

## 9. Source-only SQL candidate added

A design-only SQL candidate now exists at `supabase/drafts/20261203_worker_tenant_persistence_rpc_candidate.sql`. It defines:

- A separate `happy_worker_tenant_persistence_rpc_owner` NOLOGIN/NOINHERIT/NOBYPASSRLS role, distinct from registry and scheduler owners.
- Five fixed SECURITY DEFINER functions in the private schema: get, list, create, update, delete.
- Per-operation `DATABASE` capability and exact tenant grant/membership revalidation through `happy_worker_tenant_scope_policy`, which derives the worker from PostgreSQL `session_user`.
- RLS policies and narrowly scoped table/column privileges for the function owner; no direct tenant-record table privileges for the worker LOGIN.
- Database-enforced list bounds (1–500), JSON-object checks, version-1 create, atomic compare-and-swap update/delete, deterministic list ordering, and immutable verification-record restrictions.
- No worker LOGIN creation, registry row, grant, function EXECUTE activation, migration-chain inclusion, or hosted apply.

**Validation status:** this remains a draft, not an ordered or hosted migration. Migration-chain run #43 passed on the disposable local Supabase/PostgreSQL stack, including worker CRUD/ACL, concurrent CAS, capability/grant/principal revocation, membership revocation, and migration-history checks. This proves local behavior only. Promote it only after separate SQL/security review and explicit staging approval. The exact five EXECUTE grants and schema USAGE for the dedicated worker LOGIN remain a separate activation step, intentionally absent from the candidate.

## 8. Required worker CRUD integration extension

Extend the existing local Supabase replay harness, rather than testing against a hand-written approximation. After a dedicated worker-persistence owner and RPC candidate have been authored and reviewed, the integration test must:

1. Replay the exact ordered migration chain into a clean disposable local Supabase stack.
2. Provision a disposable `happy_worker_dispatch` LOGIN and a separate NOLOGIN/NOINHERIT/NOBYPASSRLS persistence-function owner only inside that disposable database.
3. Register a test worker and exact tenant grants through the fixture/operator path; authenticate using a new TCP connection and assert `session_user` is the worker LOGIN.
4. Prove the worker LOGIN has no direct SELECT/INSERT/UPDATE/DELETE on `public.happy_tenant_records`, no membership in owner roles, and EXECUTE only on the five intended worker RPCs.
5. Prove get/list/create/update/delete work for the exact organization/workspace/user tuple, with JSON-object validation, entity allowlist, bounded list limit, version-1 create, atomic CAS update/delete, deterministic list ordering, and no cross-tenant existence disclosure.
6. Prove denial for unknown/revoked worker, missing DATABASE capability, missing/disabled tenant grant, revoked organization/workspace membership, cross-organization/workspace/user selectors, malformed IDs/entity type/JSON, duplicate create, stale CAS, and forbidden immutable record types.
7. Exercise concurrent update/delete and membership/grant revocation races in separate database connections; assert no stale or cross-tenant write succeeds.
8. Assert nested adapter transactions use one connection/savepoints, then run TypeScript adapter contract tests against the real RPC signatures.
9. Keep hosted Supabase dedicated-login/pooler `session_user` verification as a separate gate. Local PostgreSQL success does not prove hosted identity preservation.

This test plan describes the local integration gates; it does not imply hosted Supabase activation.

## 7. Current blockers and explicit boundary

The intended branch's migration history and relevant SQL candidates have been inspected. The repository provides a concrete candidate tenant-record table, canonical membership tables, worker registry/grant tables, worker identity/scope helpers, scheduler-specific RPCs, an ordered 18-file migration chain, and existing disposable PostgreSQL/local Supabase test harnesses. However:

1. All inspected SQL candidates are explicitly design-only; hosted migration application state has not been verified.
2. The existing tenant-record CRUD functions are authenticated-user functions whose identity comes from `auth.uid()`. They are not valid for a dedicated PostgreSQL worker LOGIN.
3. The worker registry/scope helpers are internal authorization primitives. They do not implement tenant-record get/list/create/update/delete.
4. Scheduler RPCs cover mission/task execution and reconciliation; they do not implement the general tenant persistence port.
5. The existing hand-built worker-principal integration remains a separate focused test. In addition, the new full-chain disposable Supabase harness now tests worker CRUD/ACL behavior against the replayed migration schema and applies the SQL candidate only inside that disposable database.
6. The `staging-migration-chain` workflow now runs on the PR #16 branch and includes the disposable full-chain worker CRUD/ACL harness. The ECS identity workflow also runs the TypeScript adapter contract tests. Hosted PostgreSQL behavior—especially whether Supabase preserves the expected `session_user`—remains unverified.

For these reasons, the worker CRUD path is implemented as a separate worker-persistence RPC boundary and TypeScript adapter; it does not rename/reuse user-bound functions or widen scheduler grants. The existing local Supabase replay harness exercises exact worker LOGIN identity, owner/RLS/ACL behavior, CRUD, revocation, and CAS. Keep the SQL candidate unpromoted and the runtime fail-closed until the latest full-chain run passes and hosted Supabase session_user behavior is separately verified.

No migration, grant, role, secret, hosted database query, AWS resource, worker process, or deployment is performed or authorized by this design document.

## 10. Follow-up source review and static contract test

The prerequisite migration filenames include Supabase timestamps; the exact branch paths are:

- `20261124122931_0001_canonical_tenant_identity.sql`
- `20261124122944_0008_async_tenant_persistence.sql`
- `20261124122957_0015_worker_principal_registry.sql`
- `20261124122959_0016_worker_registry_owner_privileges.sql`

The source review confirms that `happy_tenant_records` stores the complete organization/workspace/user/entity/record key, JSON-object payload, version, and timestamps. The worker scope-policy helper has the exact signature `private.happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)`; its registry path derives the database login from `session_user`, then checks the enabled worker registration, tenant grant, active organization/workspace, and active organization/workspace memberships. The helper's `SECURITY DEFINER` owner is the separate registry-owner role, not the proposed persistence owner.

The SQL candidate was tightened in commit `d0f05c1`:

- Its direct-table-privilege assertion now checks for the disposable `happy_worker_dispatch` role before calling `has_table_privilege`, so the design candidate does not assume the test LOGIN has already been provisioned.
- Create now rejects all three verification/evidence entity types (`VERIFICATION`, `VERIFICATION_REQUEST`, `EVIDENCE`) as requiring a trusted verifier, consistent with the update/delete immutability rule.

A source-level contract test was added at `src/core/mission/worker-tenant-persistence-sql-contract.test.ts` and included in `test:ecs-worker-identity`. The workflow path filters now include this test, the SQL candidate, and its prerequisite migration files.

**Validation boundary:** the static source-contract test is separate from PostgreSQL execution. The latest verified runs are migration-chain #43 (full local Supabase replay plus worker CRUD/ACL harness: PASS) and ECS identity #227 (repository TypeScript, SAM build, and worker adapter unit tests: PASS). The TypeScript adapter unit test uses a fake session provider; the real local SQL RPCs are exercised separately by the `psql` integration harness. The candidate remains a draft and is not hosted-applied.

## 11. Implementation update (2026-12-04)

The source implementation now includes:

- `PostgresWorkerTenantPersistenceAdapter`, mapping get/list/create/update/delete to only the five fixed `private.happy_worker_*_tenant_record` RPCs.
- Strict scope/row/entity/version/JSON/timestamp validation and SQLSTATE mapping to `TenantPersistenceError`.
- Nested transaction support through savepoints on the same worker PostgreSQL transaction/connection; cross-scope nested calls are rejected.
- `PostgresWorkerDatabaseSessionProvider` checks both PostgreSQL `session_user` and `current_user` against the exact configured `happy_worker_*` LOGIN and does not set user JWT claims or `SET ROLE authenticated`.
- `runEcsNodePostgresWorkerHost` now constructs and wires the worker session provider and persistence adapter over the same bounded one-connection pool. The caller no longer injects an arbitrary tenant-persistence adapter.

The TypeScript unit contract tests cover RPC mapping, SQLSTATE translation, row validation, scope binding, and nested savepoints. The disposable local Supabase shell harness applies the SQL candidate only to its ephemeral test database and exercises the actual RPCs using a fresh TCP worker LOGIN. Passing those tests will establish local behavior only; it will not authorize adding the SQL to ordered migrations, creating a hosted worker LOGIN/grant, deploying AWS resources, or enabling production execution.