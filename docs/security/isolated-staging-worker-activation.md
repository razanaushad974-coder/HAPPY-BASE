# Isolated staging activation runbook — HAPPY worker

**Status: prepared, not activated.** This runbook is an operator procedure. No hosted Supabase project, AWS account, worker login, secret, or production resource is changed by this document.

## Hard authorization gate

Do not provision AWS resources, create hosted database roles, apply SQL to hosted Supabase, deploy an ECS task/service, or change production unless the owner first supplies this exact authorization in the active conversation:

`I AUTHORIZE HAPPY ISOLATED STAGING ONLY — AWS PROVISIONING + HOSTED STAGING SUPABASE SQL/GRANTS + ECS WORKER DEPLOYMENT. PRODUCTION UNTOUCHED.`

This approval is limited to isolated staging. It is not permission to merge or deploy production.

## Preconditions

1. Identify a dedicated staging Supabase project and AWS account/region. Record project reference, account ID, region, and environment labels in the operator's private change record (never in Git).
2. Verify the staging database's PostgreSQL version, role-creation policy, RLS behavior, and whether `session_user` remains the dedicated LOGIN role through the actual connection pool.
3. Confirm the canonical tenant tables and membership RPC contract exist in staging. The worker registry/scheduler SQL depends on the private organization, workspace, membership, mission, task, approval, and outbox schemas.
4. Confirm the database owner can create the restricted NOLOGIN function-owner roles required by each candidate. The registry and scheduler owner roles are distinct; verify their exact attributes, memberships, schema privileges, function ownership, and RLS policies. Do not substitute `service_role`, a superuser, or an RLS-bypass worker LOGIN.
5. Keep OIDC issuer, subject, audience, environment, JWKS URL, PostgreSQL credentials, and provider credentials in the target secret manager only. Never commit them to this repository or expose them to browser bundles.

## Database activation order

Review every candidate SQL file against the actual staging schema before applying it. These files are drafts, not migrations. The owner-role prerequisites are now represented explicitly:

1. `supabase/drafts/20261121_authenticated_tenant_context_rpc_candidate.sql` — establish the authenticated tenant-context RPC only after its dedicated function-owner and privilege model has been reviewed.
2. `supabase/drafts/20261207_worker_function_owner_roles_candidate.sql` — create the two restricted NOLOGIN function-owner roles before any registry RLS policy references them.
3. `supabase/drafts/20261122_worker_principal_registry_candidate.sql` — registry tables, RLS policies, and worker identity/scope guards.
4. `supabase/drafts/20261207_worker_function_owner_privileges_candidate.sql` — narrowly grant canonical-table read/row-lock privileges, transfer registry helper ownership, and define the DB-derived tenant-scope policy helper.
5. `supabase/drafts/20261123_worker_registry_helper_grant_candidate.sql` — restricted helper grants to registered worker LOGINs.
6. `supabase/drafts/20261122_worker_scheduler_rpc_candidate.sql` — transactional claim, heartbeat, outbox, outcome, and reconciliation operations.
7. `supabase/drafts/20261123_worker_scheduler_rpc_grant_candidate.sql` — worker-only execution grants.
8. `supabase/drafts/20261204_worker_tenant_scope_list_candidate.sql` — bounded active CONTROL tenant-scope discovery.
9. `supabase/drafts/20261204_worker_tenant_scope_list_grant_candidate.sql` — discovery execution grant only to activated CONTROL worker logins.
10. `supabase/drafts/20261207_execution_invocation_ledger_candidate.sql` — outbox-bound, append-only provider invocation ledger.
11. `supabase/drafts/20261207_execution_invocation_ledger_owner_privileges_candidate.sql` — FORCE-RLS policies, tenant-scoped outbox lock policy, and restricted ledger SECURITY DEFINER ownership.
12. `supabase/drafts/20261207_execution_invocation_ledger_grant_candidate.sql` — capability-scoped CONTROL/VERIFY RPC grants; no direct ledger-table access.

The new owner-role and owner-privilege candidates are now exercised by the disposable PostgreSQL CI harness itself: the harness applies the actual role-bootstrap candidate, actual worker registry candidate, and actual owner-privilege/policy-helper candidate. It no longer creates a test-only substitute for `happy_worker_tenant_scope_policy`. The revised harness passed on commit `c631d72433bafcc0fdb32bb70cade54c36bd6c50` (PostgreSQL workflow #1013). This validates the candidate chain against the harness's isolated fixture schema only; actual staging table/function contracts and hosted `session_user` behavior must still be independently reviewed before hosted activation.

Apply in a transaction where supported, capture migration hashes and results, and stop on any schema mismatch. Do not run these drafts against production. Do not assume a successful SQL apply proves the LOGIN identity boundary works.

## Worker identity and runtime

1. Provision a dedicated non-human PostgreSQL LOGIN role for staging out of band. It must not be superuser, role creator, database creator, replication-enabled, or RLS-bypass. Do not reuse a Supabase service-role key.
2. Register the exact OIDC issuer, subject, audience, environment, and least-privilege capabilities. Enable only after the database role and grant rows are reviewed.
3. Use the official Vercel OIDC token reader and a real `pg.Pool` authenticated as that dedicated LOGIN. Set bounded connection, statement, and idle-transaction timeouts.
4. Supply an idempotent provider adapter. Provider calls must use stable idempotency keys; ambiguous outcomes must enter reconciliation rather than being retried as new work.
5. Run one worker instance with a bounded concurrency setting first. Increase only after observing lease fencing, heartbeat, shutdown, and recovery behavior.

## Required staging acceptance

The staging operator must capture evidence for all of the following before enabling unattended work:

- `session_user` and `current_user` are observed and match the expected dedicated LOGIN / restricted function context.
- Disabled, revoked, expired, wrong-audience, wrong-environment, and wrong-capability worker identities are denied.
- CONTROL tenant discovery returns only active grants and active canonical memberships for that worker principal.
- Every claim, heartbeat, enqueue, dispatch, outcome, and evidence RPC revalidates worker identity and tenant scope transactionally.
- A stale lease cannot write after a newer fencing token is issued; late provider responses cannot overwrite newer task state.
- Crash after claim, crash after provider acceptance, ambiguous provider response, duplicate delivery, and restart recovery are exercised.
- Tenant A cannot read or mutate tenant B; VERIFY-only cannot claim or dispatch; API roles and service_role cannot execute worker-only functions.
- Approval binding, task/execution-request binding, idempotency, reconciliation evidence, and audit records are verified.
- Worker shutdown drains safely and leaves recoverable durable state.

The GitHub Security CI verifies local contract/integration harnesses. It does **not** replace these hosted staging acceptance tests.

## Rollback

Disable the worker principal and tenant grants first, stop the worker service, then revoke worker function grants. Preserve durable outbox, lease, and evidence rows for investigation. Do not delete evidence or roll back schema destructively while work may be in flight. Production remains untouched.

## Hosted staging read-only audit (2026-12-07)

Project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`, Tokyo `ap-northeast-1`) was inspected using read-only Supabase project, schema, migration, catalog, and issue checks. Project status is `ACTIVE_HEALTHY`, PostgreSQL `17.12`.

Observed facts:
- No application tables exist in `public`; the `private` schema does not exist. The all-schema inventory contains only Supabase-managed schemas/tables.
- Supabase application migration history is empty.
- No `happy_%` PostgreSQL roles exist.
- No `happy_%` functions exist in the database.
- The catalog connection used by the Supabase management SQL tool reports `current_user = postgres` and `session_user = postgres`. This is a management/admin query context, **not** evidence of the dedicated worker LOGIN or its pooled connection identity.
- Supabase project issue checks report no findings; security, performance, and health checks are complete.

Consequence: there is no deployed worker schema on this staging project against which to validate candidate table columns, FK/composite keys, helper signatures, SECURITY DEFINER owners, RLS policies, grants, or worker LOGIN identity. The current candidate SQL cannot safely be applied as an incremental patch to this empty project without first reviewing and approving the complete prerequisite migration chain. Do not create roles, tables, grants, secrets, or migrations in hosted staging as part of this audit. The next safe action is source-level reconciliation of the full migration chain and exact candidate dependencies, followed by a separately reviewed staging bootstrap plan. A real dedicated LOGIN test must use the intended connection mode and verify `session_user` and `current_user` from the worker's own database session; a dashboard/admin SQL result is insufficient.

## Canonical migration-chain reconciliation (2026-12-07)

The canonical 19-migration chain from PR #13 has now been copied byte-for-byte into this PR #17 branch under `supabase/migrations/`, together with `supabase/config.toml`, the ordered migration manifest, and SHA-256 checksum manifest. This keeps the prerequisite chain visible and reviewable in the same proposed change set; it does not merge PR #13 or apply anything remotely.

The ownership conflict has been corrected in the ledger work:
- Canonical migrations 0003 and 0006 remain the only role-provisioning path for `happy_worker_registry_owner` and `happy_worker_scheduler_rpc_owner`. They grant those NOLOGIN roles to the trusted `postgres` migration executor so SECURITY DEFINER ownership transfers work on hosted Supabase.
- The former PR #17 owner-role candidate is now assertion-only: it verifies the canonical role attributes and the expected migration-executor membership. It no longer creates roles or rejects the intended `postgres` membership.
- Canonical migration 0016 remains the sole definition and ownership authority for `happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)`. The former PR #17 registry-owner candidate is now assertion-only and verifies that the helper remains SECURITY DEFINER, uses `search_path=pg_catalog`, is owned by `happy_worker_registry_owner`, and is executable by the scheduler owner.
- The ledger owner-privilege candidate no longer adds duplicate outbox SELECT/lock policies. It relies on canonical migration 0018's existing tenant-scoped CONTROL/VERIFY policies and outbox grants. The invocation-ledger table and its own RLS policies remain additive.

The PostgreSQL ledger harness now applies the actual canonical role migrations 0003/0006 and worker registry/owner migrations 0015/0016 before the ledger candidate. Its disposable outbox fixture reproduces the relevant CONTROL policy shape from migration 0018; it does not replace the canonical tenant-scope helper. This validates the exact worker identity and tenant-scope helper implementation used by the migration chain, plus the ledger delta, against disposable PostgreSQL.

**Validation still required on this branch:** clean replay of all 19 migrations using Supabase CLI, the full ledger integration after the canonical migrations, and final security workflow success. The canonical 19 migration files were previously replayed successfully on PR #13's isolated branch, but that prior run is not a substitute for replaying this combined PR #17 head. Until the combined CI is green and hosted schema checksums/identity are independently verified, no hosted SQL application is approved.

## Current verified boundary

Latest implementation/test commit verified: `c631d72433bafcc0fdb32bb70cade54c36bd6c50` on `agent/happy-completion-hardening-20261204`. PR #17 remains open, draft, and unmerged.

- HAPPY PostgreSQL security integration workflow #1013: **SUCCESS** on commit `c631d72`. All nine steps passed, including the updated execution invocation ledger integration harness.
- The ledger harness applied the actual NOLOGIN owner-role bootstrap candidate, actual worker principal registry candidate, and actual owner-privilege/tenant-policy helper candidate. It did not define a test-only `happy_worker_tenant_scope_policy` substitute.
- The ledger test reported: `PostgreSQL execution invocation ledger integration: PASS (isolated PostgreSQL only)`. It exercised outbox row scoping/locking, CONTROL and VERIFY separation, claim/duplicate behavior, claim-token fencing, completion/cache, digest conflict, crash-recovery non-replay, cross-tenant denial, and concurrent claims.
- HAPPY security validation workflow #2263: **SUCCESS** on the same commit. TypeScript, security harnesses, tenant persistence contracts, worker scheduler draft contract, shell syntax, PostgreSQL RLS/CAS, worker registry integration, orchestration tests, ESLint, dependency audit, and production build passed.
- ESLint: **0 errors, 23 warnings**. Dependency audit: **0 vulnerabilities**. Production build completed successfully.
- The PostgreSQL workflow logs include expected negative-test errors (permission denials, invalid state transitions, tenant mismatch, and idempotency mismatch); the scripts asserted these fail-closed outcomes and completed successfully.
- Hosted staging Supabase project was last inspected Dec 6: **ACTIVE_HEALTHY**, PostgreSQL 17.12; 0 application migrations, 0 tables across checked `public` and `private` schemas, and 0 `happy_%` roles. No hosted SQL, roles, or grants have been applied.
- AWS staging resources previously inspected remain isolated staging resources only. No ECS task definition/service or worker has been deployed; no ECR image has been pushed.
- Production remains untouched. PR #17 has not been merged.

These checks prove the current source commit's GitHub Actions results and the disposable PostgreSQL fixture integration. They do **not** prove the hosted staging schema, a live dedicated PostgreSQL LOGIN/pool, hosted grants and function ownership, authenticated Founder Dashboard behavior, Vercel OIDC configuration, real-provider idempotency, or an ECS worker deployment. All SQL candidates remain drafts; no staging database writes or production changes were made. Do not mark the worker operational until the complete hosted staging acceptance evidence above is recorded.
