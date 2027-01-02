# Canonical FILE mutation grant lifecycle — schema reconciliation

**Status: DESIGN ONLY.** This document records the exact contract needed before a canonical migration can be authored. It does not authorize migration application, hosted Supabase writes, worker activation, FILE execution, or PR merge.

## 1. Canonical durable request source

The durable request source is `private.execution_requests` from the execution-request base plus the authenticated execution-envelope layer. Do not copy the second, minimal `private.execution_requests` definition embedded in `supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql`.

The current envelope columns are:

- Identity and tenant: `request_id`, `task_id`, `mission_id`, `requester_user_id`, `executor_user_id`, `organization_id`, `workspace_id`.
- Lifecycle: `status`, `created_at`, `requires_approval`, `approval_status`, `required_approval_role`, `risk`, `decided_at`, `decided_by`, `decision_reason`.
- Immutable intent: `capability`, `action`, `input` (JSONB), `target_reference` (JSONB), `input_digest`, `envelope_digest`, `idempotency_key`.

The current creation RPC is self-execution v1: both requester and executor are derived from `auth.uid()`. No caller-supplied principal ID is permitted. Delegated execution is a separate design and must not be smuggled into the FILE grant RPC.

The execution-envelope and owner-privilege SQL files currently carry DESIGN-ONLY warnings. Their contents are a schema/privilege design reference, not proof that the hosted database has these objects or that they are approved for deployment.

## 2. Exact FILE operation binding

The runtime's FILE operation parser is `extractOperation()` in `src/core/execution/file-execution-adapter.ts`. Its current behavior is:

1. Treat persisted `execution_requests.input` as a JSON object.
2. Accept exactly one representation: either a direct operation object (`operation` preferred over `action`, plus `path`), or exactly one object in `changes`, or exactly one object in `fileChanges`.
3. A direct operation and either array field together are rejected. Supplying both array fields is rejected. An array with zero or more than one entry is rejected. A malformed sole array entry is rejected; the parser never skips it or chooses a later operation.
4. Operation name is `operation` when it is a string; otherwise `action`. Allowed actions are `READ`, `CREATE`, `MODIFY`, `COPY`, `MOVE`, `RENAME`, or `DELETE`, and `path` must be a string.
5. The normalized operation carries `action`, `path`, optional string `destinationPath`, optional string `content`, and optional string `expectedPreviousContentHash`.
6. The durable request's `action` must equal the normalized operation's `action`. The durable target reference must identify `entityType = 'FILE'` and a non-empty `entityId`.

This strict single-operation grammar is implemented in `src/core/execution/file-execution-adapter.ts` at PR #54 head `35726489eb04aa52d75b488daf1d12913cb9902d`, with regression tests proving ambiguous envelopes are rejected before executor invocation. SQL grant creation and consumption must implement this exact grammar against the persisted request JSONB; until SQL parity and row-to-digest binding are proven, keep FILE mutations disabled.

Path validation is also a separate required invariant. The runtime rejects blank paths, control characters, absolute POSIX/Windows paths, drive-prefixed paths, and any path segment equal to `..`. Grant creation must call the same canonical path validator (or a proven SQL-equivalent) for both source and destination; digest equality alone is not path safety.

## 3. Digest binding

The current TypeScript V2 digest uses this exact ordered field set:

1. `requestId` from `request_id`
2. `requestAction` from durable `action`
3. `taskId`
4. `missionId`
5. `capability`
6. `action` from normalized FILE operation
7. `sourcePath` from normalized `path`
8. `destinationPath` (null when absent)
9. `content` (null when absent)
10. `expectedPreviousContentHash` (null when absent)
11. `targetEntityType` from `target_reference.entityType`
12. `targetEntityId` from `target_reference.entityId`

Serialization is `HAPPY_FILE_MUTATION_OPERATION_V2`, followed by ordered `key=byte_length:value` records, UTF-8 byte lengths, `-1:` for null, `0:` for empty string, and LF record framing. Use `octet_length(convert_to(value,'UTF8'))`; do not hash `jsonb::text` or use character length. The PostgreSQL 17 golden-vector fixture proves byte parity, not request-row-to-grant binding.

The V2 FILE operation digest is named `operationDigest` in the TypeScript grant contract and `operation_digest` in the canonical grant storage/RPC contract. It is distinct from the durable execution request's general `input_digest`, which hashes the full JSON input. The SQL lifecycle must expose and validate `operation_digest` consistently, including the `p_operation_digest` lookup/consume argument; it must never overload or rename the generic request `input_digest`.

## 4. Grant lifecycle data model

A canonical grant row must reference the existing durable request and duplicate its immutable scope/principal binding only to make the grant independently queryable and enforceable:

- grant ID, request ID, task ID, mission ID;
- requester, executor, organization, workspace;
- FILE target type and target entity ID;
- operation, source path, nullable destination path;
- V2 operation digest;
- required organization role;
- status, expiry, created/decided/consumed timestamps;
- approver identity only after an authorized decision.

Use composite foreign keys where possible to bind organization/workspace and request scope. Add uniqueness/idempotency that prevents multiple simultaneously live grants for the same request + operation digest unless an explicit renewal/reapproval policy is designed. Store all decisions and revocations in append-only audit events; do not encode decision history only in mutable grant columns.

The lifecycle must be distinct from `execution_request_approval_events`: approving the generic execution request does not create or approve a FILE mutation grant.

## 5. RPC contract and transaction rules

### Create pending grant

- Accept only request ID and a bounded expiry/TTL policy input; do not accept requester, executor, approver, organization, workspace, operation, path, target, or digest from the caller.
- Derive actor from `auth.uid()`; load and lock the canonical request and its tenant rows.
- Require active tenant scope, `capability = 'FILE'`, request `status = 'READY'`, `approval_status = 'APPROVED'`, `requires_approval = true`, and the supported request risk/role policy.
- Derive the normalized FILE operation and target from the persisted JSONB envelope; require request action/action match and safe source/destination paths.
- Compute V2 digest in PostgreSQL from those persisted values in the same transaction that inserts the PENDING grant.
- Derive requester/executor from the locked request; reject any identity mismatch with the authenticated actor under self-execution v1.
- Create only PENDING grants and append a GRANT_CREATED audit event atomically.

### Approve or reject

- Derive approver exclusively from `auth.uid()`.
- Lock in one globally documented order: organization → workspace → execution request → organization memberships sorted by user UUID → workspace memberships sorted by user UUID → grant.
- Require active organization and workspace, active requester/executor/approver membership as applicable, and an explicit organization-role allowlist. Workspace role is membership evidence only and must not elevate approval authority.
- Reject approver = requester or approver = executor. Enforce this both in SQL and with constraints where possible.
- Transition only PENDING grants; write immutable decision event in the same transaction.
- Recheck request remains READY/approved and the persisted operation digest still matches the grant.

### Revoke or cancel

- Define an explicit actor policy (requester, approver, or authorized tenant founder/admin) before implementation.
- Serialize using the same lock order as approval and consumption.
- Permit only documented transitions; never mutate immutable operation/principal/tenant bindings.
- Append a distinct REVOKED/CANCELLED audit event in the same transaction.

### Consume

- Keep the current request-scoped user-JWT model: executor is `auth.uid()`; no service-role fallback.
- Re-read and lock all relevant rows using the same lock order.
- Re-derive operation fields and digest from the canonical request row; compare every immutable grant binding.
- Revalidate active membership, current approver organization role, expiry using database time, request status, and distinct requester/executor/approver rules.
- Atomically transition exactly one APPROVED, unexpired grant to CONSUMED and append a same-transaction CONSUMED event. Concurrent attempts must yield one winner.

## 6. Required tests before a migration can be considered canonical

Run against migration-created PostgreSQL 17 objects and authenticated Supabase JWT/PostgREST sessions:

- Direct operation parsing, `operation` vs `action` precedence, nested `changes` and `fileChanges`, malformed and ambiguous multi-operation payloads.
- All operation fields, null vs empty values, multilingual UTF-8, embedded LF, and TypeScript/PostgreSQL V2 digest parity.
- Persisted input/target/action changed or mismatched; request ID/task/mission/tenant/principal mismatch.
- Request not READY, not approved, wrong capability, missing FILE target, unsafe paths, expired request/grant.
- Cross-tenant reads and writes, inactive organization/workspace, membership revocation and role downgrade races.
- Requester/executor/approver self-approval permutations.
- Concurrent create/idempotency, approve/reject, revoke/consume, and multiple consume attempts.
- Append-only audit completeness and rollback behavior when any event insert fails.
- Least-privilege owner roles: NOLOGIN/NOBYPASSRLS, exact table/column grants, no API/worker login role membership, no service-role execution bypass.

## 7. Explicit non-goals and release gates

This design does not implement FILE READ. READ requires its own path-scoped authorizer and must remain default-deny.

This design does not enable a workspace provider, API route, worker dispatch, or production execution. Those require separate tenant-isolation and runtime acceptance.

Do not apply any DESIGN-ONLY execution-envelope/owner-privilege SQL to hosted/shared Supabase, do not enable FILE mutations, do not merge the stacked PRs, and do not deploy until the canonical schema, grant lifecycle, parser/digest parity, provider, route/worker wiring, FILE READ policy, and exact-head integration tests have all been reviewed and explicitly approved.




## 8. Migration-chain and manifest reconciliation — current checkpoint (2026-12-16)

A branch-graph and file-level audit was performed before authoring SQL. PR #13's initial CLI-generated migration chain merged on 2026-12-12 as `187be91680c50523c1743e5dfc7584654490fdb3`. That merge commit and PR #54/#55 heads are graph-diverged; however, direct file fetches confirm that the PR #54/#55 feature lineage contains the canonical migration files. Commit-graph divergence alone is not a reason to merge or reset branches.

Verified on both `feat/file-execution-request-scoped-composition` and this PR #55 branch:
- `0001_canonical_tenant_identity`, `0010_execution_request_base`, `0011_authenticated_execution_envelope`, and `0020_execution_invocation_ledger` are present with matching Git blob IDs.
- Migrations `0028_execution_request_membership_recheck`, `0029_restrict_generic_system_record_creation`, `0030_protect_system_records_from_generic_mutation`, and `0031_worker_login_role` are also present.
- The previous migration manifest stopped at 0027 and the checksum file stopped at 0026, despite the branch containing 31 migration SQL files.

**Completed reconciliation in this PR branch:**
1. Updated `docs/security/supabase-staging-migration-chain.md` to 31 ordered entries, including explicit mappings for migrations 0028–0031.
2. Extended `docs/security/supabase-staging-migration-checksums.sha256` to 31 entries. SHA-256 values for 0027–0031 were calculated from the fetched UTF-8 file contents; the calculation implementation was cross-checked against the existing 0001 checksum before appending.
3. Hardened `scripts/security/generate-staging-migration-chain.sh`: before accepting a 32-file chain or extending a 31-file chain, it verifies checksum count, exact migration-path set and `sha256sum --check`. It now fails closed on missing, extra, mismatched or stale checksum entries rather than silently overwriting them.
4. Added the migration generator to the general security workflow's `bash -n` validation.
5. Added the PR #54 base branch to the local canonical migration replay workflow's PR target list, so this lineage receives the clean local Supabase/PostgreSQL 17 replay and JWT tenant-isolation checks.

**Next migration already staged as a reviewed draft:** `supabase/drafts/20261213_worker_principal_verifier_acl_hardening.sql`. The generator is designed to create it as migration 0032, then update the manifest/checksums and replay the full chain. This worker ACL hardening is a prerequisite to finish the current migration sequence; the FILE grant lifecycle should follow as migration 0033, not replace or skip 0032.

**Exact-head verification completed successfully (2026-12-17):** on commit `fb62e378897db62f0053503fded2189e3b1316cd`, HAPPY CI run `49806078425` passed lint, TypeScript, security/contract tests, and production build. Canonical PostgreSQL 17 replay run `49806078668` passed manifest/checksum coverage, generated migration 0032, replayed the full 32-migration chain from an empty local Supabase stack, verified the dedicated worker LOGIN and tenant persistence RPCs, exercised real Supabase Auth JWT tenant isolation, atomic mission graph and founder approval RPCs, validated Model B recovery SQL, and uploaded replay evidence. This is isolated local evidence only: the existing canonical SQL remains DESIGN-ONLY, it does not prove hosted schema state, and hosted migration-ledger versions still require separate read-only reconciliation before any hosted change. No hosted write is authorized here.

After the exact-head replay passes, implement FILE grant create/approve/reject/revoke/consume against the canonical `private.execution_requests` and membership tables, with persisted-envelope parser parity, V2 operation digest binding, safe path validation, deterministic lock order, role/membership revocation races, append-only audit, and one-winner consumption. Then wire the existing request-scoped FILE composition and a separate FILE READ policy. Both remain fail-closed until migration-backed PG17/JWT tests pass.


## 9. Runtime-to-database contract audit — 2026-12-17

A direct source audit of PR #54 head `35726489eb04aa52d75b488daf1d12913cb9902d` confirms the runtime boundary and the remaining database gap:

- `createRequestScopedSupabaseFileExecutionAdapter` verifies the request JWT identity, loads the durable execution request, checks canonical tenant membership, and refuses to proceed without an explicitly supplied `TenantWorkspaceProvisioner`. It does not create or enable a storage provider, route, or worker dispatch.
- The composition uses `SupabaseAuthenticatedNamedExecutorGrantLookupStore`, which calls `resolve_authenticated_file_mutation_approval_grant`, and `SupabasePersistedApproverMembershipProvider`, which calls `resolve_authenticated_file_mutation_approver_membership`.
- Final consumption is delegated to `SupabaseTransactionalNamedExecutorGrantStore`, which calls `consume_file_mutation_approval_grant` using the same request-scoped executor JWT and does not send caller-supplied principal IDs.
- The lookup store is intentionally read-only; its `consumeApprovedGrant` implementation always returns false. The transactional wrapper is therefore the only consume path.
- There are no matching runtime adapters yet for creating a FILE grant, deciding (approve/reject), or revoking a grant. Generic execution-request approval is a separate first approval and cannot substitute for this second FILE-specific decision.
- The existing draft `20261121_authenticated_file_mutation_grant_lookup_rpc_candidate.sql` is not canonical: it depends on the legacy grant table from the blocked atomic-consume candidate and provisions `happy_file_grant_lookup_rpc_owner` as `BYPASSRLS`. That conflicts with the required canonical `NOLOGIN NOBYPASSRLS` owner boundary and must not be copied into migration 0033.
- The existing legacy consume candidate also creates a second, incompatible `private.execution_requests` table and grants broad `service_role` table access. It must remain excluded.

**Implementation sequence and current branch reconciliation (2026-12-25):** the branch contains `SupabaseFileMutationGrantLifecycleRpcClient` and `SupabaseAuthenticatedFileMutationGrantLifecycleStore` in `src/core/tenant/supabase-private-tenant-stores.ts`. It also contains authenticated API routes for grant create/get, founder inbox, approve/reject, and revoke (`src/app/api/execution/**/file-grant*/route.ts`), plus Founder Dashboard UI for pending-grant listing and approve/reject (`src/app/founder/founder-dashboard-client.tsx`). The route contract tests cover the authenticated session, bounded request shape, no caller-supplied actor IDs, private/no-store responses, and explicit `dispatch: NOT_DISPATCHED`. Therefore the earlier suggestion that routes and Founder Dashboard actions still need to be added was incorrect; they already exist.

**Remaining precise gaps:** (1) the FILE lifecycle SQL is still `supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql`; it is not in the canonical migration chain. Migration `20261223120000_0033_authenticated_mission_approvals.sql` is a separate mission-approval migration, not FILE grant lifecycle migration 0033. (2) the current Founder Dashboard source includes an authenticated revoke action (`revokeFileGrant`) in addition to approve/reject; this UI capability is source-present, while live hosted route/RPC acceptance remains unverified; the revoke API route exists. (3) grant creation is exposed as an authenticated API route, but a verified user-facing task/command flow must be proven to call it after generic execution-request approval. (4) the lifecycle store is not part of `createRequestScopedSupabaseFileExecutionAdapter`; this does not prevent the separate lifecycle routes from working, but the execution composition and worker still lack a complete trusted FILE dispatch protocol. (5) no production-ready tenant-isolated persistent workspace provider or path-scoped READ authorizer is configured. The current worker remains AI-only and approval routes explicitly do not dispatch FILE operations.

Next: review and promote the FILE candidate only after exact prerequisite-chain and role/RLS audit; add canonical PG17 + real Supabase Auth/PostgREST JWT tests against the promoted migration; wire grant creation into the approved task lifecycle; add founder/ executor revoke UX; and implement a trusted worker-side grant validation/atomic consume + tenant storage + verification/evidence protocol. Keep FILE execution fail-closed and FILE READ disabled until those gates pass.

## 10. Integration-harness scope audit — 2026-12-17

The current PostgreSQL security workflow is useful regression coverage, but its FILE transaction suite is **not** a canonical migration-0033 test:

- `.github/workflows/postgres-security-integration.yml` invokes `scripts/security/postgres-file-grant-transaction-integration.sh` and watches `supabase/drafts/**` / `supabase/tests/**`.
- That script drops and recreates `private` and `auth`, then applies `supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql` followed by `supabase/drafts/20261121_authenticated_file_mutation_grant_lookup_rpc_candidate.sql`.
- Consequently, its current passing result proves the legacy isolated fixture's lookup/consume behavior only. It does not prove migration 0033 works against the canonical `private.execution_requests` envelope, canonical tenant identities, or the NOLOGIN/NOBYPASSRLS owner boundary.
- The script's seed path directly inserts grants and changes them to APPROVED as a superuser. It does not exercise authenticated grant creation, a separate FILE-specific approve/reject RPC, or the canonical approval actor policy.

**Required test-harness correction before calling FILE lifecycle complete:**

1. Keep the legacy integration test only as explicitly labelled legacy regression coverage, or remove it once canonical coverage replaces it. Never treat its green status as canonical evidence.
2. Add a separate disposable PostgreSQL 17 canonical fixture that applies the exact canonical identity, request-base, execution-envelope, tenant persistence and owner-privilege objects in dependency order, then applies the proposed migration-0033 candidate.
3. The new fixture must create a real request envelope through the authenticated request RPC, complete generic founder approval through the existing decision RPC, and then exercise FILE grant creation and its independent FILE decision under distinct authenticated JWT subjects.
4. Test NOLOGIN/NOBYPASSRLS owner attributes, function ownership, exact table/column grants, RLS policies, default PUBLIC EXECUTE revocation, and absence of membership by `anon`, `authenticated`, `service_role`, `authenticator`, and worker LOGIN roles.
5. Verify parser parity and V2 operation digest from the persisted request row; include malformed JSONB, null/empty/multilingual fields, unsafe paths, mismatched request/action/target/tenant/principal bindings, expiry, membership revocation and role downgrade races, append-only event rollback, concurrent idempotent create, approve-vs-reject race, revoke-vs-consume race, and exactly one consume winner.
6. Add authenticated PostgREST/JWT integration where the CI environment supports a local Supabase stack. A manually set PostgreSQL claim is useful for transaction tests but is not, by itself, proof of JWT signature verification or PostgREST authorization behavior.

Until this separate canonical harness exists and passes on the exact migration-0033 head, mark FILE mutation as **NOT CONNECTED / FAIL CLOSED**. Do not promote the legacy fixture's green status into a release claim.



## 11. Exact-head validation and legacy-fixture labelling — 2026-12-17

On PR #55 commit `e8196529ab458ac15d604fad9ebbe443d3d22cc0`, the exact-head HAPPY CI run `49993540251` completed successfully (lint, TypeScript, security/contract tests, and production build). The canonical local Supabase/PostgreSQL 17 replay run `49993540408` also completed successfully, including the existing migration-chain and security-extension replay. These checks validate the current branch changes and existing canonical replay scope; they do **not** include FILE grant migration 0033, because migration 0033 has not been authored or added to the chain.

The legacy FILE script now begins with an explicit LEGACY-ONLY warning, and the PostgreSQL security workflow labels its step `Run LEGACY FILE grant regression checks (not canonical migration 0033)`. This is a naming/scope correction, not new canonical FILE lifecycle coverage. The exact commits are `4fe906cd70be5bd38ea083e5692f959cdeb3affc` (script) and `e8196529ab458ac15d604fad9ebbe443d3d22cc0` (workflow). No production deployment, hosted Supabase write, worker activation, or PR merge occurred.

## 11A. Exact-head replay and current FILE gate — 2026-12-17

On PR #55 head `659417faa0563d0e81b481a7308f4e4a0783a19a`, all three exact-commit workflows completed successfully:

- HAPPY CI `49995089641`: SUCCESS.
- PostgreSQL security integration `49995089748`: SUCCESS.
- Canonical Supabase migration replay `49995089698`: SUCCESS. Its job replayed the committed chain from an empty isolated local Supabase/PostgreSQL 17 database, verified migration manifest/checksum coverage, checked the dedicated worker LOGIN and tenant persistence RPCs, exercised real local Supabase Auth JWT tenant isolation, mission graph and founder-approval RPCs, and validated the draft Model B recovery SQL.

The committed chain contains 32 ordered migrations and ends with `0032_worker_principal_verifier_acl_hardening.sql`. The replay workflow's FILE-related legacy integration remains separate from this canonical migration replay; a green legacy FILE fixture is not evidence for a canonical FILE grant lifecycle.

**No migration 0033 exists on this PR head.** The canonical FILE grant lifecycle remains unimplemented: no canonical grant table, second FILE-specific create/approve/reject/revoke/consume RPC set, canonical append-only FILE grant events, or canonical PG17/JWT lifecycle fixture has been added. Existing lookup/approver/consume runtime adapters still reference RPC contracts that are not supplied by the current canonical migration chain. The FILE authorizer remains unwired and the tenant workspace provider, API route/worker dispatch integration, and separate FILE READ authorizer remain absent.

The next implementation must add the migration and its dedicated canonical integration fixture together, then extend runtime adapters only after the RPC contract exists. Do not represent the current 32-migration replay as FILE lifecycle coverage, do not enable FILE operations, and do not apply any migration to hosted Supabase from this branch. PR #55 remains draft/unmerged; production, hosted Supabase, AWS and deployment state remain untouched.

## 12. Latest request-scoped adapter synchronization — 2026-12-18

PR #55 now carries the exact FILE execution adapter and regression-test files from PR #54 head `0a5dc721bd3e126047f59d48342264bb159ad386`:

- `src/core/execution/file-execution-adapter.ts` — synchronized in commit `c374983d46599dc3ff3873ea6d3f62162622f21d`; Git blob `fa31f94261516da6bdc7f1e62b253d811bf8f91f`.
- `src/tests/core/execution/file-execution-adapter.test.ts` — synchronized in commit `3e9bbbe5a3aca2ebbf0e44fc631b9cfc8876bc1f`; Git blob `34c265b733c0ea46e9ee8eb32b1d2220ad4830be`.

Exact-head checks for PR #55 head `3e9bbbe5a3aca2ebbf0e44fc631b9cfc8876bc1f` completed successfully:

- HAPPY CI (lint, typecheck, security contracts, build): run `50226043115`, SUCCESS.
- PostgreSQL integration: run `50226043041`, SUCCESS. Its FILE-specific legacy regression remains legacy-only, not canonical migration-0033 coverage.
- Canonical migration replay on local Supabase/PostgreSQL 17: run `50226043103`, SUCCESS. The workflow's optional generated-ledger commit step was skipped; no hosted migration or database was changed.
- Vercel Preview Comments: SUCCESS.

This synchronization carries the latest strict parser, durable request-action matching, operation-shape validation, empty-hash rejection, and exact executor changed-file evidence checks into the reconciliation branch. It does not add migration 0033, canonical FILE grant lifecycle RPCs, or canonical FILE lifecycle tests. The release gate in section 11 remains unchanged: FILE stays NOT CONNECTED / FAIL CLOSED; no merge, hosted Supabase write, worker activation, or production deployment is authorized by this checkpoint.


## 13. Exact-head verification refresh — 2026-12-18

A fresh GitHub check-run query confirms the current request-scoped FILE adapter branch and this reconciliation branch are both still open Draft PRs and remain unmerged:

- PR #54 head `0a5dc721bd3e126047f59d48342264bb159ad386`: HAPPY CI runs `50105982417` and `50106000088` SUCCESS; PostgreSQL integration `50106000343` SUCCESS; AWS worker container validation `50106000052` SUCCESS; Vercel Preview Comments SUCCESS.
- PR #55 head `39d7307aa1e7f15a3035968c6884b3b9e5a84e20`: HAPPY CI `50254966237` SUCCESS; PostgreSQL integration `50254966331` SUCCESS; canonical local Supabase/PostgreSQL 17 replay `50254966139` SUCCESS; Vercel Preview Comments SUCCESS.

The PR #55 replay is an exact-head clean replay of the existing 32-migration chain and its currently configured security extensions. It does not add or validate a canonical FILE grant migration. The FILE lifecycle remains NOT CONNECTED / FAIL CLOSED; no migration 0033 exists on this head. The green legacy FILE transaction fixture is still explicitly legacy-only.

No migration was applied to hosted Supabase, no AWS worker was activated, no deployment was promoted, and neither PR was merged. The next implementation gate remains a canonical migration plus a dedicated PG17 and real local Supabase Auth/PostgREST lifecycle fixture; a documentation update or green existing-chain replay cannot substitute for that evidence.


## 14. Strict persisted FILE envelope wrapper validation — 2026-12-18

The request-scoped adapter now rejects unknown keys on the outer persisted FILE input object before selecting a direct operation or the single-item `changes` / `fileChanges` form. This closes a parser gap where an outer wrapper field (for example a caller-selected `workspaceId`) could be ignored by the executor adapter while remaining present in the generic request digest.

- PR #54 implementation commit: `d0bb3d3776ff1bc7e98b677742f9a74bef18b263`.
- PR #54 regression test commit: `ad6ffb8d8eb05a35e6846f081e28c6dc344c29e1`.
- PR #55 synchronized implementation commit: `51f07155bd04e044a0fb2fb9da7cf060e5061ee9`.
- PR #55 synchronized regression test commit: `ce21c01f9b6c543d262a63db3acd59dbc55d90b1`.

The regression case supplies a valid one-item `changes` array plus an unrecognized outer `workspaceId`; it must be rejected before either authorization or executor invocation. The accepted outer-envelope keys are explicitly enumerated and match the adapter's supported direct-operation and one-item-array contract.

At the time of this note, PR #54 exact-head CI, PostgreSQL integration, and AWS worker validation have started but have not completed. PR #55's synchronized branch checks have not yet appeared. No test result is claimed for these new commits. This parser hardening does not implement the canonical FILE grant lifecycle: migration 0033, grant RPCs, canonical JWT lifecycle fixture, persistent tenant workspace provider and production dispatch remain outstanding. FILE remains NOT CONNECTED / FAIL CLOSED.


## 15. Exact-head checks and migration-0033 generator correction — 2026-12-18

The strict persisted-envelope wrapper-validation update is now validated on both synchronized branches:

- PR #54 head `ad6ffb8d8eb05a35e6846f081e28c6dc344c29e1`: HAPPY CI run `50264465862`, PostgreSQL security integration `50264465882`, and AWS worker container validation `50264465932` all completed SUCCESS.
- PR #55 pre-generator-update head `56933475300e5fc847b9d0dea13227370472dedd`: HAPPY CI `50264519799`, PostgreSQL security integration `50264519608`, and canonical local Supabase/PostgreSQL 17 replay `50264519577` all completed SUCCESS.

A fresh directory listing of the PR #55 branch confirms that no file named `supabase/drafts/20261217_file_mutation_grant_lifecycle_candidate.sql` exists, and no migration 0033 exists. The only FILE SQL drafts present are the legacy atomic-consume candidate and the older authenticated lookup/approver candidate; neither is the canonical lifecycle candidate and neither is safe to promote wholesale. The previous section's wording that a reviewed FILE lifecycle draft was already staged was inaccurate; this section supersedes that implication.

The migration generator also had an unreachable 0033 append branch: its generic 32-migration success branch appeared before the more specific 32-migration-plus-0033-candidate branch and exited first. Reordered the specific candidate branch before the generic acceptance branch and corrected the stale 31-migration comment. This is a generator control-flow fix only; it does not create a FILE SQL candidate, migration 0033, or enable FILE execution.

- Generator correction commit: `758a6f6749fd95a65f28544090b8d42ab22f7041`.
- The generator correction has not yet been validated by an exact-head CI/replay run at the time this section was written.

Release state is unchanged: PR #54 and PR #55 remain Draft/Open and unmerged; FILE remains NOT CONNECTED / FAIL CLOSED; no hosted Supabase write, AWS worker activation, Vercel deployment, or production change has been performed.


## 16. Separate FILE operation digest from execution-envelope input digest — 2026-12-18

The named-executor FILE grant runtime contract previously reused the name `inputDigest` / `input_digest` for the SHA-256 value produced by `createFileMutationOperationDigest`. That value is not the generic execution request's `input_digest`: it is the V2 canonical digest over request identity, action, source/destination paths, content/precondition, and FILE target identity.

The runtime grant contract now names this binding explicitly as `operationDigest` / `operation_digest`:
- `NamedExecutorGrantLookup` and its persisted grant contract use `operationDigest`.
- The authenticated lookup and transactional consume client contracts use `p_operation_digest`.
- The Supabase lookup adapter selects and validates `operation_digest`; the legacy private-table reader contract also uses that name but remains disabled for direct consumption.
- Tenant-store tests assert the renamed field and RPC argument, including exact binding and fail-closed behavior.

This is a runtime-contract clarification/preparation only. It does not create the canonical grant table or RPCs, and it does not rename the generic execution envelope's existing `input_digest`. Migration 0033 must persist a distinct `operation_digest` column and recompute/verify it against the exact persisted request operation using the V2 UTF-8 byte-length framing. The legacy SQL fixtures remain legacy-only and are not updated or promoted by this change.

Implementation commits:
- `7bdf3c34600b3def44f597e496ea86c1414f18bc` — named-executor authorizer contract.
- `20b318479bb4fc108067230b5df986ee6fb396fd` — Supabase grant store contract.
- `e45839924113746528e92804301909f2d1d91cb9` — tenant-store regression tests.

The PR remains Draft/Open. Run exact-head CI, PostgreSQL integration and clean local Supabase/PostgreSQL 17 replay before treating this contract synchronization as validated. FILE execution remains NOT CONNECTED / FAIL CLOSED until migration 0033, its canonical JWT lifecycle fixture, the persistent tenant workspace provider, and authenticated API/worker wiring are implemented and verified.

## 17. Exact-head regression fix and validation — 2026-12-18

The operation-digest contract synchronization exposed one stale FILE execution-composition test fixture. The fixture still returned the legacy input_digest field, so the grant lookup could not bind to the new operation_digest contract and the test observed WAITING_APPROVAL instead of the expected terminal result.

- Regression correction: 017f39c4f1675715fedb8a97841a460e4e0c0992.
- Updated fixture: src/tests/core/execution/supabase-file-execution-composition.test.ts; it now returns operation_digest for the grant row.
- Exact-head HAPPY CI run 50268912006: SUCCESS.
- Exact-head PostgreSQL security integration run 50268911958: SUCCESS.
- Exact-head clean local Supabase/PostgreSQL 17 migration/security-extension replay run 50268911964: SUCCESS.

These checks validate the branch at commit 017f39c4f1675715fedb8a97841a460e4e0c0992. They do not validate or imply the existence of migration 0033, canonical FILE grant create/approve/reject/revoke/consume RPCs, or a real authenticated FILE lifecycle fixture. The currently replayed migration chain remains the existing 32-migration chain.

The canonical execution-request envelope remains self-execution v1: its create RPC derives both requester and executor from the authenticated user. A FILE grant must therefore bind to that persisted executor and independently authenticated approver; it must not copy the legacy candidate's duplicate execution-request schema or broad service-role grants. The V2 FILE operation digest remains a separate field from generic request input_digest.

Outstanding release gates remain: a canonical 0033 grant lifecycle candidate; PG17 adversarial transaction/concurrency tests against the canonical schema; real local Supabase Auth/PostgREST JWT tests; provider adapters for grant creation and decision/revocation/lookup/consumption; persistent tenant workspace provider; authenticated API/worker composition; and a separately reviewed FILE READ authorization policy.

No hosted Supabase migration or write, AWS provisioning, worker activation, PR merge, or production deployment was performed. FILE mutations and READ remain NOT CONNECTED / FAIL CLOSED.

## 18. Migration-chain status is not deployment approval

The repository currently contains files numbered 0001 through 0032 under supabase/migrations, but the foundational identity, tenant persistence, execution-request, execution-envelope, and owner-privilege SQL still carries explicit DESIGN-ONLY / DO NOT APPLY warnings. The isolated PostgreSQL 17 replay workflow is a disposable validation harness; its success is not evidence that these candidates are approved for a connected Supabase project or that the hosted database has the represented schema.

Before authoring or promoting 0033 as an ordered deployable migration, the Stage 0 identity baseline and all required tenant/execution-request prerequisites must receive explicit schema and privilege review. In particular, confirm the exact deployed schema, table constraints, RLS policies, function owners, default privileges, and grants in the isolated fixture. Until that prerequisite is met, any FILE lifecycle SQL must remain a clearly labelled draft and must not be inserted into the deployable migration chain.

This is a safety boundary, not a claim that the lifecycle work is complete. The canonical FILE lifecycle and all authenticated runtime wiring remain release blockers.


## 19. Canonical execution-request prerequisite source audit — 2026-12-18

A fresh recursive tree and source-file audit corrects the earlier inventory: the canonical execution-request owner-role and privilege candidates do exist on this branch. The following files were fetched and reviewed directly; their presence does not change their explicit DESIGN-ONLY status.

| Layer | Exact repository file | Reviewed blob |
|---|---|---|
| Stage 0 identity tables | `supabase/migrations/20261124122931_0001_canonical_tenant_identity.sql` | `4b1048812e53f04c9792c644c79174ac64edb8c2` |
| Tenant-scope owner role | `supabase/migrations/20261124122933_0002_tenant_scope_owner_role.sql` | `ba94727851c961fb2a7fccf4b945e88b096b73ba` |
| Execution-create owner role | `supabase/migrations/20261124122936_0004_execution_request_create_owner_role.sql` | `94bd81f05f6fd790d68bd310ae3d25f02219de21` |
| Execution-decision owner role | `supabase/migrations/20261124122938_0005_execution_request_decision_owner_role.sql` | `821a318815530bae98b92ab43fdddeb41673b1bb` |
| JWT subject accessor | `supabase/migrations/20261124122942_0007_tenant_scope_authenticated_user_accessor.sql` | `19744fa39426f5668d30b3e5a6d82775034f2355` |
| Tenant persistence + scoped RPCs | `supabase/migrations/20261124122944_0008_async_tenant_persistence.sql` | `aeab26621d0bb81b31051925e00234fcd6cfc4a5` |
| Tenant-scope owner privileges | `supabase/migrations/20261124122946_0009_tenant_scope_owner_privileges.sql` | `17b201abdeece50f972a8020f0fcfd48a486f416` |
| Execution-request base | `supabase/migrations/20261124122948_0010_execution_request_base.sql` | `7aa27a3e7530c006b3e39af34bf3e5da72cbdde` |
| Authenticated request envelope + decision RPC | `supabase/migrations/20261124122950_0011_authenticated_execution_envelope.sql` | `070875ac438a63ee6e9730c14640ff3451d61160` |
| Execution-create owner privileges | `supabase/migrations/20261124122952_0012_execution_request_create_owner_privileges.sql` | `86c0a05a490f8ddaaffaac7618d75a9471042f31` |
| Execution-decision owner privileges | `supabase/migrations/20261124122954_0013_execution_request_decision_owner_privileges.sql` | `13cf8529b3caf104e46e92541b54ebce68bc3b4f` |

### What the source review establishes

- The intended owner split is explicit: tenant-scope, execution-create/resolve, and execution-decision RPCs use separate `NOLOGIN NOINHERIT NOBYPASSRLS` roles; the role candidates grant membership to the trusted database administrator for ownership transfer, not to API or worker LOGIN roles.
- The create/resolve owner receives scoped SELECT/INSERT access and exact column grants. The decision owner receives SELECT plus only approval-evidence/status UPDATE columns and append-only approval-event INSERT. Both privilege candidates include owner/grant assertions.
- The JWT subject accessor is a separate private SECURITY DEFINER function owned by postgres; the tenant persistence RPCs use this accessor rather than requiring the NOLOGIN owner roles to access `auth.uid()` directly.
- The request-envelope create path is self-execution v1 and persists pending founder approval. The decision path independently checks active organization/workspace memberships and forbids requester self-approval. Migration 0028 later adds live membership re-check to request resolution.
- The canonical identity, tenant persistence, execution-request base, envelope and owner-privilege files are still explicitly DESIGN-ONLY. The source review does not establish that they are approved, deployed, or safe for a hosted project.

### Remaining validation before migration 0033

The next fixture must apply these exact files in dependency order on a disposable PostgreSQL 17/Supabase environment and verify actual function ownership, RLS behavior, grants, default privileges and authenticated JWT behavior—not merely inspect SQL text. It must create a request through the authenticated RPC, approve it as a distinct founder subject, then test the FILE-specific grant lifecycle under separate principals and adversarial concurrency. The legacy fixture is not a substitute.

This source audit corrects the earlier statement that the 0012/0013 paths were absent. It does not authorize applying any of these files, does not create migration 0033, and does not change the release gate: FILE mutation and READ remain NOT CONNECTED / FAIL CLOSED.

## 20. Canonical FILE lifecycle candidate and founder API wiring — 2026-12-18

This section supersedes earlier checkpoint statements in sections 17–19 that the canonical FILE lifecycle SQL candidate and authenticated grant routes were absent. The current branch now contains:

- `supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql`: a DESIGN-ONLY candidate against the canonical `private.execution_requests` envelope and canonical tenant identity tables. It defines the FILE grant/event tables, strict persisted-operation parser, V2 operation digest, a dedicated NOLOGIN/NOINHERIT/NOBYPASSRLS RPC owner, tenant/role-scoped RLS, create, founder decision, revoke, exact lookup, approver-membership lookup, one-shot consume, and founder pending-inbox RPCs. The candidate remains under `supabase/drafts`; it is not migration 0033 and is not deployable.
- Authenticated Next.js routes for grant create, founder inbox, approve/reject, and revoke. They obtain identity through the request Supabase client and `auth.getUser()`, validate bounded JSON/origin/content type, use private no-store responses, and do not accept caller-supplied actor IDs. These routes explicitly return `dispatch: NOT_DISPATCHED`; approval is not execution.
- A founder dashboard FILE grant inbox with tenant-change state clearing and explicit reasons for approve/reject.
- Store/API contract coverage, including `src/tests/core/execution/file-grant-routes-contract.test.ts`, now included in `npm run test:security`.
- The canonical PG17 prerequisite fixture now applies the candidate in an isolated disposable database, exercises create/retry/approve/lookup/revoke/consume, and includes a two-session one-winner consume race assertion.


- Founder inbox UI now uses a request-generation guard: changing the selected/manual tenant invalidates in-flight inbox loads, stale responses cannot repopulate a previous tenant's grants, and an in-flight decision response cannot overwrite the newly selected tenant's status. Contract coverage is in `src/tests/core/founder-os/founder-file-grant-inbox-race.test.ts` and is included in `npm run test:security`.

The new candidate and routes materially advance the lifecycle implementation, but do not close its release gates. At the time this section was first written, signed Supabase Auth/PostgREST JWT validation was still pending; section 21 records that this gap was subsequently closed on an exact branch head. The separate legacy-only FILE regression step remains legacy evidence and is not substituted for the canonical fixture.

Remaining blockers are an independently reviewed migration generator/0033 promotion path after the identity and execution prerequisites are approved; persistent tenant workspace provider; complete authenticated request-scoped grant composition with the worker; actual file storage execution and evidence persistence; a separate path-scoped FILE READ policy; and end-to-end tests proving the full request→founder approval→grant→worker→evidence lifecycle. Keep FILE READ and WRITE fail-closed, do not move this candidate into `supabase/migrations`, and do not apply it to hosted/shared/production Supabase without explicit approval.

No production deployment, hosted Supabase write, AWS provisioning, worker activation, or PR merge was performed by this checkpoint.


## 22. Revalidation of the 2026-12-18 candidate against current CI wiring — 2026-12-30

A fresh inspection distinguishes two CI paths:

- `.github/workflows/postgres-security-integration.yml` applies/replays the older `20261214_staging_file_mutation_grants_additive_candidate.sql` and runs its approval-issuance integration harness. That workflow alone does not validate the newer canonical candidate.
- `.github/workflows/staging-migration-chain.yml` **does** apply `supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql` after a clean local Supabase migration replay and worker-tenant-persistence integration. It then runs the atomic mission graph, mission founder approval, Model B recovery, and real Supabase Auth JWT tenant-isolation tests.

On 2026-12-30, exact branch head `a6b0580d42f9b0e3c5a384d2f14a11b872680802` started the canonical migration replay workflow run `52735108502`. At the last observed status, the workflow was still in progress at pinned Supabase CLI installation; the candidate-application step had not yet run. Thus the workflow is correctly wired to apply the newer candidate, but a PASS for this exact head is not yet established.

The runtime wiring is source-present: `SupabaseAuthenticatedNamedExecutorGrantLookupStore` calls `resolve_authenticated_file_mutation_approval_grant`, and `SupabaseTransactionalNamedExecutorGrantStore` calls `consume_file_mutation_approval_grant` through the executor's user-scoped RPC client. The composition requires a persistent tenant workspace provisioner and deliberately returns NOT_YET_CONNECTED when none is supplied. This source wiring is not a live hosted RPC or storage-provider acceptance result.

**Required next engineering gate:** complete the exact-head canonical replay and inspect its test results, then close the persistent tenant workspace provider and actual storage/evidence acceptance. Do not copy the draft candidate into `supabase/migrations` or apply it to hosted Supabase solely because the workflow is wired; retain the explicit promotion and operator-approval gates.

## 21. Exact-head lifecycle and local Supabase validation — 2026-12-18

Exact branch head: `d83fc48e3b0f20417988ba4f4b819503a7bb271e`.

All four required repository workflows completed successfully on this same head:

| Workflow | Run | Result |
|---|---:|---|
| HAPPY CI — lint, typecheck, security/contract tests, production build | `50276701839` | PASS |
| PostgreSQL security integration — canonical prerequisite fixture plus legacy-only regression | `50276701284` | PASS |
| Local Supabase migration/security-extension replay | `50276701327` | PASS |
| AWS worker container validation (build only; no publish) | `50276701431` | PASS |

The local Supabase run applied the 20261218 FILE grant candidate only to the disposable local database, then passed the complete migration replay, dedicated PostgreSQL worker LOGIN and tenant-persistence checks, real signed Supabase Auth/PostgREST requester/founder JWT lifecycle tests, and the draft-only Model B recovery/worker-allowlist checks. The JWT test output explicitly confirms create/retry/approve/lookup/consume/revoke and live approver-membership revocation. The PG17 canonical fixture also passed create/retry/approve/lookup/revoke/consume and two-session one-winner consume coverage.

The worker allowlist regression found during local replay was corrected: private FILE operation helpers now have explicit EXECUTE only for the FILE lifecycle owner; default PUBLIC execution is revoked, and optional worker-role ACL revocations are guarded for environments where those roles are not yet provisioned. The local Model B worker allowlist check passed after this correction.

This validates the draft lifecycle SQL and current application contracts in disposable test environments; it does **not** authorize promotion into the ordered migration chain or deployment to hosted Supabase. The candidate remains under `supabase/drafts/`; there is still no deployable migration 0033. API grant routes and the founder inbox return `dispatch: NOT_DISPATCHED` and record authorization only.

Outstanding release gates: persistent tenant workspace provider; complete request-scoped grant-to-worker composition; actual storage adapter execution and durable evidence; path-scoped FILE READ authorization; and a full request→founder approval→grant→worker→storage→verification/evidence test. FILE READ and WRITE remain fail-closed until those gates are completed and separately approved.

No hosted Supabase migration/write, AWS provisioning, worker activation, production deployment, or PR merge was performed.



## 14. AI-only staging worker claim boundary — 2026-12-18

The ECS entrypoint composes `createAiOnlyExecutionEngine()`, which registers only the AI adapter. A source audit found that the worker capability-allowlist SQL candidate still admitted the broader set of execution capabilities. Although the engine rejected non-AI requests after dispatch, the database claim boundary should reject them before they reach the worker.

The draft candidate `supabase/drafts/20261208_worker_execution_capability_allowlist_candidate.sql` now requires `p_execution_capability = 'AI'` in its shared capability predicate. Both mission-task claims and dispatch-outbox claims call that predicate, so the database-side candidate gate is now aligned with the AI-only engine. The SQL contract test asserts the fixed AI-only predicate and rejects broad capability arrays.

This is still a **draft-only candidate**. It has not been promoted into the canonical migration chain or applied to hosted Supabase. The staging worker must remain limited to AI until each additional capability has its own approved provider, authorization policy, tenant isolation, execution adapter, evidence/reconciliation path, and exact-head integration tests. Worker CONTROL/VERIFY/PERSIST broker capabilities are separate from execution capability and are not expanded by this change.

## 15. Trusted workspace preparation failure coverage

The request-scoped FILE composition now has source-level regression coverage for both
provider failure modes before the one-shot grant consume RPC:

- A provisioner returning `NOT_YET_CONNECTED` leaves the approved grant unconsumed.
- A provisioner throwing an exception is converted by the authorization boundary
  into a fail-closed `WAITING_APPROVAL` result; the consume RPC is not called.
- The authorizer unit contract asserts approver membership and required-role
  verification happen before trusted workspace preparation.
- A false preparation result or thrown preparation error never reaches atomic
  grant consumption.

These are test-source assertions committed on the current draft branch. They are
not represented as executed CI results until workflows run against the exact head.
The pre-consumption provider may still create an isolated workspace before a
concurrent grant revocation or consume conflict; resource lease/TTL cleanup is a
separate outstanding lifecycle requirement. This section does not authorize a
hosted migration, provider provisioning, worker activation, or FILE dispatch.


## 16. Prepared workspace lease release on grant-consume race

The provisioner contract now includes an idempotent `release(context)` operation.
Its scope is deliberately limited to releasing a temporary mount/lease created
by `provision`; implementations must not delete the tenant's durable volume or
user data. If `provision` returns a cross-tenant or otherwise invalid binding,
the resolver now invokes this release hook before failing closed. Providers must
also roll back partial allocations on a thrown `provision` call or guarantee a
bounded lease TTL as crash/failure fallback.

After the exact grant and approver authority are verified, the request-scoped
composition prepares the workspace and then attempts the atomic one-shot grant
consume. If that consume returns false because a concurrent revocation or
competing consumer won, the authorizer invokes the release hook and clears its
prepared executor reference. The mutation does not proceed. A release failure
also remains fail-closed; provider-side lease expiry/TTL is still required as a
fallback for process crashes and unreachable providers.

The composition regression tests cover both a losing-consumer result and an
ambiguous consume transport exception. In either case no file operation starts;
the temporary lease is released and the execution result remains
`WAITING_APPROVAL`. Invalid/cross-tenant provision results are also released
before they can be accepted. The FILE adapter now serializes authorization and
execution per adapter instance, preventing concurrent duplicate delivery from
overwriting or releasing another invocation's prepared executor lease. A
regression test asserts authorization is never concurrent on the same
request-scoped adapter. This is source-level coverage only until exact-head CI
completes. It does not implement the persistent-volume provider, delete user
data, promote the draft SQL, or enable FILE READ/WRITE.


### 16.1. Failure-atomic provisioning and cleanup failure behavior

The provisioner interface now explicitly requires failure-atomic provisioning:
if provisioning throws or cannot return a valid lease, the provider must roll
back partial temporary mounts itself or enforce a bounded lease TTL. Rollback
must never remove the durable tenant volume or user data. The release operation
must be idempotent and scoped to the exact verified tenant context.

The authorizer regression suite also covers a losing atomic-consume result
where the lease-release provider throws. Cleanup is attempted exactly once and
authorization remains denied. This prevents cleanup-provider failure from
turning a consume race into an allowed mutation.

These are source-level contracts and tests. They do not establish that a real
persistent-volume provider exists or that its lease/TTL behavior has been
verified in a deployed environment.
