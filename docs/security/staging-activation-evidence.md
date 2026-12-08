# HAPPY isolated staging activation evidence

**Environment:** isolated staging only  
**Supabase project:** `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`)  
**Region:** `ap-northeast-1`  
**PostgreSQL:** 17.12  
**Activation date:** 2026-12-08  
**Production:** untouched

## Database migrations applied

The hosted staging migration history was verified after application. All 22 ordered migrations from `docs/security/supabase-staging-migration-chain.md` applied successfully, followed by these additive migrations:

1. `happy_worker_tenant_persistence_rpc` — five worker-only tenant persistence RPCs and their dedicated NOLOGIN function owner.
2. `happy_worker_execution_capability_allowlist` — database-side capability enforcement in mission-task and outbox claim paths.
3. `happy_tenant_records_rls_initplan` — RLS policy optimization using scalar subqueries for `auth.uid()`.

Hosted migration history contains 25 entries after activation.

## Verified database controls

- Canonical organization, workspace, membership, mission/task, execution-request, outbox, invocation-ledger, and worker-registry structures exist.
- RLS is enabled on the HAPPY tenant and worker registry tables.
- Six HAPPY function-owner roles were inspected; all are NOLOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, and NOBYPASSRLS.
- Capability predicate owner is `happy_worker_registry_owner`; claim RPC owners are `happy_worker_scheduler_rpc_owner`.
- Worker tenant persistence RPC owners are `happy_worker_tenant_persistence_rpc_owner`.
- All inspected HAPPY SECURITY DEFINER functions have `search_path=pg_catalog`.
- The internal capability predicate is not executable by `anon`, `authenticated`, or `service_role`.
- No worker direct-table privileges were granted by these migrations.
- The Supabase SQL management session reports its administrative identity; it does **not** prove a dedicated worker `session_user`.

## Remaining staging activation gates

- Dedicated worker PostgreSQL LOGIN has **not** been created or verified. No worker password has been generated or stored.
- The actual connection route (direct or pooler) still needs a real connection test proving `session_user` equals the dedicated LOGIN.
- Worker principal and tenant grant rows remain unseeded; no tenant or user IDs have been fabricated.
- AWS ECS task role, Secrets Manager reference, network egress, ECR image, task definition, service, and worker deployment have not been provisioned.
- No live AI provider call has been made. The AI worker remains stopped.

## Supabase advisor findings

The post-migration advisor run completed. The four RLS init-plan performance findings were removed by the additive policy migration. Remaining warnings include:
- Eight authenticated-callable SECURITY DEFINER RPCs. These are intentional user-facing, tenant/approval-checked RPCs in the current design and remain subject to separate API/RLS integration review.
- Five multiple-permissive-policy findings on scheduler/ledger tables. These reflect separate CONTROL/VERIFY policy paths and must remain capability-scoped.

Do not interpret these warnings as a clean bill of health. Re-run security, performance, and health advisors after any further policy or grant change.

## Source chain note

Migration `0008_async_tenant_persistence` contains historical design-only comments claiming no standalone Stage 0 baseline exists. Migration `0001_canonical_tenant_identity` in this ordered chain creates that baseline first. The comment is stale; the historical checksummed migration was not edited. This is a documentation inconsistency, not a reason to rewrite an applied migration.

## Change boundary

This activation is limited to the named isolated staging Supabase project. No production project, production database, main branch, PR merge, or production deployment was changed.


## Additional application/database integration gaps found during worker activation review

A fresh source-to-hosted-catalog comparison found blockers that must be resolved before any LOGIN activation or ECS task start:

1. The worker source calls `private.happy_worker_list_authorized_tenant_scopes()` from `PostgresWorkerDatabaseBroker.listAuthorizedTenantScopes()`, but this function is absent from the hosted `private` schema. Tenant-scope discovery therefore cannot work yet.
2. `PostgresWorkerPrincipalRegistry` calls `private.happy_require_worker_principal(text)`, but the hosted function ACL currently grants EXECUTE only to `happy_worker_registry_owner`; no dedicated worker LOGIN exists and no EXECUTE grant to a worker LOGIN is present.
3. The scheduler SECURITY DEFINER RPCs and the five tenant-persistence RPCs currently have EXECUTE ACLs only for their respective NOLOGIN function-owner roles. No dedicated worker LOGIN has been granted the exact callable RPC surface. The invocation-ledger grants migration dynamically grants to registered LOGINs, but no active LOGIN registry row exists yet.
4. The tenant-persistence RPCs currently authorize with the `DATABASE` worker capability, while the AI-only profile documents only `CONTROL`, `VERIFY`, and `AI`. This is an unresolved capability-model mismatch: do not add DATABASE to an AI-only worker's execution allowlist as a shortcut. Introduce and test a separate infrastructure-persistence capability (or an equivalently narrow, explicit design) before provisioning the worker grant.
5. The worker principal registry and tenant-grant rows are empty. No organization/workspace/user IDs or operator grants have been fabricated.

These are implementation blockers, not merely missing cloud resources. The correct next sequence is: add and test the tenant-scope discovery RPC; define a separate narrow persistence capability; create an exact RPC-grant migration for the dedicated LOGIN; replay the updated full chain on disposable PostgreSQL 17; verify the local worker LOGIN integration; then apply additive changes to isolated hosted staging and verify exact function ACLs. Only after a real dedicated LOGIN connection proves `session_user` and `current_user`, and operator-controlled principal/tenant rows exist, may the worker be started.

No dedicated LOGIN, principal row, tenant grant, ECS task, ECR image, or production resource has been provisioned as part of this review.


## Follow-up source remediation — 2026-12-08 (not yet validated or deployed)

The PR branch now contains an additive migration candidate, `0023_worker_persist_and_tenant_scope_discovery.sql`, with the following intended corrections:

- Adds `PERSIST` to the internal worker-registry capability vocabulary and tenant-scope helper allowlist.
- Moves all five worker tenant-record CRUD RPCs and their RLS policies from `DATABASE` to `PERSIST`.
- Adds `private.happy_worker_list_authorized_tenant_scopes()`, deriving the principal from PostgreSQL `session_user`, listing only enabled CONTROL grants with active organization/workspace and membership rows, and retaining row locks.
- Keeps `PERSIST` excluded from `happy_worker_execution_capability_allowed()`; the disposable integration harness now includes a PERSIST-only task-claim denial check and a real LOGIN scope-discovery check.
- Adds `supabase/drafts/20261208_worker_persistence_rpc_grant_candidate.sql`, which grants only the five tenant CRUD RPCs to activated LOGINs with PERSIST; the integration harness applies the CONTROL/VERIFY/scope/PERSIST grant candidates instead of manually broadening the worker ACL.

**Validation state:** source and test changes have been committed to the PR branch, but migration 0023 has not yet passed its new clean PostgreSQL 17 replay/integration workflow. It has not been applied to hosted staging. Do not treat these corrections as deployed or verified until CI completes successfully.

The hosted staging state above remains unchanged: no dedicated worker LOGIN, principal registration, tenant grant, worker secret, ECR image, ECS task, or worker service has been provisioned. Production remains untouched.


## Migration 0023 hosted staging application — 2026-12-08

After the 23-migration clean PostgreSQL 17 replay and disposable dedicated-LOGIN integration passed, migration `20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql` was applied to the explicitly authorized isolated staging project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`, `ap-northeast-1`). Hosted migration history now contains **26 entries**: 22 canonical migrations, three previously applied additive staging migrations, and this new migration.

Read-only post-apply catalog verification confirmed:

- `private.happy_worker_list_authorized_tenant_scopes()` exists and is owned by `happy_worker_registry_owner`, with `search_path=pg_catalog`.
- The scope-discovery RPC is not executable by `anon`, `authenticated`, or `service_role`.
- The registry capability validator accepts `PERSIST`; `happy_require_worker_principal` and `happy_require_worker_tenant_scope` accept the internal capability.
- All five tenant-record CRUD RPCs are owned by `happy_worker_tenant_persistence_rpc_owner`, have `search_path=pg_catalog`, check `PERSIST`, and no longer check `DATABASE`.
- All four worker tenant-record RLS policies now require `PERSIST`.
- `happy_worker_execution_capability_allowed()` does **not** include `PERSIST`.
- The three inspected function-owner roles remain NOLOGIN, NOSUPERUSER, NOCREATEROLE, NOCREATEDB, NOREPLICATION, NOBYPASSRLS, and NOINHERIT.
- `happy_worker_dispatch` does not exist; worker principal registry and tenant-grant tables each contain zero rows. No API role received worker RPC EXECUTE grants.

Post-migration Supabase issue checks still report eight authenticated-callable user-facing SECURITY DEFINER RPC warnings and five multiple-permissive-policy performance warnings on CONTROL/VERIFY worker-owner paths. These pre-existing findings remain open for separate review; the project is not described as warning-free. The new migration did not add public/API execution privileges to worker-only RPCs.

**Activation remains blocked:** no dedicated PostgreSQL worker LOGIN or secret, no operator-approved principal/tenant grant, no direct/pooler `session_user` proof, no ECR image, ECS task definition/service, or worker task has been provisioned. No live AI provider call has been made. Production remains untouched.


## Worker container source and build validation — 2026-12-08

The PR branch now includes a staging-only environment parser and executable entrypoint (`src/core/mission/aws-ecs-worker-environment.ts`, `src/core/mission/aws-ecs-entrypoint.ts`), a non-root multi-stage `Dockerfile.worker`, and `Dockerfile.worker.dockerignore`. The entrypoint pins `CONTROL`, `VERIFY`, `AI`, and internal `PERSIST` capabilities in code, requires the dedicated `happy_worker_dispatch` database identity, enforces staging-only mode and PostgreSQL port 5432 (direct/session-mode route), and requires ECS task-role credentials, a TLS CA certificate, and the Gemini secret. Static AWS credentials and arbitrary capability overrides are rejected.

Container validation workflow #48069656647 completed successfully: the image built without publishing, and the image inspection confirmed runtime user `node` and the expected TypeScript entrypoint. No ECR push, ECS task definition, ECS service, or worker task was created. The Node 22 base image digest still requires pinning before production use.


## Canonical tenant bootstrap status — read-only check 2026-12-08

The staging catalog check found **zero** rows in `private.organizations`, `private.workspaces`, `private.organization_memberships`, and `private.workspace_memberships`, in addition to zero worker principals and zero worker tenant grants. There is currently no canonical tenant/user scope to authorize. Do not fabricate UUIDs or seed a worker grant. The normal authenticated HAPPY onboarding/bootstrap flow must first create the canonical organization/workspace and memberships; only then can an operator approve a worker principal and narrowly scoped tenant grant.
