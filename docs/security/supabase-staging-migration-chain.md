# Current hosted staging revalidation — 2026-12-30

This section supersedes the older hosted-connectivity and migration-count statements below for the 2026-12-30 read-only revalidation.

## Hosted Supabase — verified read-only

- Project: `happy-worker-staging` (`kcbbfwtvkjepvtbmbrse`), region `ap-northeast-1`, status `ACTIVE_HEALTHY`, PostgreSQL `17.12.0.002`.
- The Supabase migration API returned **39 entries**. The latest five are:
  - `20261230105201 happy_atomic_mission_graph_create_0032`
  - `20261230105204 happy_authenticated_mission_approvals_0033`
  - `20261230105207 happy_execution_request_task_binding_0034`
  - `20261230105210 happy_execution_request_founder_inbox_0035`
  - `20261230105228 happy_execution_request_task_contract_0036`
- These are hosted-ledger observations from the Supabase migration API. Their server-generated versions/names are not a one-to-one match for the source filenames; do not use `supabase db push` until the documented migration-history reconciliation is completed.
- Read-only table inventory confirms RLS enabled on the inspected tenant, execution, lease, outbox, reconciliation, and worker registry tables. Row counts are currently **0** for organizations, workspaces, organization/workspace memberships, tenant records, execution requests, approval events, task leases, dispatch outbox, reconciliation evidence, worker principal registry, worker tenant grants, and invocation ledger.
- Security lint still reports warnings, including leaked-password protection disabled, authenticated-callable SECURITY DEFINER functions, and an RLS initialization-plan performance warning. These require function-by-function grant/authorization review; do not blanket-revoke intended authenticated RPCs.
- No founder tenant, membership, worker principal, worker tenant grant, or execution data was created during this audit. No hosted DDL, grants, inserts, or worker activation were performed in this revalidation.

## Exact-head source validation

- PR #66: [HAPPY unified integration — disjoint recovery and FILE lifecycle port](https://github.com/razanaushad974-coder/HAPPY-BASE/pull/66), head `8f7786d3dafbe22ab57aee6cfe2a1c32f129f13b`, still open and unmerged.
- Exact-head GitHub Actions:
  - HAPPY CI run [52734084699](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084699): **PASS**.
  - AWS worker container validation run [52734084547](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084547): **PASS**.
  - PostgreSQL security integration run [52734084555](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084555): **PASS**.
  - Canonical PostgreSQL 17 migration/ledger replay run [52734084587](https://github.com/razanaushad974-coder/HAPPY-BASE/actions/runs/52734084587): **PASS**.
- These results prove the exact-head CI and disposable PostgreSQL replay gates only. They do not prove a live founder-to-worker execution or AWS worker activation.

## Activation decision

**NOT READY for live worker activation.** The hosted tenant and worker tables are empty; dedicated worker LOGIN/session identity, registered principal and tenant grants, verified AWS workload identity, deployed worker, live provider dispatch, and founder-authenticated end-to-end acceptance remain unproven. Existing AWS Organizations SCP restrictions remain an external blocker. Production remains untouched.

---

# HAPPY Supabase staging migration chain

**Status:** 36-migration ordered source chain; migrations through 0035 validated by isolated local replay. Migration 0036 is pending its own CI replay. Hosted migration application is NOT verified. Hosted migration application is NOT verified: the staging SQL endpoint timed out during read-only connectivity checks. No hosted DDL, grants, or production changes are claimed. Reconcile the hosted migration ledger before any staging apply.
**Generator:** Supabase CLI `supabase init` and `supabase migration new`.
**PostgreSQL target:** local Supabase stack, PostgreSQL 17.

## Ordered source mapping

| Order | Generated migration | Source draft |
|---:|---|---|
| 01 | `20261124122931_0001_canonical_tenant_identity.sql` | `20261123_canonical_tenant_identity_schema_candidate.sql` |
| 02 | `20261124122933_0002_tenant_scope_owner_role.sql` | `20261123_tenant_scope_rpc_owner_role_candidate.sql` |
| 03 | `20261124122934_0003_worker_registry_owner_role.sql` | `20261123_worker_registry_owner_role_candidate.sql` |
| 04 | `20261124122936_0004_execution_request_create_owner_role.sql` | `20261123_execution_request_create_owner_role_candidate.sql` |
| 05 | `20261124122938_0005_execution_request_decision_owner_role.sql` | `20261123_execution_request_decision_owner_role_candidate.sql` |
| 06 | `20261124122940_0006_worker_scheduler_owner_role.sql` | `20261123_worker_scheduler_rpc_owner_role_candidate.sql` |
| 07 | `20261124122942_0007_tenant_scope_authenticated_user_accessor.sql` | `20261124_authenticated_user_id_accessor_bootstrap_candidate.sql` |
| 08 | `20261124122944_0008_async_tenant_persistence.sql` | `20261119_async_tenant_persistence_schema_candidate.sql` |
| 09 | `20261124122946_0009_tenant_scope_owner_privileges.sql` | `20261123_tenant_scope_rpc_owner_privilege_candidate.sql` |
| 10 | `20261124122948_0010_execution_request_base.sql` | `20261123_execution_request_base_schema_candidate.sql` |
| 11 | `20261124122950_0011_authenticated_execution_envelope.sql` | `20261121_authenticated_execution_envelope_candidate.sql` |
| 12 | `20261124122952_0012_execution_request_create_owner_privileges.sql` | `20261123_execution_request_create_owner_privilege_candidate.sql` |
| 13 | `20261124122954_0013_execution_request_decision_owner_privileges.sql` | `20261123_execution_request_decision_owner_privilege_candidate.sql` |
| 14 | `20261124122955_0014_durable_mission_scheduler.sql` | `20261121_durable_mission_scheduler_candidate.sql` |
| 15 | `20261124122957_0015_worker_principal_registry.sql` | `20261122_worker_principal_registry_candidate.sql` |
| 16 | `20261124122959_0016_worker_registry_owner_privileges.sql` | `20261123_worker_registry_owner_privilege_candidate.sql` |
| 17 | `20261124123001_0017_worker_scheduler_rpcs.sql` | `20261122_worker_scheduler_rpc_candidate.sql` |
| 18 | `20261124123003_0018_worker_scheduler_owner_privileges.sql` | `20261123_worker_scheduler_rpc_owner_privilege_candidate.sql` |

| 19 | `20261128072322_0019_authenticated_tenant_context_rpc.sql` | `20261121_authenticated_tenant_context_rpc_candidate.sql` |
| 20 | `20261207153626_0020_execution_invocation_ledger.sql` | `20261207_execution_invocation_ledger_candidate.sql` |
| 21 | `20261207153627_0021_execution_invocation_ledger_owner_privileges.sql` | `20261207_execution_invocation_ledger_owner_privileges_candidate.sql` |
| 22 | `20261207153629_0022_execution_invocation_ledger_worker_grants.sql` | `20261207_execution_invocation_ledger_grant_candidate.sql` |
| 23 | `20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql` | `20261208_worker_persist_and_tenant_scope_discovery_candidate.sql` |
| 24 | `20261208180000_0024_authenticated_tenant_bootstrap.sql` | `20261208_authenticated_tenant_bootstrap_candidate.sql` |
| 25 | `20261208190000_0025_worker_execution_capability_allowlist.sql` | `20261208_worker_execution_capability_allowlist_candidate.sql` |
| 26 | `20261208200000_0026_worker_dispatch_rpc_grants.sql` | `direct exact-RPC role provisioning` |
| 27 | `20261208210000_0027_authenticated_tenant_record_reads.sql` | `authenticated Workspace memory read RPCs` |
| 28 | `20261209120000_0028_execution_request_membership_recheck.sql` | `re-check active tenant membership for authenticated execution requests` |
| 29 | `20261210100000_0029_restrict_generic_system_record_creation.sql` | `restrict generic creation of system-owned tenant records` |
| 30 | `20261210110000_0030_protect_system_records_from_generic_mutation.sql` | `protect system-owned records from generic mutation` |
| 31 | `20261211101627_0031_worker_login_role.sql` | `dedicated staging worker LOGIN role, created NOLOGIN pending secret provisioning` |
| 32 | `20261223100000_0032_atomic_mission_graph_create.sql` | `atomic tenant-scoped mission and task graph creation RPC` |
| 33 | `20261223120000_0033_authenticated_mission_approvals.sql` | `authenticated founder approval inbox and atomic mission/task decision RPCs` |
| 34 | `20261226100000_0034_execution_request_task_binding.sql` | `bind immutable execution requests to exact persisted mission/task action and target` |
| 35 | `20261226110000_0035_execution_request_founder_inbox.sql` | `authenticated founder-scoped read-only execution request inbox RPC` |\n| 36 | `20261226120000_0036_execution_request_task_contract.sql` | `bind execution capability and JSON input to immutable persisted task contract` |

## Verification boundary

- Local isolated PostgreSQL 17 migration replay is covered by the PR workflow; this proves migration syntax/order in the disposable test database only.
- Hosted Supabase project connectivity, applied migration versions, grants, and the dedicated worker LOGIN principal have not been verified. Do not infer hosted state from local replay.
- Production has not been migrated or modified.

## Explicit exclusions

- Superseded legacy tenant-context and execution-request RPC design notes; replacement read-only tenant-context RPC is included as migration 0019.
- Legacy file-mutation atomic-consume candidate.
- Migration 0025 applies the worker execution-capability claim allowlist before dispatch-role grants. PERSIST remains excluded from executable task capabilities.
- Migration 0026 provisions a restricted NOLOGIN dispatch role with a fixed RPC allowlist; LOGIN activation, secret provisioning, principal registration, and tenant grants remain separate operator gates.

## Required gates

- This chain is a faithful CLI-generated staging candidate, not a declaration that the SQL is safe to deploy.
- The original 22-migration chain passed clean replay on the isolated local Supabase PostgreSQL 17 stack; committed SHA-256 checksums and real Supabase Auth JWT tenant-isolation tests passed in the same workflow. This is local CI evidence only, not hosted staging approval.
- Migration 0023 passed clean replay on local Supabase PostgreSQL 17, including disposable dedicated-LOGIN tenant persistence and tenant-scope discovery checks. Hosted staging application and catalog verification are NOT currently verified; the SQL endpoint timed out during a later read-only connectivity probe.
- Migration 0024 adds an auth.uid()-bound first-tenant bootstrap RPC and founder-scope discovery; it creates no tenant rows at migration time.
- Migrations 0024–0026 require clean local PostgreSQL 17/JWT replay before hosted staging apply. This does not prove a hosted dedicated LOGIN session or worker readiness.
- Migration 0025 orders the execution-capability allowlist helper and claim-RPC enforcement before dispatch activation.
- Migration 0026 provisions a NOLOGIN dispatch role with exact CONTROL, VERIFY, and PERSIST RPC grants, no direct table privileges, and no owner-role memberships. It must pass local PostgreSQL 17 replay before hosted staging apply; LOGIN and secret provisioning remain operator-controlled.
- Migration 0027 adds authenticated-only tenant record read RPCs, owned by `happy_tenant_scope_rpc_owner`; `anon` and `service_role` are denied and direct `anon` table SELECT remains denied in the isolated local PostgreSQL 17 replay. Hosted staging application and catalog verification are NOT currently verified.
- **Hosted migration-ledger caveat:** the Supabase MCP `apply_migration` operation records server-generated version timestamps and migration names, while the checked-in CLI migration files retain their source timestamps. The hosted ledger versions therefore do not currently match the source filenames one-to-one. Do not run `supabase db push` against this hosted staging project until the source-to-hosted migration history has been reconciled using the supported Supabase migration repair workflow. The committed source chain remains clean-replayable locally; that is separate from remote CLI synchronization.
- Real Supabase Auth JWT tenant-isolation tests now pass on the disposable local Supabase stack (migration replay run #15). Hosted Supabase JWT validation and hosted worker LOGIN/pooler `session_user` identity verification remain outstanding.
- This generator itself does not link to or mutate a remote project. Hosted staging application is tracked separately in `docs/security/staging-activation-evidence.md`.
