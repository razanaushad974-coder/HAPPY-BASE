# HAPPY Node PostgreSQL worker — staging activation runbook

**Status: documentation/preflight only. No hosted database, role, credential, deployment, or grant has been changed.**

This runbook converts the source-level Node worker into a controlled staging activation. It is intentionally operator-gated: a green CI run is not evidence that Supabase's pooler authenticates as the intended dedicated PostgreSQL LOGIN.

## Current source-level evidence

The Node PostgreSQL worker bootstrap and its isolated PostgreSQL 17 contracts were validated on PR #14 head `6a7a02b88b0900dd99fea2e89986ccefb5d2ca64` (run #1959, ID `46122087927`). PR #15 subsequently adds durable orchestration/persistence checks, trusted verification-envelope binding, worker snapshot integrity and recovery guards, approved CRITICAL-risk dispatch, stack-safe deep dependency cycle detection (12,000-task regression), per-mission task grouping, and Hindi/Hinglish negated-action recognition. The current PR #15 head at this update is `f2fe722ec6a2ecac9c72a25a74a3efb70a7cd853`; GitHub Actions run #2046 (ID `46626768559`) completed successfully on that exact SHA. The two Vercel Preview status checks (`happy-base` and `happy.digi`) also report success on that exact SHA. These results validate repository CI and preview builds only; they do not establish hosted staging readiness, worker activation, or production deployment.\n
- TypeScript and the complete security harness suite.
- Async tenant persistence/provider contracts.
- PostgreSQL tenant RLS/CAS integration.
- PostgreSQL worker principal and tenant-grant page integration on disposable PostgreSQL 17.
- Worker scheduler CONTROL/VERIFY RLS probe.
- Async memory, state, evidence, and verification contracts.
- Orchestration tests, ESLint, dependency audit, and production build.

These checks validate source behavior and isolated PostgreSQL fixtures. They do **not** validate a hosted Supabase pooler, hosted identity issuer, staging database, or real external provider dispatch.

Run #2046 (ID `46626768559`) is the latest complete repository security-validation workflow verified for PR #15 head `f2fe722ec6a2ecac9c72a25a74a3efb70a7cd853`; conclusion: success. The immediately preceding run #2045 was cancelled after a subsequent push and is not a failed validation. The latest exact-head Vercel Preview checks for `happy-base` and `happy.digi` both report success. All of these are source/CI/preview evidence only; none satisfies any hosted activation gate below.\n
## Activation gates — keep this order

### Gate 0 — establish a staging-only change window

Before touching staging, the project owner/operator must explicitly approve:
- the exact Supabase staging project and database endpoint;
- the exact worker LOGIN role name: `happy_worker_staging_ai`. The separate `happy_worker_dispatch` role is a NOLOGIN privilege group, not a database login;
- the exact identity issuer, audience, JWKS URI, subject, owner/project claims, environment, and capabilities;
- the exact SQL candidate commit/hash to review;
- the exact provider adapter and idempotency behavior for a non-production smoke test.

Do not use production project references, production credentials, or production provider accounts for this procedure. Do not paste database URLs, passwords, bearer tokens, private keys, or raw workload credentials into ChatGPT, GitHub issues, logs, or PR comments.

### Gate 1 — provision trusted workload identity outside the application request path

The Node host must supply all of these independently:
1. A credential source that reads a platform-attested workload credential from a host-only identity channel. It must not read request bodies, query parameters, user Authorization headers, or caller-controlled forwarded headers.
2. A cryptographic verifier that checks signature, issuer, audience, expiry, not-before, token lifetime, exact subject, and the required signed workload claims. JWKS refresh and key rotation must fail closed.
3. A separate policy allowlist that pins the exact issuer, audience, staging environment, subject, and only the required capabilities (normally CONTROL and VERIFY for the grant scanner).
4. A secret-manager callback for any verifier bearer token. Never put secret values in public deployment variables or source control.

The repository exports `createNodeTrustedWorkerIdentityResolver()`; this is a composition boundary, not a provisioned identity. A fake verifier in a unit test is not workload attestation.

**Gate 1 evidence:** host operator records the identity provider's configuration/version and successful positive/negative identity tests in the private deployment record. Only non-secret identifiers and pass/fail evidence belong in the PR.

### Gate 2 — verify the actual PostgreSQL LOGIN through the intended pooler

Provision/enable the exact dedicated `happy_worker_staging_ai` LOGIN through the approved database administration process. The hosted role currently exists but is NOLOGIN. The separate `happy_worker_dispatch` role must remain NOLOGIN and act only as the narrowly privileged RPC group. The worker LOGIN must be non-superuser, non-owner, NOINHERIT at the role-attribute level, non-BYPASSRLS, with no role-creation/database-creation privileges. Its only intended membership is `happy_worker_dispatch` with explicit membership options `INHERIT TRUE, SET FALSE`; verify this exact membership rather than granting broad roles. Do not use `service_role`, `postgres`, a human login, or a shared application role.

Configure the staging host's secret manager with the dedicated worker connection string. The Node staging host example and the manual GitHub Actions principal-preflight workflow use `HAPPY_STAGING_WORKER_DATABASE_URL`. Configure that exact name as a protected GitHub Environment secret only after the staging LOGIN and connection path are approved. The script intentionally blocks with exit status 3 when the secret is absent; do not treat that blocked result as a database failure.

From the **same network path, pooler endpoint, TLS mode, and connection options** that the worker will use, run this read-only diagnostic as the worker connection:

```sql
begin read only;
select
  session_user,
  current_user,
  current_setting('role') as active_role,
  current_database() as database_name,
  current_setting('transaction_read_only') as transaction_read_only;
rollback;
```

Expected result:
- `session_user` is exactly `happy_worker_staging_ai`.
- `current_user` is exactly `happy_worker_staging_ai` outside SECURITY DEFINER execution.
- `active_role` is `none` (or the platform's documented equivalent showing no role switch).
- This is the intended staging database and the transaction is read-only.

If the pooler reports `service_role`, `postgres`, another role, or an unexpected role switch, **stop**. Do not compensate by changing the expected role in application config. Resolve the pooler authentication mapping first.

Before enabling the dedicated LOGIN, verify its role attributes and its one intended privilege-group membership with this read-only catalog query (PostgreSQL 17):

```sql
select
  member.rolname as worker_login,
  member.rolcanlogin as login_enabled,
  member.rolinherit as role_inherit_attribute,
  member.rolsuper as is_superuser,
  member.rolcreatedb as can_create_database,
  member.rolcreaterole as can_create_role,
  member.rolreplication as can_replicate,
  member.rolbypassrls as bypasses_rls,
  granted.rolname as granted_group,
  membership.inherit_option,
  membership.set_option,
  membership.admin_option
from pg_catalog.pg_auth_members membership
join pg_catalog.pg_roles member on member.oid = membership.member
join pg_catalog.pg_roles granted on granted.oid = membership.roleid
where member.rolname = 'happy_worker_staging_ai';
```

Expected: exactly one row for the intended membership in `happy_worker_dispatch`; role-level `rolinherit=false`, all privilege-escalation flags false, `inherit_option=true`, `set_option=false`, and `admin_option=false`. Before the separately approved activation change, `login_enabled=false`; after that change, verify it becomes true and immediately repeat the pooler principal diagnostic. Any extra membership or unexpected role attribute is a stop condition.

Capture only the role names, database/environment label, timestamp, and pass/fail in the private deployment record. Never capture or share the connection string.

### Gate 3 — review and apply the SQL candidate only in staging

Candidate: `supabase/drafts/20261127_worker_tenant_grant_page_rpc_candidate.sql`.

It is a draft, not a migration. Before applying:
- review the exact file at the approved commit;
- verify the existing `happy_worker_registry_owner` role and the helper functions' ownership/privileges;
- confirm the function uses `session_user`-derived principal identity, exact selector matching, CONTROL capability, active canonical memberships, row locks, and bounded keyset pagination;
- confirm the candidate revokes direct EXECUTE from PUBLIC, anon, authenticated, service_role, and any existing `happy_worker_*` roles;
- confirm the candidate contains **no** EXECUTE grant to a worker;
- confirm the owner role is NOLOGIN and receives only the required column-level read/update privileges.

Apply only after separate explicit staging approval, using the team's controlled migration/DBA procedure. Do not add this draft to the production migration chain merely to make CI green.

After application, inspect the function owner and ACL before granting anything:

```sql
select
  p.oid::regprocedure as function_signature,
  owner_role.rolname as function_owner,
  owner_role.rolcanlogin as owner_can_login,
  owner_role.rolsuper as owner_is_superuser,
  acl.grantee_role,
  acl.privilege_type,
  acl.is_grantable
from pg_catalog.pg_proc p
join pg_catalog.pg_namespace n on n.oid = p.pronamespace
join pg_catalog.pg_roles owner_role on owner_role.oid = p.proowner
left join lateral (
  select
    case when x.grantee = 0 then 'PUBLIC' else grantee_role.rolname end as grantee_role,
    x.privilege_type,
    x.is_grantable
  from pg_catalog.aclexplode(
    coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
  ) x
  left join pg_catalog.pg_roles grantee_role on grantee_role.oid = x.grantee
) acl on true
where n.nspname = 'private'
  and p.proname = 'happy_worker_list_tenant_grants';
```

Expected before the worker grant:
- owner is the approved NOLOGIN, non-superuser registry owner;
- there is no EXECUTE for PUBLIC, anon, authenticated, service_role, or any worker LOGIN;
- no unexpected owner or grantor exists.

The hosted design uses `happy_worker_dispatch` as a NOLOGIN privilege group: it currently has 18 reviewed private worker-RPC EXECUTE grants and no direct table/view privileges. The dedicated LOGIN `happy_worker_staging_ai` inherits those scoped grants only through its verified `INHERIT TRUE, SET FALSE` membership. Do not grant the RPCs directly to the LOGIN, PUBLIC, anon, authenticated, service_role, or any wildcard worker role. Before activation, recheck the exact function ACLs, role membership options, and zero direct table/view privileges; record the results.

### Gate 4 — validate principal registration and grant-page behavior

Use only staging test fixtures and the exact verified worker LOGIN. Confirm:
- the DB registry row binds the LOGIN, issuer, subject, audience, environment, and capabilities;
- the principal is enabled and not revoked;
- the tenant grant is enabled and limited to the intended test organization/workspace/user;
- organization, workspace, organization membership, and workspace membership are active;
- the grant page returns only that authorized scope and obeys the page-size/cursor contract;
- disabling/revoking the grant or membership immediately removes it from subsequent scans;
- the worker cannot directly SELECT registry or tenant-grant tables;
- the worker cannot access another tenant by changing a supplied selector or cursor.

Do not seed or mutate real customer tenant grants for this test. Use a designated staging-only fixture and remove it through the approved cleanup process after evidence capture.

### Gate 5 — first dispatch smoke test (staging only)

Before running the host:
- confirm the host uses the same pool instance for broker operations and shutdown;
- confirm concurrency is one and `maxTenants` is between 1 and 20;
- confirm provider calls are idempotency-key gated and the provider is a staging/test adapter;
- confirm leases, heartbeats, fencing, durable outcomes, and reconciliation evidence are enabled;
- confirm SIGTERM/SIGINT aborts between operations, waits for an in-flight operation to settle, removes listeners, and closes that exact pool;
- confirm an ambiguous provider outcome is reconciled, not blindly retried.

For the first smoke test, start one bounded daemon session with `maxBatches=1`, `maxTenants` between 1 and 20, and `pollIntervalMs` between 100 and 60,000. This intentionally performs at most one batch. After that passes, a staging-only bounded session may use `maxBatches` 1–100 and the same poll interval bounds; batches are sequential and never overlap. At the cap, the process returns `MAX_BATCHES_REACHED` and closes its pool. An external supervisor may start a fresh bounded session only under a separately reviewed staging restart policy. Do not configure an unbounded loop or automatic unlimited restarts. Capture operation ID, tenant fixture ID, idempotency key hash (not secret material), result status, fencing/lease evidence, and reconciliation result. Do not run a continuous scheduler until separate cross-process concurrency, restart, crash-recovery, and operational alerting plans have been reviewed.

## Bounded Node worker session contract

The Node host exposes two separate entrypoints:
- `runNodePostgresWorkerHost()`: one bounded batch, then listener cleanup and pool close.
- `runNodePostgresWorkerDaemonHost()`: sequential polling over the same pool for a configured `maxBatches` (1–100) and `pollIntervalMs` (100–60,000 ms), then listener cleanup and pool close.

Both stop on SIGINT/SIGTERM, wait for an in-flight bounded operation to settle, and do not retry DENIED, NOT_CONNECTED, STOPPED, or ambiguous provider outcomes. The daemon returns `MAX_BATCHES_REACHED` when it reaches its cap so the external process supervisor can decide whether a new bounded session is permitted. The code does not provide an unbounded daemon, cross-process lease coordination beyond the existing durable worker protocol, or an operational restart controller. Initial staging validation must use `maxBatches=1`.

## Stop conditions

Stop immediately and do not grant or dispatch if any of these occur:
- identity verification returns DENIED or NOT_CONNECTED;
- `session_user` or `current_user` differs from the exact expected LOGIN;
- registry subject/issuer/audience/environment/capabilities mismatch;
- SQL owner or ACL differs from the reviewed least-privilege expectation;
- tenant scope, membership, cursor, or principal binding is ambiguous;
- provider idempotency or durable outcome evidence is unavailable;
- a test would touch production data or a production provider.

## Evidence and status reporting

Record each gate as PASS/FAIL/BLOCKED with timestamp, commit SHA, staging project label, and operator. Keep secret values out of the evidence. A successful CI run is recorded as **source-level/isolated integration PASS** only. Mark hosted activation complete only after Gates 0–5 have independently passed in staging.

## Host discovery checkpoint — 2026-11-27

Read-only inventory of the connected Vercel team found four HAPPY application projects. No dedicated worker service or active persistent worker sandbox was identified. The only worker-named sandbox, `happy-worker-deps-check`, is stopped, non-persistent, and its command history shows dependency inspection/installation only; it is not a running worker host. The `happy-base` project has only branch-scoped Supabase preview configuration and no worker database URL or trusted-identity configuration in its visible environment-variable metadata. This is evidence about the inspected Vercel team scope only; it does not rule out a separately managed host outside that scope.

No sandbox was resumed or created, no environment-variable values were decrypted, and no host credentials were read or changed.

## GitHub Actions staging identity preflight — 2026-11-27

A first staging-host candidate is now implemented as an **ephemeral GitHub-hosted runner identity preflight**, not as an active database worker:

- Workflow: `.github/workflows/happy-staging-worker-oidc-preflight.yml`.
- Verifier: `scripts/security/github-actions-staging-worker-oidc-preflight.mjs`.
- Trigger: push to this staging-activation branch when either preflight file changes, or manual `workflow_dispatch`.
- Job environment: `happy-staging-worker`.
- OIDC audience: `happy-staging-worker`.
- Pinned repository: `razanaushad974-coder/HAPPY-BASE` (repository ID `1368712889`, owner ID `285602201`).
- Pinned ref: `refs/heads/docs/staging-worker-activation-runbook`.
- Pinned immutable subject: `repo:razanaushad974-coder@285602201/HAPPY-BASE@1368712889:environment:happy-staging-worker`.

The first successful runner validation is GitHub Actions run #5 — PASS on commit `18219be38b901ebebca2de7f4fefc49da463fe63` (run ID `46020351704`): signature verification and all pinned claims passed. Earlier attempts failed closed because the expected subject used the legacy mutable repository-name form; the actual immutable subject includes owner/repository IDs, which are now pinned exactly. The successful run confirms only GitHub OIDC identity, not database access or worker activation.

The preflight obtains a short-lived GitHub Actions OIDC token from the runner-provided request endpoint, verifies its RS256 signature against GitHub's published JWKS, and checks exact issuer, single audience, subject, repository IDs, ref, workflow ref, environment, event type, and token time bounds. It prints only non-secret identity labels and explicit `database_connected=false` / `worker_dispatch_executed=false` markers.

This is a **candidate host identity proof only**. It does not:
- prove that the staging environment has required-reviewer protection configured;
- provide a PostgreSQL pool, the dedicated `happy_worker_staging_ai` LOGIN, or the same-pooler principal diagnostic;
- implement the database bridge from GitHub OIDC identity to the dedicated PostgreSQL LOGIN;
- deploy the tenant-grant RPC, create registry rows, grant EXECUTE, or run a task/provider;
- establish durable replay/revocation state for GitHub OIDC tokens.

The workflow intentionally has no database URL, database secret, provider credential, or deployment permission. Do not add those until the identity-to-database bridge, exact staging DB principal, SQL owner/ACL, and separate staging approval have been reviewed. A successful preflight must be recorded as **OIDC identity PASS only**, never as worker activation.

## Read-only staging PostgreSQL principal diagnostic

A second, **manual-only** workflow is now available: `.github/workflows/happy-staging-worker-db-principal-preflight.yml`. It first revalidates the same pinned GitHub OIDC identity, then runs `scripts/security/hosted-worker-postgres-principal-readonly.sh` only when the GitHub Environment secret `HAPPY_STAGING_WORKER_DATABASE_URL` exists.

The diagnostic uses the supplied staging pooler URL for exactly one `BEGIN READ ONLY` / `SELECT` / `ROLLBACK` transaction. It requires:
- `session_user = happy_worker_staging_ai`;
- `current_user = happy_worker_staging_ai`;
- `current_setting('role') = none`;
- `transaction_read_only = on`.

If the secret is absent, it prints `BLOCKED_SECRET_NOT_CONFIGURED` and does not attempt a database connection. The script exits with status `3` so GitHub Actions cannot report a green workflow for a blocked principal gate; this is an intentional BLOCKED result, not evidence of a database failure. If configured, the URL must point only to the approved staging pooler and authenticate as the exact dedicated worker LOGIN. The secret value must be added directly by the operator in GitHub Environment `happy-staging-worker`; never paste it into ChatGPT, PRs, workflow logs, or source control. Configure required environment reviewers before adding the secret or manually dispatching the diagnostic.

This workflow is still read-only. It does not create roles, tables, migrations, grants, registry records, tenant fixtures, or dispatch tasks. A PASS proves only the PostgreSQL principal through that exact connection path; it does not authorize SQL candidate deployment or worker activation.

## Current outstanding external dependencies

- Staging worker database URL/secret is not confirmed provisioned.
- The dedicated `happy_worker_staging_ai` role exists in hosted staging but remains NOLOGIN; the hosted pooler `session_user/current_user` diagnostic has not been run.
- Trusted workload credential source, issuer/JWKS, and exact staging subject are not provisioned by this repository change.
- Tenant-grant RPC candidate has not been deployed to hosted staging; hosted EXECUTE remains withheld.
- No real Node worker dispatch or bounded poller has been deployed; the source-level daemon is only a bounded session. Cross-process concurrency control and an operational crash-recovery/restart supervisor remain unprovisioned.
- No production action is authorized by this runbook.


## Latest validation and hosted staging inventory — 2026-11-30 (supersedes earlier "latest" references above)

The historical run numbers above are retained as an audit trail. The latest PR #15 head is `d905e6428ce1b54cd195ef535cb0b2cf7033d013`. GitHub Actions security validation run #2008 (run ID `46378705021`) completed **SUCCESS** on that exact head; all 29 workflow steps passed, including TypeScript, security harnesses, multilingual command/context tests, persistent-memory validation, scheduler snapshot integrity tests, PostgreSQL integration, ESLint, dependency audit, and production build. Both Vercel Preview checks, `happy-base` and `happy.digi`, also report **SUCCESS** on that exact head. These are Preview checks, not a production deployment. The PR description was refreshed with this evidence; no application code was changed by that metadata update.

The latest PR #9 orchestration head is `c8fc9a62df85dbb2e178634ba0546b62fd2e366b`; GitHub Actions security run #1978 (run ID `46281758018`) and PostgreSQL integration run #812 (run ID `46281752791`) both completed **SUCCESS** on that head. PR #9, PR #13, PR #14, and PR #15 remain open, Draft, and unmerged as of this inventory. No merge or production deployment is implied by these checks.

A read-only recheck of Supabase staging project `happy-worker-staging` (project ref `kcbbfwtvkjepvtbmbrse`) on 2026-11-30 returned:
- Project status: `ACTIVE_HEALTHY`; PostgreSQL `17.12.0.000`.
- Tables in `public` and `private`: none.
- Applied Supabase migrations: none.
- Roles `happy_worker_dispatch`, `happy_worker_registry_owner`, and `happy_tenant_scope_rpc_owner`: none found in `pg_catalog.pg_roles`.

Therefore the hosted staging principal gate remains **BLOCKED**. The absence of these roles/tables/migrations is an observed staging state, not a successful principal test. Do not run the manual database preflight until an authorized operator provisions the exact dedicated LOGIN and configures the protected GitHub Environment secret `HAPPY_STAGING_WORKER_DATABASE_URL`. Do not apply the SQL candidate, grant EXECUTE, create tenant fixtures, or dispatch a task until the preceding gates and explicit staging approvals pass.

No hosted database writes, role creation, migration application, grants, secret reads/changes, worker deployment, or production action were performed during this recheck.


## Latest validation and hosted staging checkpoint — 2026-12-01 (supersedes earlier "latest" references above)

The current PR #15 head is `089a32f7d33cbcc599da5d738a45990bc9e3bfb4`. GitHub Actions run (ID `46449887170`) completed **SUCCESS** on that exact head. All 29 main validation steps passed: locked dependency installation, TypeScript, security harnesses, English/Hindi/Hinglish command intent, Hindi/Hinglish context reference resolution, async tenant persistence and provider contracts, PostgreSQL tenant adapter and reconciliation evidence contracts, shell syntax, missing-secret/no-connection guard, static staging migration draft preflight, worker scheduler contract, PostgreSQL RLS/CAS and worker principal/tenant-grant integration, CONTROL/VERIFY RLS probe, async memory/state/evidence/verification contracts, orchestration and mission harnesses, ESLint, dependency audit, and production build. Both Vercel Preview checks (`happy-base` and `happy.digi`) report **SUCCESS** on this exact head. These are CI and Preview validations only; they do not establish hosted worker activation or production deployment.

PR #15 remains **OPEN, DRAFT, and UNMERGED**. No merge or production deployment was performed.

The latest previously recorded read-only hosted staging inventory (2026-11-30) remains the last confirmed database state: no public/private tables, no applied Supabase migrations, and no `happy_worker_dispatch`, `happy_worker_registry_owner`, or `happy_tenant_scope_rpc_owner` roles. No new hosted database mutation or principal preflight was performed as part of this validation. Accordingly, hosted staging activation remains **BLOCKED** pending the authorized operator's dedicated LOGIN provisioning and protected `HAPPY_STAGING_WORKER_DATABASE_URL` configuration, followed by the ordered gates in this runbook.


## Latest hosted staging checkpoint — 2026-12-12 (supersedes older inventory sections)

Read-only verification against Supabase project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`) found:

- Project `ACTIVE_HEALTHY`; PostgreSQL 17.12; 33 migrations recorded, including `worker_login_role_0031`.
- Canonical organization/workspace/membership and tenant runtime tables exist with RLS enabled. The staging project is not blank; the 2026-11-30 inventory above is historical only.
- Roles `happy_worker_dispatch`, `happy_worker_staging_ai`, `happy_worker_registry_owner`, and `happy_tenant_scope_rpc_owner` exist. All remain NOLOGIN and non-superuser. `happy_worker_staging_ai` is a member of `happy_worker_dispatch` with membership options `INHERIT TRUE, SET FALSE`; the LOGIN is not enabled.
- `happy_worker_dispatch` has 18 reviewed private EXECUTE grants and zero direct table/view privileges. It also has EXECUTE on one public trigger-guard function; that function is trigger-only. No direct table/view access was found for the dispatch role.
- Worker principal registry: 0 rows; worker tenant grants: 0 rows; dispatch outbox: 0 rows; execution invocation ledger: 0 rows. No worker principal or tenant grant is activated.
- The exact Supabase pooler `session_user/current_user` test has not passed for `happy_worker_staging_ai`. No worker DB URL secret was read or supplied to this audit.

Read-only AWS staging inventory (account `388439401318`, region `ap-southeast-2`) remains non-operational: ECS cluster is ACTIVE but has zero services/running/pending tasks; no task definition exists for the worker family; no `happy/staging/worker/` Secrets Manager secret exists; the worker security group has no egress rules; there is no NAT gateway. An S3 Gateway endpoint alone does not provide the required Supabase pooler connectivity. The egress reconciler is source-tested but not deployed. No worker is running.

Therefore the next gates are: enable the exact dedicated LOGIN only through the approved staging DBA procedure; verify the actual pooler session identity; provision the exact-ARN secret and trusted ECS task identity; deploy destination-restricted egress within the staging cost cap; then deploy one bounded worker and run the tenant-isolation/idempotency/recovery smoke tests. No hosted database or AWS mutation was performed by this audit. Production remains untouched.
