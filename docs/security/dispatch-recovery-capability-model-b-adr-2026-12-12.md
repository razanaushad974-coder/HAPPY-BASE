# ADR: independent dispatch recovery capability (Model B)

- Date: 2026-12-12
- Status: **Selected architecture; implementation gated by PostgreSQL 17 proof**
- Supersedes: the unresolved Model A / Model B choice in `dispatch-process-restart-recovery-decision-2026-12-12.md`
- Scope: already-`DISPATCHED` outbox recovery only

## Decision

Select **Model B**: issue a database-controlled, short-lived, dispatch-only recovery capability to a replacement trusted worker when (and only when) the dispatch attempt is provably pre-provider-start and expired.

This is an architecture selection, not permission to apply a migration, change hosted staging, activate ECS, or deploy production. PR #34 remains a draft design record. The implementation must be a separate reviewed change with executable PostgreSQL 17 evidence.

## Why Model B

Model A is the safe fallback but permanently strands work after a worker crash even when no provider call could have occurred. HAPPY's durable execution contract requires safe recovery from a process replacement. Model B can provide that without rewriting the immutable task lease or outbox, provided the recovery capability is a separate authority and the provider-start barrier remains irreversible.

If any proof below cannot be met, revert the affected row to reconciliation-only; do not weaken a fence to make recovery pass.

## Authority separation

Three authorities remain distinct:

1. **Task lease authority** — original task claim. Its lease ID, owner ID, fencing token, and outbox binding remain immutable for this dispatched unit. Recovery does not renew, transfer, or impersonate it.
2. **Dispatch attempt authority** — attempt ID, monotonic epoch, claim token, and current attempt owner. A recovery can rotate only this authority while the attempt is pre-start.
3. **Recovery capability** — a random, database-issued, short-lived bearer token bound to one tenant, one mission/task, one immutable outbox/request, one attempt epoch/token, and one trusted worker principal. It cannot mutate task graph state or create another outbox.

A caller-provided owner string is never workload identity. The principal must come from the existing trusted worker authentication/registry path. The capability is additional authorization, not a replacement for CONTROL authorization.

## Capability data model (design contract)

Proposed private table: `private.happy_dispatch_recovery_capabilities`.

Required fields and constraints:

- `capability_id uuid primary key`
- tenant tuple: `organization_id, workspace_id, user_id`
- `mission_id, task_id, outbox_id, execution_request_id`
- original `lease_id, lease_fencing_token` copied for immutable binding/audit only
- `attempt_id, attempt_epoch, attempt_claim_token`
- `worker_principal_id` from verified workload identity
- `token_hash bytea unique` (never persist or log raw bearer token)
- `issued_at, expires_at`
- `consumed_at, revoked_at` and bounded revocation reason
- `created_at`

Constraints:

- Foreign keys bind tenant + outbox and tenant + execution request.
- Unique active capability per outbox/attempt epoch.
- Expiry bounded by a server-side maximum; no caller-selected unlimited TTL.
- Raw token generated with a cryptographically secure database random source and returned once.
- Hash comparison is constant-time where supported; otherwise use a vetted database-safe digest comparison and never expose hashes.
- No RLS bypass for callers; only fixed SECURITY DEFINER RPCs can access the table.
- Worker LOGIN receives EXECUTE on the exact reviewed RPC allowlist and zero direct table privileges.

The table is not a generic lease table and must not contain arbitrary SQL, URLs, user-selected role names, or arbitrary task payloads.

## RPC contract (fixed functions only)

1. `happy_worker_recover_dispatch_attempt(...)`
   - Verifies trusted principal and tenant CONTROL grant.
   - Locks mission → task → task lease → outbox → approved execution request → attempt.
   - Requires immutable outbox status `DISPATCHED` and exact original lease ID/fencing token binding.
   - Requires the existing attempt to be expired, have no provider-start marker, and have no terminal outcome.
   - Requires task/outbox/request approval and digest/idempotency bindings to remain valid.
   - Increments only attempt epoch; rotates attempt ID and claim token; sets the replacement attempt owner from verified principal.
   - Issues a one-time recovery token bound to that new attempt.
   - Does not update the task lease, outbox immutable columns, approval, retry count, task graph, or invocation ledger.
   - If there is no attempt row, default result is `RECONCILIATION_ONLY`; no inference that a provider was not called.

2. `happy_worker_mark_recovered_provider_start_intent(...)`
   - Verifies current CONTROL principal, raw token hash, expiry, revocation/consumption, and exact attempt fence.
   - Rechecks the approved request and immutable outbox binding.
   - Atomically writes the irreversible provider-start marker and consumes the recovery capability for starting.
   - A committed marker is never cleared. A lost/unknown response means no provider call by the caller and reconciliation-only.

3. `happy_worker_heartbeat_recovered_dispatch_attempt(...)`
   - Validates capability + current attempt fence + trusted principal.
   - Extends only attempt expiry within a bounded maximum.
   - Does not extend or transfer the original task lease.

4. `happy_worker_record_recovered_dispatch_outcome(...)`
   - Must be a new transaction path, not a wrapper that fabricates original task-lease owner fields into `happy_worker_record_dispatch_outcome`.
   - Locks mission → task → task lease → outbox → approved execution request → attempt → capability (final order to be checked against every existing RPC before implementation).
   - Validates current attempt epoch/token, recovery capability, principal, immutable original lease binding, and provider-start state.
   - Writes the terminal dispatch outcome once and records attempt outcome atomically.
   - Updates task execution state only through a separately reviewed, recovery-aware task transition that preserves the original lease audit fields and cannot overwrite a newer task version.
   - Old-epoch outcomes and late provider responses must be rejected with no row changes.
   - Duplicate terminal outcomes return a stable idempotent result only when the stored outcome digest matches; conflicting duplicates fail closed.

The precise SQL argument lists and return types must be fixed and tested before adding functions to the allowlist.

## Critical task-state rule

The existing dispatch outcome RPC in migration 0017 validates the original task lease owner and fencing token. It cannot be reused by passing a replacement worker's identity or fabricated owner values.

Before implementation, map every task mutation performed by the existing outcome RPC and specify an equivalent recovery-aware transition. If the transition cannot be made without violating task versioning, task lease auditability, or lock order, the recovery capability may authorize only an outcome evidence record and the task must remain reconciliation-only pending operator action. Do not silently bypass the existing task transition guard.

## Provider side-effect rules

- Recovery is allowed only before provider-start intent is committed.
- Once provider-start intent exists, including a committed transaction whose response was lost, no recovery RPC may authorize another provider call.
- Provider idempotency key remains the immutable outbox idempotency key.
- A provider timeout or worker crash after start intent is ambiguous, not proof of failure.
- Late provider success/error is evidence for reconciliation; it cannot reopen or overwrite a terminal/ambiguous outcome from a newer epoch.
- If the provider offers an authoritative idempotency lookup, use it only through an explicit reconciliation workflow; do not infer success from a local timeout.

## Recovery discovery

Add a separate bounded recovery poll RPC. Do not broaden `happy_worker_claim_next_dispatch_outbox` (which selects PENDING work) to return arbitrary DISPATCHED rows.

The poll must:
- return only candidate outbox IDs and minimal metadata, not task payloads or approval data;
- apply tenant grants and trusted principal checks;
- use deterministic ordering, bounded page size, and `FOR UPDATE SKIP LOCKED` only in the claim transaction;
- never expose rows without a valid approved request/outbox binding;
- route absent attempt rows, started attempts, malformed rows, and digest mismatches to reconciliation-only;
- enforce backoff and avoid hot-looping on expired rows.

The recovery claim RPC must repeat all authorization and state checks; a poll result is never authority.

## Required two-session PostgreSQL 17 proof

Use two independent sessions authenticated as two distinct registered worker principals. Record session_user, principal ID, tenant grant, transaction outcome, and final row state.

- Two workers recover the same expired pre-start attempt: exactly one new epoch/capability is issued.
- Recovery races with provider-start intent: exactly one wins; either start commits and recovery is denied, or recovery rotates epoch and old start is stale.
- Old epoch starts after recovery: rejected.
- Old epoch heartbeat after recovery: rejected.
- Old epoch late outcome after recovery: rejected; no task/outbox mutation.
- Expired capability replay: rejected.
- Revoked principal/capability replay: rejected.
- Capability used by a different principal: rejected.
- Capability presented for another tenant/outbox/request: rejected.
- Capability with altered attempt ID/epoch/token: rejected.
- Provider-start transaction commits but response is dropped: retry cannot invoke provider; row is reconciliation-only.
- Crash after provider start: no automatic takeover/provider replay.
- Missing attempt row on DISPATCHED outbox: reconciliation-only.
- Duplicate identical outcome: idempotent; conflicting outcome: rejected.
- Outcome transaction failure: no partial task/outbox/attempt/capability mutation.
- Task version changed by another authorized path: recovery outcome cannot overwrite newer task state.
- Outbox immutable columns are byte-identical before/after recovery.
- Worker login has only exact EXECUTE grants and zero direct table CRUD.
- `session_user` proves dedicated LOGIN; SECURITY DEFINER `current_user` is not treated as worker identity.

## Required non-concurrency tests

- token generation, hashing, one-time disclosure, expiry, revocation;
- tenant scope and CONTROL authorization;
- principal registry revocation;
- SQL lock-order/static contract;
- fixed RPC parameter arity and adapter mapping;
- runtime refuses provider invocation on unknown start response;
- shutdown and heartbeat cancellation;
- reconciliation-only dashboard read model;
- audit/evidence redaction (never token/hash).

## Delivery sequence and gates

1. Review this ADR against all scheduler/outbox/task transition functions, including migration 0017 and current draft SQL.
2. Build a disposable PostgreSQL 17 test environment from the complete canonical migration chain; do not experiment on hosted staging.
3. Implement the capability schema and fixed RPCs in a draft SQL candidate.
4. Run two-session acceptance matrix and negative ACL/tenant tests.
5. Implement fixed broker contracts and CONTROL authorization facade.
6. Implement separate recovery poll/claim loop and recovery-aware outcome transaction.
7. Run all repository security tests, lint, TypeScript, production build, exact-head AWS image validation.
8. Replay canonical migrations from an empty PostgreSQL 17 database and repeat acceptance.
9. Request separate explicit approval for isolated staging migration/role setup.
10. Request separate explicit approval for ECS task/service activation. No production deployment is implied.

## Acceptance state at ADR creation

- PR #33 provider-start barrier integration: exact-head CI and AWS container validation passed.
- PR #34 recovery boundary ADR: lint, TypeScript, security/contract tests, production build passed on its exact head.
- Model B runtime: not implemented.
- Recovery capability SQL: not implemented.
- PostgreSQL 17 two-session proof: not run.
- Hosted staging writes / ECS activation / production changes: none.

**Fail-closed rule:** any unresolved authority, lock-order, task-transition, or provider-side-effect ambiguity yields reconciliation-only, never an automatic replay.
