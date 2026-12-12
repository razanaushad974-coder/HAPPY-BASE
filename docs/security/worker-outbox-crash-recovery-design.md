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
