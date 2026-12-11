# Current operator status — 2026-12-11 (fresh audit; supersedes prior status blocks)

**Status: source/image/preview and hosted database foundation prepared; ECS worker deliberately NOT activated.** The founder's 2026-12-08 authorization covers isolated staging provisioning only, with a hard AWS recurring-cost ceiling of ₹1,000/month. It does not authorize production changes, broad egress, or exceeding that ceiling.

## Latest source and preview

- Source branch: `agent/happy-multi-provider-ai-20261208`.
- Latest reviewed source commit: `718ea5c334c2a53632e2e6b00f540fe60bcc12e2`.
- Latest READY Workspace preview remains built from the earlier verified source commit `7bb0bbe30cf5db7c5c8f0f77bb8064a976476737`; the newer source head has not been independently redeployed or smoke-tested.
- HAPPY CI runs #194/#195 passed; AWS worker container validation #198 passed.
- Isolated staging worker image was built and published to ECR with immutable tag `7bb0bbe30cf5db7c5c8f0f77bb8064a976476737`, digest `sha256:063f1465c3dd00b395fab9384cf6953b3c2c3862bd9a2ae938e4a5efb9c49bc7`.
- Vercel preview deployment is READY: `https://happy-base-oa289nusf-razanaushad974-3236s-projects.vercel.app/workspace`.
- PR #18 remains Draft and unmerged. No production deployment or merge to `main` was performed.



## Consolidated read-only evidence — 2026-12-11 (supersedes contradictory historical status notes)

This section is the current operator snapshot for the source head above. Older dated notes below are retained as history and must not override these current observations.

- **Database identity:** `happy_worker_staging_ai` and `happy_worker_dispatch` both exist as `NOLOGIN`. The dedicated role inherits the reviewed 18 function EXECUTE grants from the restricted dispatch role with `INHERIT TRUE`, `SET FALSE`, `ADMIN FALSE`. It has no direct tenant-record CRUD privileges. The actual worker connection identity is still unproven because no LOGIN is enabled and no live worker DB session exists.
- **Tenant authorization:** worker principal registry = 0 rows; worker tenant-grant registry = 0 rows; dispatch outbox = 0 rows; mission leases = 0 rows. One existing tenant smoke-test record remains. The SQL audit ran as `postgres`, not as the worker.
- **AWS runtime:** ECS cluster is ACTIVE, but task definitions = 0, services = 0, running tasks = 0, pending tasks = 0. ECR contains immutable image tag `7bb0bbe30cf5db7c5c8f0f77bb8064a976476737` with digest `sha256:063f1465c3dd00b395fab9384cf6953b3c2c3862bd9a2ae938e4a5efb9c49bc7`. The worker security group has no ingress or egress rules. No worker secret exists under `happy/staging/worker/*`.
- **IAM and network:** the task role `HAPPYStagingWorkerTaskRole` has no attached or inline policies. The task execution role has the standard ECS execution policy and scoped Secrets Manager read access. The VPC has an S3 Gateway endpoint, but no NAT Gateway or interface endpoints. The S3 endpoint's default broad policy is not treated as worker-network proof.
- **Egress reconciler:** source and 16 offline tests are present; the reconciler is not deployed. A platform safety gate blocked its AWS deployment, and no Lambda, IAM role, EventBridge schedule, or security-group rule was created by that attempt.
- **Execution-engine scope:** the current ECS entrypoint composes `createAiOnlyExecutionEngine()`. Even after safe activation, that worker is an AI-only execution slice; it is not evidence that browser automation, general app control, builders, or every Workspace command is operational. Those capabilities need separate execution adapters, policy gates, evidence, and acceptance tests.
- **CI for this documentation PR:** HAPPY CI completed successfully for the latest evidence-refresh commit `0afde5c6e94c415c8562c648c83bd6a71c1f6b36`; Lint, TypeScript, security/contract tests, and production build all passed (run `48816358158`). This validates the repository checks for the docs change, not live AWS worker operation.
- **Worker activation decision:** remain fail-closed. Do not enable the database LOGIN, create principal/tenant grants, create an ECS task definition/service, or start a task until destination-restricted egress, secret injection, trusted AWS workload identity, and a real TLS session proving both `session_user` and `current_user` equal `happy_worker_staging_ai` are demonstrated. Then run hosted tenant-isolation, approval, lease-fencing, crash-recovery, idempotency, and provider acceptance tests.
- **Scope protection:** staging only. Production, `main`, and `happypersonpvtltd.lovable.app` remain untouched.

## Latest hosted Supabase staging verification

Project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`, `ap-northeast-1`) reports `ACTIVE_HEALTHY`, PostgreSQL 17.12.

- Migration `20261211101627_worker_login_role_0031` is present in hosted migration history.
- Both `happy_worker_dispatch` and `happy_worker_staging_ai` exist and remain `NOLOGIN`.
- Membership from `happy_worker_staging_ai` to `happy_worker_dispatch` has `INHERIT TRUE`, `SET FALSE`, `ADMIN FALSE`.
- The dedicated LOGIN inherits the reviewed 18 RPC EXECUTE grants and has no direct tenant-record table CRUD grants (catalog verification recorded in the prior audit).
- Latest read-only SQL audit (2026-12-11): `happy_worker_staging_ai` and `happy_worker_dispatch` both remain `NOLOGIN`; membership is `INHERIT TRUE`, `SET FALSE`, `ADMIN FALSE`; principal registry = 0; tenant grants = 0; dispatch outbox = 0; mission leases = 0; execution invocations = 0. Existing founder tenant smoke-test record remains separate (one row).
- SQL audit session was the administrative `postgres` role, not the worker. It does not prove a live worker login or `session_user`/`current_user` identity.

## Latest AWS staging audit

Account `388439401318`, region `ap-southeast-2`, cluster `happy-staging-worker`, VPC `vpc-03cb6ee00972fe9b6`, worker SG `sg-020d8b5b34c74159c`.

- ECS cluster is ACTIVE, but active services = 0, running tasks = 0, pending tasks = 0, and task definitions = 0.
- ECR contains the immutable image above.
- Worker SG has no ingress or egress rules (default deny).
- No NAT Gateway, interface VPC endpoints, worker Lambda functions, or worker Secrets Manager secrets were found in the latest inventory. A regional S3 Gateway endpoint `vpce-003e8e6500c9c6466` is present and attached to the main route table; its endpoint policy remains broad/default and has not been relied on as proof of worker egress.
- `HAPPYStagingWorkerTaskRole` exists (IAM RoleId `AROAVU4GK4NTJVRWWJVDX`) and intentionally has no attached or inline policies. Do not add broad permissions; any required STS identity permissions must be explicitly reviewed against the SigV4 verifier implementation.
- `HAPPYStagingTaskExecutionRole` exists and has `AmazonECSTaskExecutionRolePolicy` plus the scoped inline `HAPPYStagingWorkerSecretsRead` policy for `happy/staging/worker/*`.
- CloudWatch log group `/happy/staging/worker` exists with 30-day retention (verified in earlier audit).

## Network and activation hard gates

- Exact Supabase shared session-pooler host: `aws-0-ap-northeast-1.pooler.supabase.com`, port 5432. Founder DNS lookup returned a CNAME and three IPv4 A records with a 44-second TTL. These are dynamic and must **not** be pinned permanently in a security group.
- Do not create a NAT Gateway or unrestricted egress. Any DNS-aware updater/proxy design must cover Supabase PostgreSQL, Gemini, STS, ECR API/DKR, CloudWatch Logs, Secrets Manager, and image/layer S3 access; it must fail closed and be cost-validated before provisioning.
- No worker secrets exist yet. Never place DB passwords, TLS CA material, or provider API keys in Git, chat, task-definition plaintext, or logs.
- Keep the database LOGIN disabled until a secure secret-injection path and network route are verified. Then register the exact AWS role-derived worker principal and canonical tenant grant only after a real TLS connection proves both `session_user` and `current_user` equal `happy_worker_staging_ai`.
- The AI-only engine and bounded candidate scheduler are not proof that all execution capabilities are supported. Preserve DB-side capability enforcement and run the full hosted tenant-isolation, approval, lease-fencing, crash-recovery, idempotency, reconciliation, and shutdown suite before activating ECS.
- Workspace Missions/runtime, Projects/files, connectors, and live evidence still require end-to-end product verification.

**Production, `main`, and the separate company website `happypersonpvtltd.lovable.app` remain untouched. Do not activate ECS until every hard gate above has evidence.**

# Isolated staging activation runbook — HAPPY worker

**Status: prepared, not activated.** This runbook is an operator procedure. No hosted Supabase project, AWS account, worker login, secret, or production resource is changed by this document.

## Historical generic authorization template — superseded

The exact staging-only authorization was already supplied by the founder on 2026-12-08. The old template below is retained only as historical documentation; it is not a request for the founder to repeat approval. It does not authorize production changes or costs above the ₹1,000/month ceiling.

### Historical template (do not require again)

The recorded 2026-12-08 authorization is limited to isolated staging provisioning, hosted staging SQL/grants, and staging ECS deployment after all security gates pass. It does not authorize production changes, merging to the production branch, unrestricted network egress, or recurring AWS costs above ₹1,000/month.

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
13. `supabase/drafts/20261208_worker_persist_and_tenant_scope_discovery_candidate.sql` / migration 0023 — adds the internal-only PERSIST capability, moves tenant-record CRUD off DATABASE, and installs session_user-derived CONTROL scope discovery. PERSIST must remain excluded from execution-task claim capabilities. Replay and integration tests must pass before hosted staging apply.
14. `supabase/drafts/20261208_worker_persistence_rpc_grant_candidate.sql` — grants exactly the five tenant-record CRUD RPCs to activated, non-revoked PostgreSQL LOGINs whose operator-managed principal includes PERSIST; no direct table grants.

The new owner-role and owner-privilege candidates are now exercised by the disposable PostgreSQL CI harness itself: the harness applies the actual role-bootstrap candidate, actual worker registry candidate, and actual owner-privilege/policy-helper candidate. It no longer creates a test-only substitute for `happy_worker_tenant_scope_policy`. The revised harness passed on commit `c631d72433bafcc0fdb32bb70cade54c36bd6c50` (PostgreSQL workflow #1013). This validates the candidate chain against the harness's isolated fixture schema only; actual staging table/function contracts and hosted `session_user` behavior must still be independently reviewed before hosted activation.

Apply in a transaction where supported, capture migration hashes and results, and stop on any schema mismatch. Do not run these drafts against production. Do not assume a successful SQL apply proves the LOGIN identity boundary works.

## Worker identity and runtime

1. Provision the dedicated non-human PostgreSQL LOGIN `happy_worker_staging_ai` for staging out of band. It must not be superuser, role creator, database creator, replication-enabled, or RLS-bypass. Grant it only inherited EXECUTE privileges from `happy_worker_dispatch` (`INHERIT TRUE`, `SET FALSE`); do not allow `SET ROLE`. Do not reuse a Supabase service-role key.
2. Register the exact OIDC issuer, subject, audience, environment, and least-privilege capabilities. Enable only after the database role and grant rows are reviewed.
3. Use the official Vercel OIDC token reader and a real `pg.Pool` authenticated as that dedicated LOGIN. Set bounded connection, statement, and idle-transaction timeouts.
4. Supply an idempotent provider adapter. Provider calls must use stable idempotency keys; ambiguous outcomes must enter reconciliation rather than being retried as new work.
5. Run one worker instance with a bounded concurrency setting first. Increase only after observing lease fencing, heartbeat, shutdown, and recovery behavior.

## Required staging acceptance

The staging operator must capture evidence for all of the following before enabling unattended work:

- `session_user` and `current_user` are observed and match the expected dedicated LOGIN / restricted function context.
- Disabled, revoked, expired, wrong-audience, wrong-environment, and wrong-capability worker identities are denied.
- CONTROL tenant discovery returns only active grants and active canonical memberships for that worker principal.
- PERSIST-only identities cannot claim mission tasks or dispatch execution outbox rows; PERSIST is not an execution capability.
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

The canonical 19-migration chain from PR #13 was copied byte-for-byte into PR #17 under `supabase/migrations/`, together with `supabase/config.toml`, the ordered manifest, and SHA-256 checksums. Three additive ledger migrations were then generated by the pinned Supabase CLI and committed by the CI workflow. PR #17 now contains 22 migrations; PR #13 remains open/draft/unmerged.

The ownership conflict is resolved:
- Migrations 0003 and 0006 are the only provisioning path for `happy_worker_registry_owner` and `happy_worker_scheduler_rpc_owner`. They create restricted NOLOGIN roles and grant membership to the trusted `postgres` migration executor for SECURITY DEFINER ownership transfers.
- The former PR #17 owner-role candidate is assertion-only. It verifies the canonical roles and expected migration-executor membership; it no longer creates roles or rejects the intended `postgres` membership.
- Migration 0016 is the sole definition/ownership authority for `happy_worker_tenant_scope_policy(uuid,uuid,uuid,text)`. The former PR #17 registry-owner candidate is assertion-only and verifies the helper owner, SECURITY DEFINER flag, `search_path=pg_catalog`, and scheduler EXECUTE grant.
- The ledger owner-privilege migration does not add duplicate outbox SELECT/lock policies. It reuses migration 0018's tenant-scoped CONTROL/VERIFY policies and outbox grants. The invocation-ledger table, policies, and SECURITY DEFINER RPCs are additive migrations 0020–0022.

The PostgreSQL ledger harness applies the actual canonical role migrations 0003/0006 and worker registry/owner migrations 0015/0016 before the ledger delta. Its disposable outbox fixture mirrors migration 0018's relevant CONTROL policy and helper EXECUTE grant. It does not replace the canonical tenant-scope helper.

**CI evidence on source/test commit `377bafacd1b892ccac13d547cac7eab48bdc0565`:**
- PostgreSQL security integration workflow #1059: **SUCCESS**, including execution invocation ledger integration.
- Canonical migration replay workflow #68: **SUCCESS**. The workflow generated migrations 0020–0022 with Supabase CLI, verified all 22 checksums, clean-replayed the complete chain on local Supabase PostgreSQL 17, passed real Supabase Auth JWT tenant-isolation tests, and committed the generated migrations to the PR branch.
- Canonical migration replay workflow #69 (pull-request event): **SUCCESS** with the same complete 22-migration replay and JWT checks.
- Security validation workflow #2309: **SUCCESS**, including TypeScript, security harnesses, tenant persistence, RLS/CAS, worker registry, orchestration, ESLint, dependency audit, and production build.

These are disposable local/CI results only. They do not prove hosted Supabase LOGIN/pooler `session_user` identity, hosted grants/owners/RLS, Vercel OIDC, real provider idempotency, or ECS runtime. No hosted SQL application is approved by these test results.

## Canonical migration-chain integration and CI evidence (2026-12-07)

The PR branch now carries the canonical 0019 migration chain and three CLI-generated additive ledger migrations:
- `0020_execution_invocation_ledger.sql`: immutable outbox-bound invocation record, atomic claim, single terminal completion, and VERIFY lookup. An `IN_PROGRESS` record is not automatically reclaimed after a crash.
- `0021_execution_invocation_ledger_owner_privileges.sql`: reuses the canonical `happy_worker_scheduler_rpc_owner` and `happy_worker_tenant_scope_policy`; it does not create a second owner or redefine/transfer the canonical helper.
- `0022_execution_invocation_ledger_worker_grants.sql`: grants only the RPCs permitted by the enabled, non-revoked registry capability (CONTROL claim/complete; VERIFY lookup), with no direct worker table grants.

Verified CI on branch head `b097e073a5307446a70fe62b82cf1769e4e37c45`:
- Canonical migration + ledger replay workflow run `47856867395`: SUCCESS. Supabase CLI 3.2.0 generated/validated the additive migrations; clean local Supabase PostgreSQL 17 replay of all 22 migrations passed; real local Supabase Auth JWT tenant-isolation test passed; local migration history verification passed. [Run](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/47856867395)
- PostgreSQL security integration workflow run `47856846778`: SUCCESS. The execution invocation ledger integration harness passed along with the preceding authorization, FILE grant, authenticated execution/approval, and worker principal registry checks. [Run](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/47856846778)
- Security validation workflow run `47856846945`: SUCCESS. TypeScript, security harnesses, tenant/persistence contracts, PostgreSQL RLS/CAS and worker registry integration, orchestration/Workspace OS contracts, ESLint, dependency audit, and production build passed. ESLint reported 0 errors and 23 warnings. Dependency audit passed. [Run](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/47856846945)

These results establish a clean **disposable local** 22-migration replay and CI integration evidence only. They do not establish hosted staging schema, hosted Supabase Auth behavior, dedicated worker LOGIN/pooler `session_user`, hosted role grants, or AWS worker connectivity. No hosted SQL was executed; no credentials/secrets, roles, grants, services, or images were provisioned remotely. PR remains draft and unmerged; production remains untouched.

## Current verified boundary

The latest source/test commit is `377bafacd1b892ccac13d547cac7eab48bdc0565`; subsequent commits generated/committed the three CLI migrations and updated documentation. PR #17 remains open, draft, and unmerged.

- HAPPY PostgreSQL security integration workflow #1059: **SUCCESS** on `377baf`. All steps passed, including the invocation-ledger integration against canonical migrations 0003/0006/0015/0016 and the migration-0018-equivalent outbox fixture.
- Ledger integration covered outbox row scoping/locking, CONTROL/VERIFY separation, claim/duplicate behavior, claim-token fencing, completion/cache, changed-digest conflict, crash-recovery non-replay, cross-tenant denial, and concurrent claims.
- HAPPY canonical migration replay workflow #68: **SUCCESS** on `377baf`. The pinned Supabase CLI generated migrations 0020–0022; all 22 checksums passed; local Supabase PostgreSQL 17 clean-replayed the complete 22-migration chain; real Supabase Auth JWT tenant-isolation tests passed; migration history was verified; generated migrations were committed to the PR branch.
- HAPPY canonical migration replay workflow #69 (pull-request event): **SUCCESS** with the same 22-migration replay and JWT tests.
- HAPPY security validation workflow #2309: **SUCCESS** on `377baf`. TypeScript, security harnesses, tenant persistence contracts, worker scheduler draft contract, PostgreSQL RLS/CAS, worker registry, orchestration, ESLint, dependency audit, and production build all passed.
- Hosted staging Supabase was inspected read-only on 2026-12-07: project ACTIVE_HEALTHY, PostgreSQL 17.12; no application tables in `public`, no `private` schema, no application migrations, no `happy_%` roles, and no `happy_%` functions. The management SQL context returned `current_user=session_user=postgres`; this is not dedicated worker LOGIN/pooler identity evidence.
- No hosted SQL, roles, grants, migrations, or secrets have been applied. No ECS task definition/service or worker has been deployed; no ECR image has been pushed.
- Production remains untouched. PR #17 has not been merged.

The successful CI proves local replay and disposable PostgreSQL integration only. It does **not** prove hosted dedicated PostgreSQL LOGIN/pooler `session_user` identity, hosted schema/grants/owners/RLS, authenticated Founder Dashboard behavior, Vercel OIDC, real-provider idempotency, or ECS worker operation. Do not mark the worker operational or apply hosted SQL until the hosted acceptance evidence is independently collected and separately approved.



## Current isolated-staging status — 2026-12-08

The historical read-only audit entries above are superseded by the current evidence in `docs/security/staging-activation-evidence.md`. The isolated Supabase staging project is active and contains 26 migration-history entries (22 canonical plus three earlier additive staging migrations and migration 0023). Migration 0023 was applied after its clean PostgreSQL 17 replay and disposable LOGIN integration passed. The hosted staging database has been changed only within the explicitly authorized staging boundary; production remains untouched.

The staging worker is still **not activated**. There is no dedicated worker PostgreSQL LOGIN, no principal or tenant-grant row, no proven pooler/direct `session_user`, no ECR image, no ECS task definition/service, and no live AI provider call.

Migration 0023 is now applied and its function owners, search paths, PERSIST-only CRUD policies, CONTROL scope discovery, and API-role denials were verified read-only. The PERSIST-specific LOGIN grant candidate remains unapplied because no dedicated worker LOGIN exists. Before ECS startup, provision a dedicated LOGIN through a secure secret path, apply only the exact capability-scoped grant candidates, and verify real direct/pooler `session_user` identity.


## Current isolated-staging verification — 2026-12-10

This section supersedes earlier statements that no ECR image had been published. It records a fresh read-only verification of the staging branch, hosted staging database, and AWS staging account. It does not authorize or claim worker activation.

### Source and CI

- Staging source branch: `agent/happy-multi-provider-ai-20261208`.
- Latest security hardening commit: `4927bdd37279c1f12c61d3c27684fe53f3627832` (`security(staging): apply Debian security updates in worker image`).
- HAPPY CI run `48551873607`: **SUCCESS**; lint, TypeScript, security/contract tests, and production build all passed.
- Worker image workflow run `48551861145`: **SUCCESS**; immutable commit image build and ECR push completed.
- Container validation run `48551873995`: **SUCCESS**.
- Draft PR #18 remains open and unmerged. It targets `agent/happy-completion-hardening-20261204`, not `main`; it contains 81 commits and 29 changed files. Do not merge or retarget it to production as part of staging activation.

### ECR image verification

- Repository: `happy-staging-worker` in `ap-southeast-2`.
- Immutable image tag: `4927bdd37279c1f12c61d3c27684fe53f3627832`.
- Image digest: `sha256:7362d7002f6c6bffbaf46115f6cba56ab9f1a7c4af359e97a5bd7e2362d89fce`.
- ECR image scan status: **COMPLETE**; returned zero findings and no severity counts.
- This scan result applies to this exact digest only. Re-scan any replacement digest before deployment.

### Hosted Supabase staging

Project `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`) was checked read-only. Latest observed migration-history count: 31. The worker activation prerequisites remain absent:
- dedicated `happy_worker_staging_ai` LOGIN role: 0; `happy_worker_dispatch` remains NOLOGIN and holds only the reviewed worker RPC grants.
- worker principal registry rows: 0;
- worker tenant-grant rows: 0;
- canonical organization rows: 0;
- canonical workspace rows: 0.

No worker login, principal, tenant grant, founder tenant, or membership was created by this verification. The dashboard/admin SQL connection is not proof of the dedicated worker's `session_user`; verify it through the actual intended direct/pooler connection before enabling the worker.

### AWS staging runtime and network

Account `388439401318`, region `ap-southeast-2`:
- ECS cluster `happy-staging-worker` exists and is ACTIVE, but has zero active services, zero running tasks, and zero task definitions in the worker family.
- No ECS service or task has been deployed.
- Worker security group `sg-020d8b5b34c74159c` has **no egress rules** (intentional default-deny). The VPC's main route table has an Internet Gateway route, and the available subnets are default public subnets. Do not weaken the security group to unrestricted outbound access; design and verify the approved restricted egress path first.
- `HAPPYStagingWorkerTaskRole` currently has no attached or inline IAM policies.
- `HAPPYStagingTaskExecutionRole` has the standard ECS task execution managed policy and an inline Secrets Manager read policy restricted to `happy/staging/worker/*`.
- No matching HAPPY staging worker secret exists in Secrets Manager.

### Activation decision

The image and CI gates are now green, but deployment remains **BLOCKED**. Do not register a task definition or start an ECS task until all of the following are satisfied and evidenced:
1. An authenticated founder completes staging sign-in/onboarding and a real canonical organization/workspace/membership is verified. Do not infer or fabricate founder identity or tenant rows.
2. The dedicated restricted PostgreSQL LOGIN, registry principal, and exact capability-scoped tenant grants are provisioned through the reviewed staging migration/grant sequence; verify the worker's real `session_user` and `current_user`.
3. A secret is provisioned through the approved secret manager without exposing its value in Git or chat, and the task execution role can read only the required secret ARN(s).
4. A least-privilege worker task role and restricted network egress to the verified database and required provider endpoints are reviewed. The current worker task role has no policies and the current worker security group blocks all egress.
5. Hosted tenant-isolation, approval, lease-fencing, crash-recovery, idempotency, reconciliation, and shutdown acceptance tests pass.

No production deployment, merge to `main`, or production configuration change was made. The staging worker is **not operational**.


## Latest read-only security audit — 2026-12-10

Supabase project issue checks completed for security, performance, and health. The current warning set is:

- One Auth warning: leaked-password protection is disabled.
- Twelve authenticated-executable SECURITY DEFINER function warnings. The definitions were read back for all twelve. All twelve set `search_path=pg_catalog`. The reviewed functions bind tenant operations to `private.happy_current_authenticated_user_id()` and active tenant scope; execution-request creation persists `WAITING_APPROVAL` with HIGH risk and FOUNDER approval required; approval rejects self-approval and checks active requester/approver memberships and founder role; first-tenant bootstrap derives identity from the authenticated session and refuses revoked/incomplete existing memberships; generic tenant CRUD rejects reserved VERIFICATION, VERIFICATION_REQUEST, EVIDENCE, APPROVAL, and AUDIT_EVENT entity types. This review is not a substitute for hosted authenticated-JWT negative/positive tests.
- Five multiple-permissive-policy performance warnings on three worker tables. Read-only `pg_policies` inspection confirmed intentional capability-separated CONTROL/VERIFY policy pairs on `private.happy_execution_invocations`, `public.happy_execution_dispatch_outbox`, and `public.happy_tenant_records` (MISSION/TASK rows only for the latter).
- No policies or grants were changed. Do not weaken RLS or collapse capability boundaries. Policy consolidation requires equivalent-behavior tests first.

The issue check returned complete security, performance, and health categories; no critical findings were returned at the requested warning threshold. The known warning set remains open. References:
- https://supabase.com/docs/guides/auth/password-security#password-strength-and-leaked-password-protection
- https://supabase.com/docs/guides/database/database-linter?lint=0029_authenticated_security_definer_function_executable
- https://supabase.com/docs/guides/database/database-linter?lint=0006_multiple_permissive_policies

## Current Resend domain verification

The connected Resend account was checked live. Both `auth.hpshuddhmasale.online` and `auth.hppvtltd.com` report verification status `failed`. For `auth.hpshuddhmasale.online`, DKIM TXT, SPF MX, and SPF TXT records report failed; the `rsend.auth` CNAME reports `not_started`. The four DNS records were previously supplied for publication in Name.com. No API key was created, no SMTP configuration was changed, and no test email was sent. Do not create duplicate records or change nameservers/root MX records.

## Additional hard gate

Enable leaked-password protection after confirming the intended staging Auth password policy. Do not revoke authenticated SECURITY DEFINER grants without a per-function API contract review. Production remains untouched.


## AWS staging network delta — 2026-12-11

A fresh AWS read-only audit reconfirmed: ECS cluster `happy-staging-worker` is ACTIVE but has zero services, zero running tasks, zero pending tasks, and zero task definitions. Worker security group `sg-020d8b5b34c74159c` remains default-deny with no ingress or egress. There are no NAT gateways, worker Lambda functions, or worker Secrets Manager secrets. `HAPPYStagingWorkerTaskRole` still has no attached or inline policies.

One low-cost staging prerequisite was safely completed: a free S3 Gateway VPC Endpoint was created and verified.

- Endpoint: `vpce-003e8e6500c9c6466`
- Service: `com.amazonaws.ap-southeast-2.s3`
- State: `available`
- Route table: `rtb-0c4e7d2d7d33e9143`
- AWS-managed S3 prefix list route: `pl-6ca54005`

This provides a private S3 route for future ECR image-layer/artifact downloads without a NAT Gateway. It does **not** open the worker SG, establish Supabase or Gemini connectivity, create credentials, or activate ECS. The endpoint currently has the default full-access endpoint policy; effective access remains constrained by IAM and SG rules. Do not claim worker networking is ready.

The database LOGIN `happy_worker_staging_ai` remains NOLOGIN; worker principal and tenant-grant registries remain empty; no worker secret exists. Do not create a task definition or start ECS until the dedicated login/secret path, dynamic destination-restricted egress, real `session_user`/`current_user` verification, and hosted acceptance tests are complete. No production resources, `main`, or the separate company website were changed.


## Follow-up live AWS verification — 2026-12-11 (after S3 endpoint)

A subsequent read-only AWS API audit verified the endpoint and worker activation boundary:

- S3 Gateway endpoint `vpce-003e8e6500c9c6466` is `available`; its route-table attachment is present.
- Endpoint policy remains AWS default full access (`Principal: *`, `Action: *`, `Resource: *`). This does not create a usable worker path by itself because the worker SG still has zero ingress and zero egress rules. Restricting the endpoint policy requires validating the exact ECR layer bucket and the principal used by Fargate image pulls; do not guess either.
- `HAPPYStagingTaskExecutionRole` has the AWS-managed `AmazonECSTaskExecutionRolePolicy` and inline `HAPPYStagingWorkerSecretsRead`. Its role ARN is `arn:aws:iam::388439401318:role/HAPPYStagingTaskExecutionRole`.
- `HAPPYStagingWorkerTaskRole` has no attached or inline policies. No runtime AWS permissions were added.
- Worker security group `sg-020d8b5b34c74159c` remains default-deny.
- ECS `ListServices` returned zero services; `ListTaskDefinitions` returned zero active task definitions.

Decision: do not provision the DNS updater, add SG rules, create worker secrets, enable the PostgreSQL LOGIN, register worker principal/grants, or start ECS until the complete DNS-update failure model, endpoint allowlist, IAM principal requirements, secure secret-injection method, and hosted database identity test are reviewed together. This is a deliberate security stop, not a completed worker deployment. No production resources were changed.
