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

Important naming mismatch: TypeScript calls this value `inputDigest`, but it is the V2 FILE operation digest, not the durable request's general `input_digest` (which hashes the full JSON input). The canonical grant table should use an unambiguous column name such as `operation_digest`; the adapter can map it to the existing TypeScript interface until a separately reviewed interface rename is made.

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



## 8. Migration-chain and manifest reconciliation — blocking gate (2026-12-16)

A branch-graph and file-level audit was performed before authoring SQL. PR #13 merged its initial CLI-generated migration chain on 2026-12-12 as merge commit `187be91680c50523c1743e5dfc7584654490fdb3`. That merge commit and PR #54/#55 heads are graph-diverged (the PR #13 merge is not an ancestor of the later feature branch); **however, direct file fetches confirm that the PR #54/#55 feature lineage does contain the canonical migration files**. The previous inference that the migrations were absent from PR #54/#55 based only on commit-graph divergence was incorrect and is superseded by this section.

Verified on both `feat/file-execution-request-scoped-composition` and `docs/canonical-file-grant-lifecycle-reconciliation`:
- `0001_canonical_tenant_identity` exists and matches blob `4b1048812e53f04c9792c644c79174ac64edb8c2`.
- `0010_execution_request_base` exists and matches blob `7aa27a3e7530c0063b0e39af34bf3e5da72cbdde`.
- `0011_authenticated_execution_envelope` exists and matches blob `070875ac438a63ee6b9730c14640ff3451d61160`.
- `0020_execution_invocation_ledger` exists and matches blob `13ff9ffbaaf6fd1a6d6d40abb7acbfe5d7ee8896`.
- `0028_execution_request_membership_recheck`, `0029_restrict_generic_system_record_creation`, `0030_protect_system_records_from_generic_mutation`, and `0031_worker_login_role` also exist on both feature/doc branches; the 0031 blob is `a11f1bfa96007c2bd2904f322d4a3d6061fda2dd`.

**The actual blocker is migration-manifest drift, not missing migration files.** The current `docs/security/supabase-staging-migration-chain.md` still labels itself a 27-migration chain and its ordered source mapping ends at 0027, while the feature lineage contains migrations 0028–0031. This document/checksum/generator/replay evidence must be reconciled against the exact branch head before adding another migration. The SQL headers also remain DESIGN-ONLY; a source file's presence and local replay evidence do not prove that the hosted schema has the object or authorize applying it.

**Required sequence:**
1. Reconcile the migration manifest, checksum file and generator against the exact 31-file branch state; explicitly account for migrations 0028–0031 and verify there are no gaps, duplicates or timestamp/order collisions.
2. Run the generator's clean empty-database PostgreSQL 17 replay and real local Supabase Auth JWT tenant-isolation suite on the exact PR #54/#55 lineage head; inspect all steps and artifacts.
3. Confirm the intended hosted staging migration ledger and object state read-only before any hosted operation. Do not infer it from the local replay or stale docs. No hosted write is authorized here.
4. Author the FILE grant lifecycle as the next ordered migration only after the manifest and full replay are green. It must reference existing `private.execution_requests`, canonical tenant memberships and current owner/RLS conventions; do not recreate identity/request tables.
5. Add migration-backed PG17/JWT tests for create/approve/reject/revoke/consume, persisted-envelope parser parity, V2 operation digest binding, path validation, membership/role revocation races, append-only audit and one-winner consumption.
6. Wire the request-scoped FILE composition only after the authenticated RPC contract is proven against the migration-created schema. FILE READ remains independently default-deny.

No blind merge or branch reset is required based on the graph comparison alone. The next engineering task is exact-head manifest/replay reconciliation, followed by the FILE lifecycle migration and runtime wiring.
