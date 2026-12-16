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


## 8. Migration-chain integration topology — blocking reconciliation (2026-12-16)

A repository-level branch comparison was performed before authoring SQL. The canonical migration chain was generated under PR #13 and merged on 2026-12-12 as merge commit `187be91680c50523c1743e5dfc7584654490fdb3`. Its merged base was `security/staging-migration-readiness`, not the PR #54 / PR #55 feature lineage.

The migration chain contains ordered migrations `0001` through `0031` on its later branch head, including:
- `0001_canonical_tenant_identity` — canonical organization/workspace/membership tables;
- `0010_execution_request_base` and `0011_authenticated_execution_envelope` — the durable request table and immutable request envelope;
- `0012_execution_request_create_owner_privileges` and `0013_execution_request_decision_owner_privileges` — restricted request create/decision RPC owners;
- `0019_authenticated_tenant_context_rpc` — authenticated read-only tenant context;
- later migrations for worker registry, dispatch, invocation ledger and related runtime contracts.

The exact branch comparison shows that the PR #13 migration-chain merge and PR #55 head are **diverged**, not ancestor/descendant: migration-chain merge → PR #55 head reports 1,122 commits ahead and 309 behind. The PR #54 head has the same 309/1,122 divergence. PR #57 also remains on the 309-commit side of this split. Therefore the migration files are not present in the PR #54/#55 working lineage merely because PR #13 exists elsewhere in the repository.

The 31 migration files are still marked DESIGN-ONLY in their SQL headers. Their evidence is isolated local Supabase/PostgreSQL replay and JWT tests; this is not hosted schema proof and does not authorize applying them. The chain must be integrated through a reviewed branch/PR strategy, not by blindly merging the highly divergent histories or copying isolated SQL files.

**Required integration sequence:**
1. Choose one explicit integration base that contains both the current HAPPY runtime and the canonical migration chain; inspect the full compare and resolve conflicts by subsystem, not by a blind merge.
2. Re-run the migration generator, checksum/manifest validation, local empty-database replay and real local Supabase JWT tenant-isolation suite on that exact integration head.
3. Only then author the FILE grant migration as the next ordered migration, referencing the canonical `private.execution_requests` and canonical membership tables. Do not recreate organizations, workspaces, memberships or execution_requests.
4. Add migration-backed PG17/JWT tests for FILE grant create/approve/reject/revoke/consume, exact persisted-envelope parsing, V2 operation digest binding, path validation, role/membership revocation races, append-only audit and one-winner consumption.
5. Wire the existing request-scoped FILE composition only after its branch is integrated with the canonical migration lineage and the authenticated RPC contract is proven end-to-end.

Until this topology is reconciled, do not add a new FILE migration to the PR #54/#55 branch: it would be un-replayable against that branch's migration history and could falsely imply the canonical schema is integrated. Keep FILE READ and mutations fail-closed.
