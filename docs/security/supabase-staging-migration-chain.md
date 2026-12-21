# HAPPY Supabase staging migration chain

**Status:** 32-migration ordered source chain for isolated local replay. Migrations 0023–0027 have been applied to the explicitly authorized isolated staging project; no production apply. Hosted migration-ledger version reconciliation is still required before using `supabase db push` against staging.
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


| 28 | `20261209120000_0028_execution_request_membership_recheck.sql` | `direct reviewed membership recheck migration` |
| 29 | `20261210100000_0029_restrict_generic_system_record_creation.sql` | `direct reviewed system-record creation guard` |
| 30 | `20261210110000_0030_protect_system_records_from_generic_mutation.sql` | `direct reviewed system-record mutation guard` |
| 31 | `20261211101627_0031_worker_login_role.sql` | `direct reviewed NOLOGIN worker role bootstrap` |
| 32 | `20261216121637_0032_worker_principal_verifier_acl_hardening.sql` | `20261213_worker_principal_verifier_acl_hardening.sql` |

## Explicit exclusions

- Superseded legacy tenant-context and execution-request RPC design notes; replacement read-only tenant-context RPC is included as migration 0019.
- Legacy file-mutation atomic-consume candidate.
- `20261218_tenant_record_keyset_pagination_candidate.sql` remains design-only and excluded from the 32-migration chain. It defines authenticated tenant-scoped keyset paging with a stable primary-key cursor; the Supabase adapter implements the matching RPC contract but keyset paging is disabled by default and must be explicitly enabled only after local replay, JWT adversarial tests, and migration review. It does not promise a cross-request MVCC snapshot.
- Migration 0032 removes direct execution of the trusted worker-principal verifier from the worker LOGIN and API roles; only the scheduler RPC owner retains the helper grant.
- Migration 0025 applies the worker execution-capability claim allowlist before dispatch-role grants. PERSIST remains excluded from executable task capabilities.
- Migration 0026 provisions a restricted NOLOGIN dispatch role with a fixed RPC allowlist; LOGIN activation, secret provisioning, principal registration, and tenant grants remain separate operator gates.

## Required gates

- This chain is a faithful CLI-generated staging candidate, not a declaration that the SQL is safe to deploy.
- The original 22-migration chain passed clean replay on the isolated local Supabase PostgreSQL 17 stack; committed SHA-256 checksums and real Supabase Auth JWT tenant-isolation tests passed in the same workflow. This is local CI evidence only, not hosted staging approval.
- Migration 0023 passed clean replay on local Supabase PostgreSQL 17, including disposable dedicated-LOGIN tenant persistence and tenant-scope discovery checks. It was then applied to the explicitly authorized isolated staging project and its function owners, ACLs, PERSIST policies, and capability separation were verified read-only.
- Migration 0024 adds an auth.uid()-bound first-tenant bootstrap RPC and founder-scope discovery; it creates no tenant rows at migration time.
- Migrations 0024–0026 require clean local PostgreSQL 17/JWT replay before hosted staging apply. This does not prove a hosted dedicated LOGIN session or worker readiness.
- Migration 0025 orders the execution-capability allowlist helper and claim-RPC enforcement before dispatch activation.
- Migration 0026 provisions a NOLOGIN dispatch role with exact CONTROL, VERIFY, and PERSIST RPC grants, no direct table privileges, and no owner-role memberships. It must pass local PostgreSQL 17 replay before hosted staging apply; LOGIN and secret provisioning remain operator-controlled.
- Migration 0027 adds authenticated-only tenant record read RPCs, owned by `happy_tenant_scope_rpc_owner`; `anon` and `service_role` are denied and direct `anon` table SELECT remains denied. It has been applied to isolated staging and verified through catalog checks plus rollback-only negative membership tests.
- Migration 0032 was generated by Supabase CLI and replayed from an empty local Supabase PostgreSQL 17 database. The exact-head replay also passed dedicated worker LOGIN, tenant persistence, real Auth JWT tenant isolation, atomic mission graph, founder approval, and Model B recovery SQL integration checks. This is isolated local evidence only; it is not hosted apply approval.
- **Hosted migration-ledger caveat:** the Supabase MCP `apply_migration` operation records server-generated version timestamps and migration names, while the checked-in CLI migration files retain their source timestamps. The hosted ledger versions therefore do not currently match the source filenames one-to-one. Do not run `supabase db push` against this hosted staging project until the source-to-hosted migration history has been reconciled using the supported Supabase migration repair workflow. The committed source chain remains clean-replayable locally; that is separate from remote CLI synchronization.
- Real Supabase Auth JWT tenant-isolation tests now pass on the disposable local Supabase stack (migration replay run #15). Hosted Supabase JWT validation and hosted worker LOGIN/pooler `session_user` identity verification remain outstanding.
- This generator itself does not link to or mutate a remote project. Hosted staging application is tracked separately in `docs/security/staging-activation-evidence.md`.
| 33 | `20261221180000_0033_partial_blocked_mission_scheduler.sql` | `direct reviewed partial-blocked mission scheduler eligibility correction` |
