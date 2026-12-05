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
4. Confirm the database owner can create a restricted `happy_worker_registry_owner` NOLOGIN role. Review the required SELECT/row-lock privileges and RLS policies; do not substitute `service_role`, a superuser, or an RLS-bypass worker LOGIN.
5. Keep OIDC issuer, subject, audience, environment, JWKS URL, PostgreSQL credentials, and provider credentials in the target secret manager only. Never commit them to this repository or expose them to browser bundles.

## Database activation order

Review each candidate SQL file against the actual staging schema before applying it. These files are drafts, not migrations:

1. `supabase/drafts/20261121_authenticated_tenant_context_rpc_candidate.sql` — establish the authenticated tenant-context RPC only after its dedicated function-owner and privilege model has been reviewed.
2. `supabase/drafts/20261122_worker_principal_registry_candidate.sql` — registry tables and worker identity/scope guards.
3. `supabase/drafts/20261123_worker_registry_helper_grant_candidate.sql` — restricted helper grants.
4. `supabase/drafts/20261122_worker_scheduler_rpc_candidate.sql` — transactional claim, heartbeat, outbox, outcome, and reconciliation operations.
5. `supabase/drafts/20261123_worker_scheduler_rpc_grant_candidate.sql` — worker-only execution grants.
6. `supabase/drafts/20261204_worker_tenant_scope_list_candidate.sql` — bounded active CONTROL tenant-scope discovery.
7. `supabase/drafts/20261204_worker_tenant_scope_list_grant_candidate.sql` — discovery execution grant only to activated CONTROL worker logins.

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

## Current verified boundary

Latest source commit verified: `000aac4d34b9ebba48501f53c3516cea40dcba3d` on `agent/happy-completion-hardening-20261204`.

- HAPPY security validation workflow #2213: **SUCCESS** on commit `000aac4`.
- HAPPY PostgreSQL security integration workflow #967: **SUCCESS** on commit `000aac4`.
- `happy-base` Vercel Preview deployment: **READY**, deployment `dpl_Bbcwotg9maUfrPwvsCd1X5HtpiFy`, immutable URL: https://happy-base-1vh20rlxs-razanaushad974-3236s-projects.vercel.app
- Preview smoke checks: `/`, `/login`, `/workspace`, and `/founder` returned HTTP 200; protected workspace/founder pages resolved to `/login` without a session. `/api/founder/tenants` returned HTTP 401 `UNAUTHENTICATED` without a session. `/api/founder/dashboard` returned HTTP 405 for GET, as expected for its POST-only contract. No authenticated dashboard or tenant-discovery flow was exercised.
- Hosted staging Supabase project: **ACTIVE_HEALTHY**, PostgreSQL 17.12; **0 application migrations**, **0 tables** across the checked `public` and `private` schemas, and **0 `happy_%` roles** at the time of inspection. Security, performance, and health checks completed with no reported findings at that time.
- AWS/ECS: no AWS infrastructure-management access is connected to this execution environment; no AWS resources or ECS worker were provisioned.

These checks prove the source commit's GitHub Actions results, unauthenticated preview smoke checks, and the stated point-in-time hosted project observations only. They do **not** prove hosted staging schema, a live dedicated PostgreSQL LOGIN/pool, applied SQL/grants, authenticated Founder Dashboard behavior, Vercel OIDC configuration, provider idempotency, or an ECS worker deployment. All SQL candidates remain drafts; no staging database writes or production changes were made. Do not mark the worker as operational until the complete hosted staging acceptance evidence above is recorded.
