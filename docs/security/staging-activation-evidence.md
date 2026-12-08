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
