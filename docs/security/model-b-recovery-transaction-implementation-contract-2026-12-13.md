# HAPPY Model B recovery transaction implementation contract

Status: implementation contract / review candidate. This document does not activate recovery, apply SQL, or authorize a provider invocation.

## 1. Security boundary

A replacement trusted worker is not the owner of the original mission-task lease. Recovery must never rewrite the original lease owner, lease ID, fencing token, or immutable dispatch-outbox binding to make the replacement appear to be the original worker.

The database-issued recovery capability is a separate authority. It is short-lived, single-use, scoped to one tenant, mission, task, execution request, outbox row, dispatch attempt/epoch, and registered trusted worker principal. Persist only a cryptographic hash of the random bearer token. Return the raw token only from the claim RPC to the authenticated worker process; never log it, place it in an outbox payload, or persist it in application state.

All five recovery RPCs are private SECURITY DEFINER functions with a fixed search_path of pg_catalog. Revoke execution from PUBLIC, anon, authenticated, and service_role; grant only to the dedicated worker privilege group after the worker-principal check. The RPC must derive the actor from the registered worker principal and tenant grant, not from caller-supplied user identity.

## 2. Discovery and eligibility

The recovery discovery RPC is bounded (hard server-side maximum, small caller-selectable limit) and read-only. It may return only outbox rows in DISPATCHED state whose immutable tenant, mission, task, request and payload bindings still agree with persisted records. It must not return arbitrary PENDING rows and must not broaden the ordinary next-dispatch selector.

A candidate is eligible for automatic pre-start takeover only when the database can prove:
- the outbox is DISPATCHED and its original immutable lease binding still matches the lease record;
- the dispatch attempt exists and is in a recoverable pre-provider-start state;
- no provider-start intent was committed, acknowledged, or could have committed with a lost response;
- the attempt's previous owner/claim has expired under database time;
- the persisted task, mission membership, approved execution request, tenant scope, and current version/state predicates remain valid.

If any predicate is missing, contradictory, or ambiguous, return reconciliation-only / ineligible. A missing attempt row is not evidence that provider invocation never started.

## 3. Capability lifecycle

The recovery claim RPC must execute atomically:
1. authenticate the worker principal and CONTROL tenant scope;
2. lock the mission, task, lease, outbox, approved execution request, and dispatch-attempt rows in the established lock order;
3. revalidate all immutable bindings and pre-start eligibility;
4. serialize competing claimants using row locks and a conditional epoch/fence update;
5. create a cryptographically random, high-entropy capability token; store only its digest and full binding tuple;
6. advance the attempt epoch/fencing token and assign the recovery claim to the registered replacement principal without mutating the original task lease or outbox lease fields;
7. return the raw token once with the new attempt fence and expiry.

The capability is bound to the exact worker principal, tenant tuple, mission/task/request/outbox IDs, attempt ID, epoch, and claim token. It expires using database time, is revoked on a newer epoch or explicit invalidation, and can be consumed only by the successful outcome transaction. A failed transaction must not partially consume the capability.

## 4. RPC responsibilities

### `happy_worker_list_recoverable_dispatches`
Bounded, read-only discovery. It returns only immutable identifiers and state needed for claim; it does not issue a capability and does not authorize provider invocation.

### `happy_worker_recover_dispatch_attempt`
Performs the serialized eligibility check and pre-start epoch takeover described above. Returns BUSY, INELIGIBLE, RECONCILIATION_ONLY, or CLAIMED with a one-time raw token and exact fence. It must fail closed on missing attempt state.

### `happy_worker_mark_recovered_provider_start_intent`
Requires the exact unexpired capability hash, registered principal, tenant binding, attempt ID/epoch/token, and current claim. It is the irreversible barrier. Only a fresh database-confirmed COMMITTED result authorizes the caller to invoke the provider. If the response is lost or status is ALREADY_COMMITTED, the caller must not invoke the provider; route to reconciliation.

### `happy_worker_heartbeat_recovered_dispatch_attempt`
Extends only the exact active recovered attempt and capability lease, bounded by the maximum configured duration and database time. It cannot extend a revoked, consumed, expired, or superseded capability. It does not mutate the original task lease.

### `happy_worker_record_recovered_dispatch_outcome`
This is a dedicated transaction, not a wrapper around `happy_worker_record_dispatch_outcome`. It validates the recovery capability and attempt fence, then atomically consumes the capability, records the attempt result, transitions the outbox, updates the task and execution request, recomputes the mission aggregate, and commits all state together. It must never call the legacy lease-owner outcome RPC or impersonate the original lease owner.

## 5. Outcome transaction and lock order

The canonical worker outcome function in migration `20261124123001_0017_worker_scheduler_rpcs.sql` establishes this mutating lock order:

1. mission tenant record (`FOR UPDATE`);
2. task tenant record (`FOR UPDATE`);
3. mission task lease (`FOR UPDATE`);
4. dispatch outbox (`FOR UPDATE`);
5. private execution request (`FOR UPDATE`).

The recovery outcome transaction must preserve this order and add the dispatch-attempt and capability locks only in a globally consistent order documented in the SQL implementation. It must not first lock the capability/attempt and then wait for mission/task rows if another path takes those locks in the reverse order. Before implementation, inventory every function that locks dispatch attempts and capabilities; publish one lock-order table and test it with two concurrent sessions.

Before writes, revalidate:
- task belongs to the mission and is still RUNNING;
- mission taskIds contains the task;
- request is still founder-approved, bound to the same tenant/actor/mission/task, and READY or RUNNING;
- outbox is still DISPATCHED and all immutable IDs/payload bindings match;
- capability hash, principal, tenant tuple, attempt ID, epoch, claim token and expiry all match;
- attempt is still owned by this recovery claim and has not been superseded;
- mission/task optimistic versions still match the versions read under lock.

The transaction must preserve canonical outcome semantics:
- ACKNOWLEDGED -> task VERIFYING; request moves READY -> RUNNING; acknowledgement does not complete the task.
- FAILED -> task FAILED; request ends FAILED.
- AMBIGUOUS or RECONCILIATION_REQUIRED -> task BLOCKED; request ends BLOCKED.
- Recompute completedTaskIds, failedTaskIds, blockedTaskIds, progressPercent, and mission aggregate status from tenant-scoped task records.
- Increment task and mission versions with exact version predicates.
- Any stale fence, request transition race, or version conflict raises and rolls back every write, including capability consumption and attempt outcome.

## 6. Provider-start irreversibility

The start-intent boundary is irreversible. A recovered worker may invoke a provider only after it receives a fresh COMMITTED response for its exact capability and fence. If the start-intent request times out, the response is lost, the result is ALREADY_COMMITTED, or any state is ambiguous, do not invoke the provider. Mark/reconcile the attempt using the established reconciliation path. Never replay provider invocation automatically after this boundary.

## 7. Required PostgreSQL 17 proof

Run against a clean disposable PostgreSQL 17 database after replaying the complete canonical migration chain plus the candidate recovery migration. No hosted staging or production database is a test substitute.

Required tests:
1. two simultaneous recovery claims: exactly one CLAIMED; other BUSY/INELIGIBLE;
2. expired pre-start claim can be taken over with a strictly newer epoch;
3. old epoch cannot mark start, heartbeat, or record outcome;
4. current capability cannot be used by another worker principal;
5. tenant, mission, task, request, outbox, attempt, epoch, or claim-token mismatch is rejected;
6. expired, revoked, consumed, and superseded capability is rejected;
7. provider-start intent racing recovery claim has one serializable winner;
8. lost/unknown start-intent acknowledgement never authorizes a provider call;
9. crash after start intent becomes reconciliation-only and cannot be automatically replayed;
10. missing attempt row is reconciliation-only;
11. duplicate identical outcome is idempotently rejected/recognized according to the explicit contract; conflicting outcome is rejected;
12. task/mission version race rolls back outbox, attempt, request, and capability changes atomically;
13. request approval/state change race fails closed;
14. lock-order stress test with two sessions shows no inconsistent lock inversion/deadlock;
15. runtime DB session proves `session_user` is the dedicated worker LOGIN, not service_role;
16. exact EXECUTE allowlist for worker role; anon/authenticated/service_role denied; zero direct table CRUD privileges;
17. no capability plaintext in table rows, logs, evidence, or outbox payloads;
18. full canonical migration replay from empty PostgreSQL 17 database succeeds.

## 8. Delivery gates

- This document is not SQL, migration, or runtime activation.
- Add SQL only after schema, lock order, and every called transition are verified against canonical migrations.
- Run the full PostgreSQL 17 test matrix and exact-head CI.
- Keep the PR draft and unmerged until reviewed and explicitly approved.
- Do not apply migrations to hosted staging or production, activate the ECS worker, or deploy production without separate explicit authorization.
