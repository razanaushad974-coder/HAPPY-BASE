# Current staging revalidation — 2026-12-30

This section supersedes earlier hosted-connectivity and migration-ledger claims below for this read-only revalidation.

## Supabase staging

- Project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`) is `ACTIVE_HEALTHY`, PostgreSQL `17.12.0.002`.
- The hosted migration API returned **39 entries**, ending with migrations `0032` through `0036` (atomic mission graph, authenticated mission approvals, execution request/task binding, founder inbox, immutable task contract). These are confirmed in the hosted migration ledger; source filename timestamps still do not map one-to-one to server-generated ledger versions.
- Inspected tenant, execution, outbox, lease, evidence, and worker tables have RLS enabled. All inspected row counts are currently zero, including organization/workspace memberships, execution requests, task leases, dispatch outbox, worker principal registry, worker tenant grants, and invocation ledger.
- Security lint warnings remain: leaked-password protection is disabled; authenticated-callable SECURITY DEFINER functions require per-function authorization review; an RLS init-plan performance warning is present. No blanket ACL change was made.
- This was a read-only audit. No tenant, membership, worker identity, tenant grant, secret, or execution row was created. No DDL/grant change was made during this revalidation.

## Exact-head source checks

PR #66 head `8f7786d3dafbe22ab57aee6cfe2a1c32f129f13b` remains open/unmerged. The following exact-head runs completed successfully:

- HAPPY CI: [52734084699](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084699).
- AWS worker container validation: [52734084547](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084547).
- PostgreSQL security integration: [52734084555](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084555).
- Canonical PostgreSQL 17 migration/ledger replay: [52734084587](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084587).

These are CI/disposable-database results only; they do not prove a live founder-to-worker execution.

## Activation status

**BLOCKED — live worker activation and full end-to-end acceptance are not established.** A real founder-authenticated tenant and memberships, dedicated worker LOGIN and verified `session_user`/`current_user`, worker principal and tenant grants, trusted AWS workload identity, least-privilege secrets/network, live provider dispatch, and persisted evidence/verification acceptance remain outstanding. AWS Organizations SCP restrictions remain an external provisioning blocker. Production remains untouched.

---

# Current revalidation — 2026-12-23 (supersedes earlier snapshots for current readiness)

This section records the latest checks available on 2026-12-23. Older dated sections below remain historical evidence and must not be treated as a fresh current-state check.

## Hosted Supabase

- Project: `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`), region `ap-northeast-1`.
- The Supabase control plane reported `ACTIVE_HEALTHY`, PostgreSQL `17.12.0.000`.
- A read-only SQL connectivity probe (`SELECT current_user, session_user, current_database(), version(), now()`) timed out. Migration/table listing also timed out in the latest checks.
- Therefore current hosted schema, migration ledger, role grants, dedicated worker LOGIN/session identity, and tenant data are **not freshly verified**. Historical successful migration/catalog checks below remain historical only; they do not establish current connectivity or readiness.
- No hosted DDL, grants, inserts, or migration writes were performed during this revalidation. Do not retry bulk migration push or infer that the 31-file local source chain is applied remotely.

## AWS staging

- AWS identity lookup succeeded for account `388439401318`.
- ECS cluster listing and ECR repository description were denied by an explicit AWS Organizations SCP (`p-t80njdh8`, policy under organization `o-xxle4127tu`).
- The deny is an organization-level control and is not overridden by the assumed `AccountFullAccessRole`.
- No AWS resource mutation, ECS task launch, ECR publication, IAM change, or network change was attempted. Staging worker deployment remains blocked until the AWS Organizations administrator grants the narrowly scoped staging permissions.

## Source validation

- Integration branch: `integration/durable-worker-fenced-runtime`.
- PR: [#63](https://github.com/razanaushad974-coder/HAPPY-BASE/pull/63), still Draft/open/unmerged.
- Exact validated source commit: `70edf3dfba3c69a848a885620298123916b13de0`.
- HAPPY CI run [51365564392](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/51365564392): **PASS** — lint, TypeScript, security/contract tests, and production build.
- AWS worker container validation run [51365564579](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/51365564579): **PASS** — image build, non-root runtime, and entrypoint checks. Image was not published or deployed.
- Isolated Supabase PostgreSQL 17 migration/ledger replay run [51365564360](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/51365564360): **PASS** — clean replay and worker/JWT tenant-isolation checks. The optional generated-ledger commit step was skipped; no hosted migration/write is implied.
- Latest code also remounts the Workspace memory panel when the verified organization/workspace changes, clearing stale tenant memory UI state. Server-side membership and tenant checks remain authoritative.
- These are exact-commit CI and disposable local database validations. They do not prove hosted Supabase connectivity, AWS ECS provisioning, live provider dispatch, or full end-to-end readiness. Vercel preview build-rate-limit failures are not source test results.

## Activation decision

**BLOCKED — no end-to-end hosted worker activation is established.** Required gates remain: live database connectivity and migration-ledger reconciliation; real founder-authenticated tenant and active memberships; dedicated worker LOGIN and principal registration; verified database `session_user` and `current_user`; least-privilege secrets and AWS task permissions; destination-restricted network path within the ₹1,000/month ceiling; and hosted tenant-isolation, approval, fencing, crash-recovery, provider-idempotency, and reconciliation acceptance tests.

Production remains untouched.

---

# Current verified staging state — 2026-12-10 (supersedes older snapshots below)

This is the current evidence snapshot for isolated staging only. It supersedes earlier statements in this file that migration 0030 was only a candidate, and any older CI/image/migration counts.

## Source and CI

- Staging branch: `agent/happy-multi-provider-ai-20261208`; verified branch HEAD: `eb18b82cc51448ee79326212c72b19ab1003589b`.
- HAPPY CI run #138 (`48583843909`) completed **SUCCESS**: lint, TypeScript, security/contract tests, and production build passed.
- Staging worker image workflow #18 (`48583843669`) completed **SUCCESS**: immutable commit image built and pushed to ECR. This is image publication only, not worker deployment.
- ECR repository: `happy-staging-worker`, region `ap-southeast-2`; tag `eb18b82cc51448ee79326212c72b19ab1003589b`; digest `sha256:3cca4d4708be976c4e0099be4533ae4dd678a2046df4f82e89c9d6b77a33f27`.
- No PR merge, main-branch change, or production deployment is included in this evidence.

## Hosted Supabase staging

- Project: `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`), region `ap-northeast-1`, PostgreSQL 17.12.
- Read-only migration ledger verification returned **33 entries**. Latest recorded migration is `20261210154610 / protect_system_records_from_generic_mutation_0030`. Migration 0030 is applied to hosted isolated staging; it is not merely a source candidate.
- Read-only row-count verification returned: organizations **0**, workspaces **0**, organization memberships **0**, workspace memberships **0**, worker principal registry **0**, worker tenant grants **0**, and dedicated `happy_worker_dispatch` LOGIN roles **0**.
- No founder tenant or membership, worker LOGIN, worker principal, or tenant grant was created by this verification.
- Catalog read-back of `happy_update_tenant_record` and `happy_delete_tenant_record` confirmed both remain owned by `happy_tenant_scope_rpc_owner`, `SECURITY DEFINER`, fixed `search_path=pg_catalog`, executable by `authenticated`, and not executable by `anon` or `service_role`. Both reject generic update/delete for `VERIFICATION`, `VERIFICATION_REQUEST`, `EVIDENCE`, `APPROVAL`, and `AUDIT_EVENT` with `SYSTEM_RECORD_MUTATION_REQUIRES_TRUSTED_WORKFLOW`.
- A real founder-authenticated onboarding session and tenant scope are still required. Do not create synthetic tenant IDs or bootstrap using an administrator SQL identity.

## Worker activation decision

**BLOCKED — worker is not operational.** Do not register or start an ECS task until a real authenticated founder tenant exists, the dedicated LOGIN/principal/grants are provisioned through the reviewed staging-only sequence, the actual database `session_user` and `current_user` are verified, required secrets and least-privilege task permissions are configured, a restricted and cost-compliant network path is proven, and hosted tenant-isolation/approval/lease-fencing/crash-recovery acceptance tests pass.

Previously recorded AWS staging evidence remains the last known infrastructure audit: no worker service/task definition was activated, the worker security group was default-deny, and required worker secrets and task-role permissions were absent. Re-run a read-only AWS inventory before any activation decision; do not treat the older AWS snapshot as a fresh Dec 10 audit.

## External email/DNS prerequisite

Resend domain verification for `auth.hpshuddhmasale.online` remains blocked pending publication of the four exact DNS records supplied to the founder in the active conversation. Do not repeatedly retry Supabase email during its rate-limit cooldown. No API key or SMTP secret should be placed in Git or chat.

## Safety boundary

All work in this snapshot is isolated staging. **Production remains untouched.** The approved AWS recurring-cost ceiling remains ₹1,000/month; do not add NAT or broad egress that violates that ceiling/security boundary.

---

## Final worker activation gate recheck — 2026-12-09

After the CI and ECR image publication completed, a fresh read-only AWS check confirmed:
- ECS cluster `happy-staging-worker` is ACTIVE but has 0 running tasks, 0 pending tasks and 0 active services.
- No active task definition exists for the worker family.
- No worker secret exists under `happy/staging/worker/`.
- Dedicated worker security group `sg-020d8b5b34c74159c` still has zero ingress and zero egress rules.

Therefore the immutable image is safely stored in ECR but cannot and must not be launched yet. Worker identity, secrets, destination-restricted network path, and a real founder-authenticated tenant scope remain activation gates. No production changes or additional recurring-cost AWS resources were made.

## Latest CI and immutable worker image verification — 2026-12-09

- HAPPY CI run #102 for commit `873057942d6881e0c4481f57383687ed479b4141` completed successfully: lint, TypeScript, security/contract tests (including the membership-recheck SQL contract test), and production build all passed.
- Worker container validation run #150 for commit `8de204a6ae0759439e3d82792249be4dac8538dc` completed successfully.
- Isolated staging ECR publication run #9 completed successfully for commit `8de204a6ae0759439e3d82792249be4dac8538dc`.
- Read-only ECR `DescribeImages` verified active immutable image tag `8de204a6ae0759439e3d82792249be4dac8538dc`, digest `sha256:0ee4c0ac382aed5f1c88f542e40f47c6ae26afc6b9e6f3f3b6b34533989f6738`, size 194,387,794 bytes, pushed 2026-12-09T07:26:35Z.
- A second HAPPY CI run #105, which includes the same SQL contract test via the package-script update, had passed lint, TypeScript and security/contract tests; production build was still running at this evidence update.

The ECR image is built and stored only. It has not been started as an ECS task; no worker service or task definition has been activated.

## Post-hardening migration ledger verification — 2026-12-09

After applying `execution_request_membership_recheck`, both the Supabase migration API and a direct read-only query of `supabase_migrations.schema_migrations` returned **31 distinct hosted migration versions**, with latest hosted version `20261209072501`. The source migration chain still requires the documented reconciliation process before any CLI `db push`; this additive hosted migration does not authorize a bulk push.

The GitHub branch now includes the migration, its SQL contract test, and registration of that test in `npm run test:security`. On the first CI pass after the SQL change, lint and TypeScript completed successfully and the security/contract suite was still running. The follow-up run for the package-script registration was queued at the time of this evidence update. Worker container validation and staging image publication were also still running; no completion is claimed here.

## Execution-request membership revocation hardening — 2026-12-09

A further read-only inspection found that `resolve_authenticated_execution_request(text)` bound a lookup to `executor_user_id = auth.uid()` but did not re-check the executor's current organization and workspace membership. This could leave a revoked member able to retrieve their own historical request payload.

- Added source migration `20261209120000_0028_execution_request_membership_recheck.sql` and a SQL contract test on the isolated staging PR branch.
- Applied the additive migration to isolated Supabase staging as `execution_request_membership_recheck`.
- The resolver now calls `happy_lock_active_tenant_scope(r.organization_id, r.workspace_id)`, which checks active organization, workspace, organization membership, and workspace membership under share locks.
- Granted EXECUTE on that scope-lock helper only to the resolver's existing dedicated NOLOGIN function-owner role `happy_execution_request_create_rpc_owner`; no grant was made to PUBLIC, anon, or service_role.
- Post-migration catalog verification: resolver remains SECURITY DEFINER with fixed `search_path=pg_catalog`; owner remains `happy_execution_request_create_rpc_owner`; authenticated EXECUTE is true; anon and service_role EXECUTE are false; resolver owner can call the scope-lock helper.
- GitHub Actions for commit `873057942d6881e0c4481f57383687ed479b4141` were observed in progress at verification time (HAPPY CI run #102, worker container validation #148, ECR publish workflow #8, and HAPPY CI push run #101). Do not record these as passing until completed.
- No positive JWT test is possible yet because staging still has no real Auth user or tenant memberships. This migration's static/catalog checks do not replace real revoked-member and active-member JWT integration tests.

This is an additive isolated-staging security hardening only. Production, main branch, PR merge, worker activation, and AWS recurring-cost resources remain untouched.

## Network and secret readiness recheck — 2026-12-09

A further read-only AWS inspection completed successfully in account `388439401318`, region `ap-southeast-2`:

- The staging VPC has **zero VPC endpoints**. Its main route table has only the local route and an Internet Gateway default route; there is no NAT route.
- The dedicated worker security group remains strict default-deny: zero ingress and zero egress permissions.
- `SecretsManager.ListSecrets` succeeded and returned zero entries matching the HAPPY staging worker secret prefix.
- No active ECS task definition exists for the worker family.
- The execution role exists, but no secret values exist for it to retrieve. The task role remains without worker runtime permissions.
- Consequently, there is currently no usable network path from an ECS task to the Tokyo Supabase PostgreSQL endpoint or Gemini HTTPS API. Adding broad Internet egress would violate the approved security boundary; adding a NAT Gateway would exceed the approved ₹1,000/month ceiling. No network or charge-bearing resource was created.

This confirms the ECS task must remain stopped. A destination-restricted egress architecture and secure secrets provisioning must be designed and costed before deployment.

## Read-only SECURITY DEFINER function review — 2026-12-09

A fresh catalog/function-definition audit was run against hosted isolated staging (PostgreSQL 17.12); no database writes or ACL changes were made.

- The public schema contains 18 SECURITY DEFINER functions in the inspected catalog. Twelve are executable by `authenticated`; the other six worker dispatch/reconciliation functions are owned/granted to the database administrator only and are not executable by `anon`, `authenticated`, or `service_role`.
- All 12 authenticated-callable functions have explicit ACLs granting EXECUTE to `authenticated` and their dedicated NOLOGIN function-owner role; catalog privilege checks returned false for `anon` and `service_role`. All inspected public SECURITY DEFINER functions pin `search_path=pg_catalog`.
- The shared private `happy_current_authenticated_user_id()` helper returns `auth.uid()` and is not directly executable by API roles. `happy_lock_active_tenant_scope()` is likewise not directly executable by API roles; its body checks the authenticated UID, active organization, active workspace, active organization membership, and active workspace membership while taking share locks.
- Tenant-record create/read/list/update/delete RPCs bind records to the authenticated UID and call the locked tenant-scope check. Execution-request creation checks caller identity, active tenant scope, same-user mission/task ownership and task-to-mission binding, and creates a pending high-risk founder-approval request. Approval requires a different active founder/admin/owner with active organization and workspace membership. First-tenant bootstrap requires a real authenticated UID and refuses to bypass any prior revoked/incomplete membership.
- Worker-only claim/heartbeat/outcome/reconciliation RPCs are not API-callable; their ACLs are restricted to the database administrator in the current staging catalog. This is not evidence that the worker can log in: `happy_worker_dispatch` remains NOLOGIN.
- **Residual authorization review item:** `resolve_authenticated_execution_request(text)` binds lookup to `executor_user_id=auth.uid()`, but its definition does not re-check current active organization/workspace membership. Consider whether revoked members should retain read access to their own historical execution request payloads; decide and test before activation. No change was made without a product/security decision.
- This is a static catalog/body review only. It does not replace positive and negative tests with real Supabase Auth JWTs, real tenant memberships, or a dedicated worker LOGIN. The 12 Security Advisor warnings therefore remain open, and staging is not declared warning-free.

# HAPPY isolated staging activation evidence

**Environment:** isolated staging only  
**Supabase project:** `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`)  
**Region:** `ap-northeast-1`  
**PostgreSQL:** 17.12  
**Activation date:** 2026-12-08  
**Production:** untouched

## Latest verified state — 2026-12-09 (supersedes prior AWS/worker statements below)

- PR #18 remains **open, Draft, unmerged**. The worker/code commit `3c5befb1ef420f312f25fa06e1d412a15fd0ca6b` passed GitHub Actions runs #48241848262 (HAPPY CI: lint, TypeScript, security/contract tests, production build) and #48241848255 (AWS worker container validation). Documentation-only evidence refresh commits `70bebe724a31256025b9fb4c83c179d9317b877d` and `f7e9482093920893f7284359b618a41175159e52` followed the tested code commit; no workflow run was returned for those docs-only commits. These checks do not imply ECS deployment or worker activation.
- The staging worker image **has been published** to ECR repository `happy-staging-worker` in `ap-southeast-2`. Verified digest: `sha256:1c31ad0947357f8cc2630e1ff5bf77dabccc4a9a75f8f5be7c30df7522cbd09f`; image size 194,387,335 bytes. This supersedes earlier statements that the image was not published.
- ECS cluster `happy-staging-worker` is ACTIVE, but read-only verification found **zero ECS services, zero task definitions, zero running tasks, and zero pending tasks**. No worker has been deployed or started.
- Dedicated security group `sg-020d8b5b34c74159c` has no ingress and no egress rules (default deny). The VPC has no NAT Gateway; its main route table has an Internet Gateway default route. The worker SG currently prevents network egress, intentionally.
- Fresh AWS read-only verification confirms `HAPPYStagingWorkerTaskRole` has no attached or inline IAM policies, and the dedicated worker security group still has no ingress or egress. `HAPPYStagingTaskExecutionRole` retains its narrowly scoped `secretsmanager:GetSecretValue` policy for `happy/staging/worker/*`. `SecretsManager.ListSecrets` completed successfully in `ap-southeast-2` and returned zero secrets matching `happy/staging/worker/`; required worker secrets are therefore not provisioned. ECS remains at zero task definitions, services, and running tasks.
- The Supabase staging catalog was rechecked read-only: both `happy_worker_dispatch` and `happy_tenant_scope_rpc_owner` remain `NOLOGIN`. The hosted migration ledger currently returns 29 entries; its server-generated versions still do not map one-to-one to checked-in CLI migration filenames, so `supabase db push` remains blocked pending supported migration-history reconciliation. The current Security Advisor reports 12 authenticated-callable SECURITY DEFINER warnings; function-level authorization review and real Auth/JWT integration remain required. The dedicated worker LOGIN, password, principal registry row, and tenant grant still do not exist. No Auth user or canonical organization/workspace/membership has been provisioned.
- The worker environment loader requires staging identity fields, ECS task-role credentials, `HAPPY_DB_HOST/PORT/NAME/USER/PASSWORD/TLS_CA_CERTIFICATE`, and `GEMINI_API_KEY`; it pins the database user to `happy_worker_dispatch`, database to `postgres`, port to 5432, and rejects static AWS credentials. Do not create a task definition until every required value is securely provisioned and verified.
- The staging Supabase project is in Tokyo (`ap-northeast-1`), while AWS worker resources are in Sydney (`ap-southeast-2`). Any network design must account for cross-region connectivity, TLS, and transfer cost. No NAT, proxy, broad egress, or other recurring-cost network resource was created.
- The latest scoped Secrets Manager inventory succeeded and found no secrets matching the HAPPY staging worker prefix. This supersedes the earlier note about an SCP-denied inventory.
- Production, main branch, and PR merge remain untouched. The approved recurring-cost ceiling remains ₹1,000/month; no new charge-bearing worker service or network path has been activated.

## Latest verified state — 2026-12-08 (supersedes earlier snapshots below)

- Hosted staging migration history now contains **30 entries**: 22 ordered canonical migrations, three earlier additive migrations, and ordered migrations 0023–0027.
- Migrations 0024 (authenticated first-tenant bootstrap), 0025 (execution-capability allowlist), 0026 (worker dispatch RPC grants), and 0027 (authenticated tenant-record read RPCs) are applied to this isolated project. Migration 0027 was applied after source review and owner/ACL preflight checks; both new RPCs have the restricted `happy_tenant_scope_rpc_owner`, fixed `search_path=pg_catalog`, and exact authenticated-only EXECUTE grants.
- `happy_worker_dispatch` exists as a restricted **NOLOGIN** role: NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS, connection limit 4, bounded statement/lock/idle timeouts, and fixed `search_path=pg_catalog, private`.
- The role has exactly **18 private EXECUTE grants** covering principal validation, scope discovery, CONTROL, VERIFY, and PERSIST RPCs. It has no direct table privileges, no access to internal capability/scope predicates, and no public SECURITY DEFINER execution surface. The worker role is not a member of an owner role.
- The execution-task allowlist contains the ten executable task capabilities and excludes `PERSIST`; the registry capability vocabulary accepts `PERSIST` only for infrastructure tenant-record CRUD.
- Authenticated bootstrap and founder-discovery RPCs are present and limited to `authenticated`; no Auth user, organization, workspace, or membership rows exist yet. Worker principal and tenant-grant rows also remain empty.
- CI: clean 26-migration PostgreSQL 17 replay + worker LOGIN/PERSIST + JWT isolation **PASS** (run #48078019754); security/typecheck/build suite **PASS** (run #48078002922); PostgreSQL authorization/approval/registry/ledger integration **PASS** (run #48078003002); non-root worker image build/inspection **PASS** (run #48078019761). The image was not published.
- Latest advisors after migration 0027: 12 authenticated-callable SECURITY DEFINER warnings (including the two new tenant-read RPCs), 5 multiple-permissive-policy warnings, 9 unindexed-FK INFO findings, and 10 unused-index INFO findings. Health advisor returned zero findings. These remain documented; the project is not warning-free.
- **Migration-ledger synchronization caveat:** hosted `apply_migration` entries use server-generated version timestamps and migration names that do not match the checked-in CLI file timestamps. The source chain clean-replays locally, but do not use `supabase db push` against hosted staging until the source-to-hosted history is reconciled with Supabase's supported migration repair workflow.
- No dedicated worker LOGIN/password, principal row, tenant grant, ECR push, ECS task/service, or live AI provider call has been created. AWS account changes are not available through the tools in this session. Production remains untouched and PR #17 remains draft/open.


## Migration 0027 — authenticated Workspace memory reads (2026-12-08)

- Applied to isolated staging as migration `authenticated_tenant_record_reads`; hosted migration history now contains 30 entries.
- Added `public.happy_get_tenant_record` and `public.happy_list_tenant_records`, both owned by `happy_tenant_scope_rpc_owner` with `search_path=pg_catalog`.
- EXECUTE is granted to `authenticated` only; `anon` and `service_role` are denied. Direct `anon` SELECT on `public.happy_tenant_records` remains denied. The owner retains SELECT on tenant records and the pre-existing narrow status-column UPDATE privileges required by the tenant-scope row locks; the temporary schema CREATE grant used for ownership transfer was revoked before commit.
- Read-only catalog checks confirmed both function owners, SECURITY DEFINER setting, search path, exact API grants, and absence of schema CREATE for the function owner after migration.
- A transaction-scoped negative test inserted temporary organization/workspace probe rows, set an unpersisted JWT-sub claim, verified the scope-lock helper and both read RPCs reject an identity without active memberships, then rolled the transaction back. No probe rows or tenant IDs were persisted.
- This is not a substitute for an end-to-end test using a real Supabase Auth JWT and a real onboarded tenant. The staging project currently has no canonical organizations, workspaces, or membership rows, so positive tenant-memory CRUD acceptance remains blocked until normal authenticated onboarding creates them.

## Database migrations applied

The hosted staging migration history was verified after application. All 22 ordered migrations from `docs/security/supabase-staging-migration-chain.md` applied successfully, followed by these additive migrations:

1. `happy_worker_tenant_persistence_rpc` — five worker-only tenant persistence RPCs and their dedicated NOLOGIN function owner.
2. `happy_worker_execution_capability_allowlist` — database-side capability enforcement in mission-task and outbox claim paths.
3. `happy_tenant_records_rls_initplan` — RLS policy optimization using scalar subqueries for `auth.uid()`.

Hosted migration history now contains 30 entries after migrations 0023–0027 were applied.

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
- Ten authenticated-callable SECURITY DEFINER RPCs, including the two authenticated bootstrap/founder-discovery RPCs added in migration 0024. These are intentional user-facing, tenant/approval-checked RPCs and remain subject to separate API/RLS integration review.
- Five multiple-permissive-policy findings on scheduler/ledger tables. These reflect separate CONTROL/VERIFY policy paths and must remain capability-scoped.
- Nine unindexed-FK and ten unused-index INFO findings; review for workload impact before adding/removing indexes.

Do not interpret these warnings as a clean bill of health. Re-run security, performance, and health advisors after any further policy or grant change.

## Source chain note

Migration `0008_async_tenant_persistence` contains historical design-only comments claiming no standalone Stage 0 baseline exists. Migration `0001_canonical_tenant_identity` in this ordered chain creates that baseline first. The comment is stale; the historical checksummed migration was not edited. This is a documentation inconsistency, not a reason to rewrite an applied migration.

## Change boundary

This activation is limited to the named isolated staging Supabase project. No production project, production database, main branch, PR merge, or production deployment was changed.


## Historical application/database integration gaps found before migrations 0023–0026 (superseded)

The following gaps were real at the time of discovery. The ordered migrations 0023–0026 and their passing PostgreSQL 17/JWT tests have since resolved the source/database RPC and capability mismatches. The remaining activation gates are the real LOGIN, principal/tenant grant, and AWS/runtime steps:

1. RESOLVED: `private.happy_worker_list_authorized_tenant_scopes()` now exists in hosted staging and is callable only by the restricted worker dispatch role.
2. RESOLVED for the NOLOGIN role: principal validation and exact worker RPC grants are present. A dedicated LOGIN and real session identity are still outstanding.
3. RESOLVED for the NOLOGIN role: the exact 18-function RPC surface is granted and verified. No worker LOGIN or active registry row exists yet.
4. RESOLVED: tenant persistence uses the separate `PERSIST` capability; `PERSIST` is excluded from the execution-task claim allowlist and the AI-only profile does not receive `DATABASE`.
5. The worker principal registry and tenant-grant rows are empty. No organization/workspace/user IDs or operator grants have been fabricated.

The remaining blockers are identity and infrastructure, not missing worker RPC definitions. Only after a dedicated LOGIN is securely provisioned, its real direct/session-mode connection proves `session_user` and `current_user`, and operator-approved principal/tenant rows exist may the worker be started.

No dedicated LOGIN, principal row, tenant grant, ECS task, ECR image, or production resource has been provisioned as part of this review.


## Follow-up source remediation — 2026-12-08 (validated and applied; historical pre-application note)

The PR branch now contains an additive migration candidate, `0023_worker_persist_and_tenant_scope_discovery.sql`, with the following intended corrections:

- Adds `PERSIST` to the internal worker-registry capability vocabulary and tenant-scope helper allowlist.
- Moves all five worker tenant-record CRUD RPCs and their RLS policies from `DATABASE` to `PERSIST`.
- Adds `private.happy_worker_list_authorized_tenant_scopes()`, deriving the principal from PostgreSQL `session_user`, listing only enabled CONTROL grants with active organization/workspace and membership rows, and retaining row locks.
- Keeps `PERSIST` excluded from `happy_worker_execution_capability_allowed()`; the disposable integration harness now includes a PERSIST-only task-claim denial check and a real LOGIN scope-discovery check.
- Adds `supabase/drafts/20261208_worker_persistence_rpc_grant_candidate.sql`, which grants only the five tenant CRUD RPCs to activated LOGINs with PERSIST; the integration harness applies the CONTROL/VERIFY/scope/PERSIST grant candidates instead of manually broadening the worker ACL.

**Validation state:** superseded. Migration 0023 passed clean PostgreSQL 17 replay and disposable LOGIN/PERSIST integration, and was applied to hosted staging. Migrations 0024–0026 also passed replay/JWT/worker integration and were applied to hosted staging.

The current hosted staging state is summarized at the top of this document: the NOLOGIN dispatch role and exact RPC grants exist, but no dedicated worker LOGIN, principal registration, tenant grant, worker secret, ECR image, ECS task, or worker service has been provisioned. Production remains untouched.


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

Latest container validation workflow #48078019761 completed successfully: the image built without publishing, and image inspection confirmed runtime user `node` and the expected TypeScript entrypoint. No ECR push, ECS task definition, ECS service, or worker task was created. The Node 22 base image digest still requires pinning before production use.


## Canonical tenant bootstrap status — read-only check 2026-12-08

The staging catalog check found **zero** rows in `private.organizations`, `private.workspaces`, `private.organization_memberships`, and `private.workspace_memberships`, in addition to zero worker principals and zero worker tenant grants. There is currently no canonical tenant/user scope to authorize. Do not fabricate UUIDs or seed a worker grant. The normal authenticated HAPPY onboarding/bootstrap flow must first create the canonical organization/workspace and memberships; only then can an operator approve a worker principal and narrowly scoped tenant grant.


## Definitive staging readiness recheck — 2026-12-10

This section supersedes earlier 2026-12-09 workflow and ECR statements where they conflict. It records the latest verified state; it does not authorize or claim worker activation.

### Source CI and image
- Source commit: `4927bdd37279c1f12c61d3c27684fe53f3627832`.
- HAPPY CI run `48551873607`: completed **SUCCESS**.
- Worker image workflow `48551861145`: completed **SUCCESS**.
- Container validation `48551873995`: completed **SUCCESS**.
- ECR repository `happy-staging-worker`, region `ap-southeast-2`.
- Immutable image tag `4927bdd37279c1f12c61d3c27684fe53f3627832`; digest `sha256:7362d7002f6c6bffbaf46115f6cba56ab9f1a7c4af359e97a5bd7e2362d89fce`.
- ECR scan for that exact digest: **COMPLETE**, zero findings, no severity counts.

### Hosted Supabase staging
Read-only verification of `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`) found 31 migration-history entries. Activation prerequisites remain:
- `happy_worker_dispatch` LOGIN role: 0.
- Worker principal registry rows: 0.
- Worker tenant-grant rows: 0.
- Canonical organizations: 0.
- Canonical workspaces: 0.
No LOGIN, registry row, tenant grant, founder tenant, or membership was created during this recheck. A management SQL session is not evidence of the dedicated worker's real `session_user`.

### AWS ECS, IAM, secrets, and network
Read-only checks in account `388439401318`, region `ap-southeast-2`:
- ECS cluster `happy-staging-worker` exists and is ACTIVE; no active worker task definition, service, or running task.
- Dedicated worker security group `sg-020d8b5b34c74159c` has zero egress rules (default-deny).
- `HAPPYStagingWorkerTaskRole` has no attached or inline policies.
- `HAPPYStagingTaskExecutionRole` has ECS task execution managed policy and a Secrets Manager read policy scoped to `happy/staging/worker/*`.
- No matching worker secret currently exists.
- VPC has an Internet Gateway route but no verified restricted worker egress path. Do not replace default-deny with unrestricted egress.

### Activation remains blocked
The clean CI and scanned image are necessary but insufficient. Do not create a task definition or start ECS until:
1. Founder completes authenticated staging onboarding; canonical organization, workspace, and memberships are independently verified.
2. A restricted dedicated PostgreSQL LOGIN, principal registry entry, and exact tenant grants are provisioned through reviewed staging-only procedures; the real DB connection proves `session_user` and `current_user`.
3. Required secrets are provisioned in Secrets Manager and least-privilege task execution access is verified.
4. Worker task-role permissions and destination-restricted network egress are reviewed and tested.
5. Hosted tenant isolation, approval, lease fencing, crash recovery, idempotency, reconciliation, and graceful shutdown acceptance tests pass.

No production change, merge to `main`, or production deployment was made. The worker remains **NOT ACTIVATED**.


## Generic system-record mutation hardening candidate — 2026-12-10

A read-only inspection of the 12 authenticated-callable SECURITY DEFINER RPC definitions found that migration 0029 blocked generic creation of VERIFICATION, VERIFICATION_REQUEST, EVIDENCE, APPROVAL, and AUDIT_EVENT records, while the existing generic update/delete RPCs only blocked the first three types. The latter gap could permit mutation or deletion of approval/audit records through generic CRUD.

An additive source migration candidate, `20261210110000_0030_protect_system_records_from_generic_mutation.sql`, now applies the same five-type reserved-record denylist to generic update and delete, preserves the authenticated-only RPC ACL, and keeps trusted dedicated workflows as the write path. The SQL contract test was expanded and added to `npm run test:security`.

**Candidate only:** migration 0030 has not been applied to hosted staging. The new CI run has not yet been observed; do not treat this change as validated until CI passes and the migration is reviewed/replayed in a disposable PostgreSQL 17 environment. Do not apply it to hosted staging until that validation and migration-history reconciliation are complete. Production remains untouched.


# Fresh hosted staging revalidation — 2026-12-30 (read-only)

This section records direct Supabase control-plane, catalog, and SQL reads performed after the PR #66 local integration workflow. It supersedes earlier hosted-state claims for these inspected resources.

## Hosted Supabase facts

- Project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`) is `ACTIVE_HEALTHY`, PostgreSQL `17.12.0.002`, region `ap-northeast-1`.
- Hosted migration ledger returns **39 entries**, ending at source migration `0036` (task-bound execution request contract). This is a hosted catalog read, distinct from the successful disposable PostgreSQL 17 replay in CI.
- The queried canonical tenant, membership, execution, dispatch, lease, worker principal/grant, and invocation tables report **0 rows**. No founder tenant or worker tenant grant is currently provisioned in this project.
- `storage.buckets` returns **0 buckets** and `pg_policies` for schema `storage` returns **0 policies**. Therefore no Supabase Storage bucket or tenant storage RLS policy is configured in this project at this time.
- The queried worker roles `happy_worker_dispatch`, `happy_worker_registry_owner`, `happy_worker_scheduler_rpc_owner`, `happy_worker_staging_ai`, and `happy_worker_tenant_persistence_rpc_owner` all report `rolcanlogin=false`. In particular, no dedicated staging worker LOGIN session is currently enabled by this inspection.
- Supabase security checks report leaked-password protection disabled and 16 authenticated-callable SECURITY DEFINER functions requiring per-function authorization review. These are warnings, not evidence of an exploit; do not blanket-revoke or change ACLs without reviewing each function's intended authenticated contract.

## Exact-head CI evidence

At PR #66 head `fcd6f1c3d6135c5024c87ddcd820e5d38087d131`:

- HAPPY CI run `52785467252`: SUCCESS.
- PostgreSQL security integration run `52785467190`: SUCCESS.
- AWS worker container validation run `52785467234`: SUCCESS (container validation only; no publication or deployment implied).
- Canonical Supabase migration replay run `52785467201`: SUCCESS on disposable local Supabase PostgreSQL 17, including clean replay, dedicated worker LOGIN/RPC checks, canonical FILE grant lifecycle, real local JWT mission graph/approval, Model B recovery, and real Auth JWT tenant isolation. Migration history/evidence artifact uploaded. The generated-ledger commit step was skipped because the run was triggered by a pull_request event.

These tests do **not** provision hosted storage, create a founder tenant, enable a hosted worker LOGIN, prove hosted TLS `session_user`/`current_user`, or establish live worker dispatch.

## Activation decision

**BLOCKED — hosted worker and FILE storage are not activated.** Required next actions are reviewed staging-only provisioning of the canonical founder tenant/memberships, a private tenant-scoped storage bucket and narrowly scoped RLS policies, a dedicated worker LOGIN plus real TLS session-principal proof, operator-managed worker principal/tenant grants, trusted AWS task-role identity and restricted network/secrets, and hosted end-to-end execution/verification acceptance. AWS Organizations SCP restrictions remain an external provisioning gate. No hosted data, schema, grants, roles, storage buckets, secrets, AWS resources, or production resources were changed by this read-only revalidation.


# Exact-head CI revalidation — 2026-12-30 (source head 88152fbd5c3e8b1a5bea47207f90122f171c547d)

This entry supersedes the earlier 2026-12-30 CI subsection above for the current PR #66 source head. The source head is documentation-only relative to the prior code validation head; the workflow runs below were triggered for this exact head.

| Workflow | Run | Result | Scope |
|---|---:|---|---|
| HAPPY CI push | 52787607887 | SUCCESS | lint, TypeScript, security/contract tests, production build |
| HAPPY CI pull request | 52787613814 | SUCCESS | lint, TypeScript, security/contract tests, production build |
| PostgreSQL security integration | 52787613788 | SUCCESS | isolated authorization/concurrency, FILE grant lifecycle, execution invocation ledger integration |
| Canonical Supabase migration and ledger replay | 52787613730 | SUCCESS | clean disposable local Supabase/PostgreSQL 17 replay, worker/RPC checks, FILE grant lifecycle, mission graph/approval, Model B recovery, Auth JWT tenant isolation |
| AWS worker container validation | 52787613714 | SUCCESS | worker image build, non-root runtime and entrypoint checks; no publish/deployment |

The canonical replay's final generated-migration commit step was skipped because this was a pull-request event. All database replay and integration work ran against a disposable local Supabase instance, not the hosted staging project.

Hosted staging facts above remain unchanged and separately verified: 39 migration-ledger entries ending at 0036; zero Storage buckets; zero Storage schema policies; five inspected worker roles all LOGIN-disabled; no canonical founder tenant or worker tenant grant. No hosted migration, SQL/grant/role/storage mutation, AWS provisioning, secret change, worker deployment, PR merge, or production deployment was performed.

PR #66 remains Draft/open/unmerged. Exact-head CI is green, but hosted FILE storage, trusted worker activation, live dispatch, and full authenticated end-to-end acceptance remain incomplete.

## Additional live catalog reconciliation — 2026-12-30 (read-only)

A follow-up read-only SQL inspection of the same hosted project established the following facts about the three ledger names that did not map directly to the 36 ordered source filenames:

- The hosted catalog contains the five private.happy_worker_*_tenant_record CRUD functions (create/get/list/update/delete), all SECURITY DEFINER, owned by happy_worker_tenant_persistence_rpc_owner, with fixed search_path=pg_catalog. This is consistent with the intent of the historical worker tenant-persistence migration recorded in the ledger as happy_worker_tenant_persistence_rpc and with the repository's older persistence candidate. It is not a byte-for-byte source checksum or proof of the exact applied SQL artifact.
- The hosted catalog contains private.happy_worker_execution_capability_allowed, owned by happy_worker_registry_owner, SECURITY DEFINER, with fixed search_path=pg_catalog. Its observed capability allowlist is CODE, FILE, API, BROWSER, SHELL, DATABASE, AI, DEPLOYMENT, PUBLISH, and AUTOMATION. This is consistent with the ledger entry happy_worker_execution_capability_allowlist and the corresponding historical candidate, but is not a source checksum.
- The third ledger entry, happy_tenant_records_rls_initplan, remains without a matching ordered source file or exact historical source artifact. Its historical policy rewrite cannot be reconstructed from the ledger name alone.
- All five inspected worker roles remain LOGIN-disabled. The happy_worker_staging_ai role has EXECUTE on the five worker tenant-record CRUD RPCs, while those functions are not executable by authenticated or anon. The capability predicate is not executable by the worker LOGIN role or API roles; it remains an internal helper. These ACL observations do not prove a real worker database session.
- The three inspected core tables (public.happy_tenant_records, private.happy_worker_principal_registry, and private.happy_worker_tenant_grants) have RLS enabled. No Storage buckets exist (count: 0).

**Reconciliation decision:** two unmatched ledger entries now have live-catalog evidence consistent with their historical candidate intent, but their exact applied source remains unverified. The RLS-initplan ledger entry remains unresolved. Do not mark migration reconciliation complete, recreate or reapply any of these migrations, or run supabase db push based on these observations. No SQL, DDL, ACL, role, tenant, storage, or migration mutation was performed.
