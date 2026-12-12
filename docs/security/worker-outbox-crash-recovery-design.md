# Durable worker outbox crash-recovery protocol

**Status:** design proposal only; not a migration and not authorization to activate a worker.

**Parent implementation:** PR #9, head `2d353fa76c82e9f1bc4bf906dd3dd00eb0ad9a51`.

## Why this is required

The current AWS ECS worker now creates one random immutable `ownerId` per worker process and reuses it for both `runOneReadyTask` and `runOnePendingDispatch`. This fixes the earlier same-process mismatch where separate random IDs prevented a worker from claiming the outbox it had just created. The current `happy_worker_claim_next_dispatch_outbox` RPC still selects only a lease whose `owner_id = p_owner_id` and whose `expires_at > clock_timestamp()`.

If a worker commits a PENDING outbox row and exits before claiming it for dispatch, a restarted process has a different owner ID and cannot claim the row. After lease expiry, the RPC still excludes it. The task-claim RPC rejects a RUNNING task when an outbox exists, requiring reconciliation. The result is durable intent with no safe path to a new dispatcher.

Stable process identity solves only same-process ownership reuse; it does not solve process restart or expired-lease takeover. Simply dropping the owner predicate or expiry check is unsafe: an old process could still dispatch or record an outcome after a replacement takes over.

## Required design: separate task lease from dispatch-attempt lease

Do not mutate the immutable outbox request binding. Introduce a separately fenced dispatch-attempt claim (table or equivalent transactionally serialized record) keyed by tenant + outbox ID.

The request/outbox identity remains immutable:
- tenant tuple (organization, workspace, user)
- mission/task and execution request IDs
- outbox ID, idempotency key, payload digest and payload
- original task lease ID/fencing generation and attempt number

The dispatch-attempt claim is mutable and independent:
- claim owner / worker principal
- monotonically increasing dispatch fencing epoch
- claim expiry and heartbeat timestamp
- claim state (CLAIMED, DISPATCHING, RECONCILIATION_REQUIRED, FINISHED)
- last provider observation reference

## Atomic claim/takeover protocol

1. Resolve fresh cryptographically verified workload identity and re-check the live worker principal + tenant grant. Do not trust a caller-supplied worker ID, owner ID, or tenant tuple as authentication.
2. In one database transaction, lock the tenant-bound outbox row and dispatch-attempt row in a single documented global lock order.
3. Permit first claim only for PENDING outbox with a live, approved execution request, exact tenant/task/request/digest binding, and no prior provider dispatch attempt.
4. Permit takeover only after the previous dispatch-attempt lease expires. Increment the dispatch fencing epoch atomically. Do not reuse or decrease an epoch.
5. The first transition to DISPATCHING must persist the epoch, provider ID, stable idempotency key, and attempt-start record before the network call.
6. Every heartbeat, provider-result write, reconciliation write, and terminal transition must compare the current dispatch epoch and owner. A stale epoch must affect zero rows / return a typed stale-claim result.
7. Before a replacement worker calls the provider, it must resolve the previous attempt:
   - If provider supports durable idempotency with the same key, repeat only under an explicit provider contract and record the same key.
   - Otherwise query provider status. If the outcome is unknown, keep RECONCILIATION_REQUIRED and never blind-replay.
8. Persist provider observation and outbox state transition exactly once. Acknowledgement advances the task to VERIFYING, not COMPLETED; verification is a separate persisted stage.
9. If the process crashes after provider acceptance but before outcome persistence, the replacement must reconcile by provider request ID/idempotency key before any further side effect.

## Non-negotiable invariants

- The outbox payload, digest, tenant, task, approval, and idempotency binding are immutable.
- Task lease fencing and dispatch-attempt fencing are distinct domains; do not silently overload one token for both.
- An old worker cannot call a provider after its dispatch claim has been superseded. Because a process can pause after a final database check, exactly-once external side effects cannot be promised unless the provider enforces idempotency or exposes a reliable status/reconciliation API.
- A missing outbox row is not proof that a provider call did not happen.
- A PENDING outbox row with an expired task lease is recoverable only through the explicit takeover protocol, never by ignoring expiry.
- All operations remain tenant-scoped, least-privilege, audited, and fail closed on identity/registry/database uncertainty.
- No generic SQL, service-role credentials, direct table grants, or human JWT fallback in the worker.

## Required adversarial integration matrix

| Scenario | Expected result |
|---|---|
| Crash after outbox commit, before dispatch claim | New worker can take over only after claim expiry; immutable outbox binding preserved |
| Restart with different owner ID | Recovery succeeds through dispatch epoch, not equality with old task owner |
| Two workers race for expired claim | Exactly one obtains the next dispatch epoch |
| Old worker resumes after takeover | Old epoch rejected for heartbeat, provider-start authorization, outcome and evidence writes |
| Crash after provider accepts, before DB outcome | Provider lookup/idempotency reconciliation; no blind duplicate |
| Provider has no idempotency and status is unknown | RECONCILIATION_REQUIRED; no replay |
| Approval revoked before first dispatch | Claim denied before provider call |
| Tenant grant revoked during recovery | Recovery and provider-start denied |
| Payload/digest/request binding changed | Integrity violation; no dispatch |
| Outcome replay or stale epoch | One terminal transition only; stale attempt rejected |
| Acknowledged provider result | Task becomes VERIFYING; verification remains separate |
| Lease expiry without outbox | Task reclaim only under task-claim fencing rules |

## Verification gates before staging

1. Reconcile this design with the canonical tenant schema and existing migrations.
2. Implement versioned SQL candidates with explicit owners, search_path, RLS, ACLs and append-only audit.
3. Run PostgreSQL 17 adversarial tests with two concurrent sessions and forced process-crash boundaries.
4. Prove real Supabase JWT/PostgREST is not being used as worker authentication; prove dedicated PostgreSQL `session_user` and `current_user` at runtime.
5. Prove the same verified AWS task-role identity is checked immediately before each broker/provider operation.
6. Verify destination-restricted egress and secrets without NAT and within the ₹1,000/month ceiling.
7. Obtain separate explicit staging authorization before hosted writes or task activation.

Until every gate passes, keep worker roles NOLOGIN, worker registries/grants empty, ECS service absent, and execution fail-closed.


## Implementation audit — 2026-12-12

The following is a source-level audit of the current worker candidate, not a claim that the recovery protocol is implemented:

- `supabase/drafts/20261122_worker_scheduler_rpc_candidate.sql`: `happy_worker_claim_next_dispatch_outbox` selects a live task lease with `l.owner_id = p_owner_id`, requires `l.expires_at > clock_timestamp()`, and transitions the outbox from `PENDING` to `DISPATCHED`. There is no independent dispatch-attempt claim row or dispatch fencing epoch.
- The same SQL candidate's `happy_worker_record_dispatch_outcome` checks the task lease ID, owner ID, and task fencing token before persisting an outcome. It does not compare a dispatch-attempt owner/epoch because that state does not yet exist.
- `src/core/mission/aws-ecs-postgres-happy-worker.ts`: one random owner ID is now stable for a worker process and reused by task and dispatch polling. A new process receives a different owner ID; this fixes same-process ownership only.
- `src/core/mission/execution-engine-dispatch-provider.ts` and `src/core/mission/postgres-execution-invocation-ledger.ts`: the invocation ledger claims an idempotency-bound `IN_PROGRESS` record with a stable provider request ID before calling the execution engine. A completed observation is persisted afterwards. The contract deliberately does not reclaim `IN_PROGRESS` automatically; this is a fail-closed ambiguity guard, not dispatch-lease takeover.
- The current flow therefore has two different fences already: task lease fencing and invocation idempotency/claim state. Neither substitutes for a dispatch-attempt epoch that fences every worker-side heartbeat, provider-start authorization, outcome write, and reconciliation write.

### Required implementation boundary

Keep the provider invocation ledger as an independent idempotency boundary. Add the dispatch-attempt lease/epoch around the outbox claim and worker ownership lifecycle; do not weaken the invocation ledger's no-blind-replay rule. The provider-start intent must be durably committed before network I/O and bound to the outbox ID, payload digest, idempotency key, provider ID, dispatch epoch, and stable provider request ID. If the process crashes after that commit, recovery must query/reconcile the same provider request; a `NOT_FOUND` or unavailable status must not by itself authorize a new side effect.

The first implementation must include two-session PostgreSQL 17 tests for concurrent expired-claim takeover and stale-epoch rejection. Tests must force a pause/crash boundary after provider-start intent commit and before provider response persistence. Until these tests pass against the exact SQL candidate, the scheduler remains design-only and worker activation stays blocked.


## Runtime call-path audit — 2026-12-12

The current TypeScript call path was also traced end-to-end:

1. `runNextDurableDispatch` calls either `broker.claimNextDispatch` or (for a just-enqueued row) `broker.claimDispatch`.
2. It decodes the immutable outbox payload, renews the **task** lease, then builds `ClaimedDispatch` with the task lease ID, process owner ID, and task fencing token.
3. `dispatchWithTrustedWorkerIdentity` resolves and validates the AWS workload identity and capability, then calls the provider.
4. During the provider promise, a timer periodically calls `heartbeatLease` for the task lease. A heartbeat failure is converted to an ambiguous result; the provider may already have accepted the request.
5. `recordDispatchOutcome` persists the result using the task lease ID/owner/fencing token. If this write fails, the code explicitly returns `PROVIDER_RESULT_NOT_DURABLY_RECORDED; DO_NOT_REPLAY`.
6. `ExecutionEngineDispatchProvider` separately calls `PostgresExecutionInvocationLedger.claim` before `ExecutionEngine.execute`, and `complete` after it. A persisted `IN_PROGRESS` invocation is intentionally not reclaimed; lookup reports it as processing/ambiguous rather than authorizing another execution.

### Consequences for the implementation

- The broker contract currently returns only `WorkerDispatchOutbox` from `claimNextDispatch`/`claimDispatch`; `ClaimedDispatch` contains only the task fencing token. The independent dispatch epoch must be returned as a distinct claim object/field and carried through every broker method. It must not be copied into or overwrite the immutable outbox's task `fencing_token`.
- The current heartbeat timer renews the task lease, not a dispatch-attempt lease. Add a separate dispatch heartbeat that fails closed and whose owner+epoch is required by provider-start authorization and every subsequent state write.
- The worker identity check is not a substitute for a live database dispatch claim. It proves workload identity/capability; the dispatch epoch proves current ownership of this particular outbox attempt. Both checks are required.
- Do not change `ExecutionInvocationLedger.claim` to automatically reclaim `IN_PROGRESS`. Its durable claim is the protection against duplicate `ExecutionEngine.execute` after a crash. A dispatch takeover must first reconcile that ledger/provider request. If the ledger is still `IN_PROGRESS`, preserve the no-replay result unless a provider-specific, independently verified status contract proves a terminal result.
- The SQL candidate file contains repeated historical definitions of the worker RPCs. The implementation must target the final effective definitions and the canonical migration chain, not blindly patch an earlier duplicate occurrence. Add a generator/check that detects duplicate effective RPC definitions or clearly establishes the authoritative generated source before introducing the new functions.

These findings make the required first code change explicit: version the broker claim result and dispatch heartbeat/outcome APIs, then implement matching SECURITY DEFINER RPCs and tests together. Do not ship a SQL-only epoch table that the worker never consumes.


## Required dispatch-attempt state machine and takeover semantics

The first implementation must separate the immutable task lease fields on the outbox from a per-outbox dispatch-attempt lease. A proposed private row is keyed by (organization_id, workspace_id, user_id, outbox_id) and contains owner_id, monotonically increasing dispatch_epoch, lease_expires_at, state, provider_id, provider_request_id, provider_started_at, payload_digest, idempotency_key, and timestamps. The immutable request binding is copied from the outbox and checked on every RPC.

The state machine is intentionally asymmetric:

| Current state | Claim condition | New owner result | May call provider? |
|---|---|---|---|
| No attempt row + outbox PENDING | First atomic claim | epoch 1, CLAIMED | Yes, after provider-start intent commits |
| No attempt row + outbox already DISPATCHED | Legacy/unknown pre-migration attempt | epoch 1, RECONCILIATION_REQUIRED | No |
| CLAIMED, lease live | Any competing owner | No claim | No |
| CLAIMED, lease expired, no provider-start intent | Atomic takeover | epoch + 1, CLAIMED | Yes, after new intent commits |
| PROVIDER_STARTED, lease live | Any competing owner | No claim | No |
| PROVIDER_STARTED, lease expired | Atomic takeover | epoch + 1, RECONCILIATION_REQUIRED | No; status lookup only |
| RECONCILIATION_REQUIRED | Expired lease | Atomic reconciliation ownership takeover | No |
| COMPLETED | Any owner | No claim | No |

provider_started_at is a write-once boundary. The mark_provider_started RPC must compare the current owner+epoch, unexpired lease, outbox ID, payload digest, idempotency key, and stable provider request ID, and transition only CLAIMED → PROVIDER_STARTED. A duplicate call, even from the same owner and epoch, must return a non-success result; it must not re-authorize another provider invocation. The worker must commit this intent before opening the provider network request.

A worker that takes over a row with any provider-start intent may only call the configured provider's status/reconciliation API using the persisted provider ID and stable provider request ID. NOT_FOUND, timeout, provider outage, or an unrecognized status is not proof that the original side effect did not occur and never authorizes a new provider call. For HAPPY's ExecutionEngineDispatchProvider, the existing invocation ledger's stable happy-execution:<idempotencyKey> request ID and non-reclaimable IN_PROGRESS row remain an additional, independent no-replay fence.

### RPC transaction and lock requirements

- claim_next_dispatch_attempt derives worker identity from session_user through happy_require_worker_tenant_scope; caller-provided owner/tenant values are selectors only.
- It locks the immutable outbox row and the attempt row in one transaction. It must not require the old task lease owner to equal the new process owner. It verifies that the referenced original task lease row and its immutable lease ID/fencing token still match the outbox, but dispatch ownership is fenced only by the attempt epoch.
- A PENDING outbox transition to DISPATCHED and creation of epoch 1 must commit atomically. An already-DISPATCHED outbox with no attempt record is legacy-ambiguous and is claimed reconciliation-only.
- heartbeat_dispatch_attempt, mark_provider_started, record_dispatch_attempt_outcome, and reconciliation evidence append all require the exact current owner+epoch and an unexpired attempt lease. Every stale-epoch write must fail with a stable SQLSTATE/code and must not mutate either table.
- A new dispatch outcome RPC must update the outbox and attempt row atomically. It must not call the old outcome RPC if that RPC requires the expired task lease to remain current. Task/mission projection updates must be separately version-fenced and may not weaken the outbox/attempt write.
- The worker LOGIN receives EXECUTE only on the reviewed fixed RPC signatures; it receives no direct table CRUD. The NOLOGIN function-owner and lock-only RLS policies must be explicitly extended and re-audited. Do not add grants in the candidate migration before the ownership and session_user proof is complete.

### Runtime contract changes required together

The TypeScript broker should return a ClaimedDispatchAttempt wrapper containing { outbox, ownerId, dispatchEpoch, leaseExpiresAt, mode: EXECUTE | RECONCILE_ONLY }. It must expose separate heartbeatDispatchAttempt, markProviderStarted, and recordDispatchAttemptOutcome operations. ClaimedDispatch must carry the dispatch epoch, and the outcome recorder must reject calls without it. The worker must branch on mode: EXECUTE verifies identity, commits provider-start intent, then dispatches; RECONCILE_ONLY verifies identity and queries provider status without invoking dispatch.

The current claimNextDispatch/claimDispatch + task-lease heartbeat path must not be left as an alternate route into the provider. Remove or make it inaccessible to the dispatch runtime in the same change set, otherwise the new epoch is bypassable. Keep the existing invocation ledger as a second fence, not as a replacement for the dispatch-attempt lease.

### Acceptance tests (PostgreSQL 17, separate sessions)

1. Two workers race the first PENDING claim: exactly one receives epoch 1 and EXECUTE mode; the other receives no claim.
2. Worker A claims epoch 1, commits provider-start intent, then pauses; after expiry worker B receives epoch 2 in RECONCILE_ONLY mode; A's heartbeat, outcome, and evidence writes are rejected.
3. Worker A claims epoch 1 but crashes before provider-start intent; after expiry B receives epoch 2 in EXECUTE mode; A cannot mark provider-start or persist an outcome.
4. Crash after provider-start commit but before network request: takeover is RECONCILE_ONLY; provider dispatch count remains zero; NOT_FOUND does not authorize a second call.
5. Crash after provider accepted request but before result persistence: takeover remains RECONCILE_ONLY; same stable provider request ID is queried; no second side effect is issued.
6. Replaying the same evidence ID/payload is idempotent; reusing it with a different payload is rejected.
7. Cross-tenant outbox IDs, mismatched payload digest/idempotency key/provider request ID, disabled worker principal, revoked tenant grant, and revoked memberships all fail closed.
8. A task lease expiring after the outbox is dispatched does not let the old worker persist an outcome; only the current dispatch epoch can do so.
9. The worker LOGIN still has zero direct table privileges and exactly the enumerated private RPC EXECUTE grants after the new signatures are added.

This section is a design contract only. No migration, runtime code, grants, hosted SQL, or worker activation are implied by it.
