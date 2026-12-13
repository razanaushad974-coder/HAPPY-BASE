# Model B recovery transaction algorithm

Date: 2026-12-13
Status: implementation algorithm for review; not executable SQL and not PostgreSQL proof.

## Canonical behavior that must be preserved

Source reviewed:
- supabase/migrations/20261124122955_0014_durable_mission_scheduler.sql: immutable outbox identity, one-way PENDING → DISPATCHED → terminal outcome.
- supabase/migrations/20261124123001_0017_worker_scheduler_rpcs.sql: worker outcome transaction and its canonical lock order.
- supabase/migrations/20261207153626_0020_execution_invocation_ledger.sql: an IN_PROGRESS invocation is not reclaimable; a possible side effect after a crash requires reconciliation.
- supabase/migrations/20261208200000_0026_worker_dispatch_rpc_grants.sql: exact SECURITY DEFINER RPC allowlist, no direct worker table CRUD.
- supabase/migrations/20261211101627_0031_worker_login_role.sql: dedicated worker LOGIN inherits the NOLOGIN RPC role with INHERIT true, SET false, ADMIN false.

The canonical outcome RPC locks, in this order:

1. mission tenant record FOR UPDATE;
2. task tenant record FOR UPDATE;
3. task lease row FOR UPDATE;
4. dispatch outbox row FOR UPDATE;
5. execution request row FOR UPDATE.

It validates mission/task membership, RUNNING task state, original lease/outbox identity, DISPATCHED outbox, and persisted founder approval. It then atomically changes outbox, task, request and mission aggregate state, with task/mission optimistic version predicates.

Model B must retain this state machine but must not reuse the original lease-owner outcome RPC.

## Authority model

Keep three independent authorities separate:

- Task lease: authority to schedule/own the task. Its original outbox binding is immutable.
- Dispatch attempt fence: authority for one provider dispatch attempt, including attempt ID, monotonically increasing epoch, claim token, owner and expiry.
- Recovery capability: database-issued, short-lived, one-time-issued authority for a replacement trusted worker to continue a provably pre-provider-start attempt.

A replacement worker authenticates through the existing worker-principal registry and session_user check. The capability additionally binds that exact principal ID. Do not accept a caller-supplied user/owner string as proof of principal identity.

The capability record stores only a cryptographic digest of a high-entropy random token. The raw token is returned once by the claim RPC, is never logged, and is never stored by the broker. Bind the digest to organization, workspace, user, mission, task, outbox, execution request, attempt ID, epoch, claim token, trusted worker principal, issued/expiry timestamps, and active/consumed/revoked state.

## Bounded recovery discovery

New RPC: happy_worker_list_recoverable_dispatches.

- Requires fresh CONTROL authorization for the calling principal and tenant.
- Hard-clamps the requested page size server-side (for example, 1–50); no unbounded scan.
- Selects only existing DISPATCHED outbox rows with an existing attempt row.
- Requires provider_started_at IS NULL, outcome_status IS NULL, and attempt expiry <= database time.
- Requires mission/task/request bindings to be internally consistent, task still RUNNING, and persisted approval still valid.
- Does not create attempts, issue capabilities, mutate rows, or authorize provider invocation.
- A DISPATCHED row with no attempt row is not a recovery candidate. It is reconciliation/investigation only.
- A started attempt, terminal attempt, ambiguous invocation-ledger row, or uncertain start-intent response is never automatically redispatched.

The ordinary PENDING selector remains unchanged. This selector is not a second queue.

## Recovery claim transaction

New RPC: happy_worker_recover_dispatch_attempt.

1. Authenticate the exact registered worker principal and CONTROL scope.
2. Read immutable outbox selectors without locking; do not trust caller-provided mission/task/request IDs.
3. Lock mission, task, lease, outbox, request, attempt in the canonical order above.
4. Require the outbox still DISPATCHED; mission/task/request bindings still match; task still RUNNING; request remains founder-approved and in READY/RUNNING; attempt exists, has never started, has no outcome, and is expired.
5. Do not require the current lease owner, lease ID or current fencing token to equal the immutable historical outbox lease. Do not alter the lease row or outbox lease fields. The lease row is locked only to serialize with scheduler state transitions; it is not the recovery authority.
6. Rotate the attempt fence: new attempt ID, epoch + 1, new random claim token, replacement owner, bounded expiry. Never rotate a started attempt.
7. Generate a cryptographically random capability token; persist only its digest and exact scope/fence/principal binding.
8. Return the raw token once with the new fence. No provider call occurs in this RPC.

Capability TTL and attempt lease TTL must be bounded by server constants, not trusted caller values. Use database time for all expiry comparisons.

## Start-intent transaction

New RPC: happy_worker_mark_recovered_provider_start_intent.

- Accepts the raw capability token over the trusted worker RPC channel; hashes it immediately.
- Performs a non-locking digest lookup only to discover immutable selectors, then locks mission → task → lease → outbox → request → attempt → capability.
- Rechecks exact digest, principal, tenant, mission/task/outbox/request, attempt ID/epoch/claim token, ACTIVE state, and database-time expiry after locks.
- Requires the same DISPATCHED outbox and RUNNING task plus valid approval.
- If the attempt has already started, return ALREADY_COMMITTED/reconciliation-only. Never return COMMITTED again.
- Otherwise set provider-start timestamp and provider ID exactly once. Do not change task lease/outbox binding.
- Only a fresh COMMITTED response for the exact fence authorizes the caller to invoke the provider.
- Lost/unknown response means the caller MUST NOT invoke the provider. The row is now reconciliation-only; do not retry start intent as a second provider authorization.

## Recovery heartbeat transaction

New RPC: happy_worker_heartbeat_recovered_dispatch_attempt.

- Uses the same lock order and revalidates capability, principal, tenant and exact attempt fence.
- Only the same trusted principal may heartbeat the same attempt.
- Extends only the dispatch-attempt expiry and (if required by the capability model) the capability expiry within a strict maximum lifetime.
- Never extends or rewrites the task lease; never changes immutable outbox fields.
- Rejects expired, revoked, consumed, stale, terminal or unstarted fences as appropriate.
- A replacement process cannot take over after provider-start timestamp exists.

## Recovery-aware outcome transaction

New RPC: happy_worker_record_recovered_dispatch_outcome.

This is a distinct transaction, not a wrapper around happy_worker_record_dispatch_outcome.

1. Authenticate worker principal and CONTROL scope.
2. Resolve immutable selectors from the capability digest without locking.
3. Lock mission → task → lease → outbox → request → attempt → capability, consistently with every other recovery RPC.
4. Recheck exact capability digest/principal/tenant/scope/fence, ACTIVE state, expiry, and non-consumed status. Require a provider-start marker for provider outcomes. An explicit reconciliation-only ambiguous result may be recorded only under a separately specified safe outcome path; it must never authorize replay.
5. Require outbox DISPATCHED, task RUNNING, mission membership, request founder approval, and exact attempt fence. Do not require the replacement worker to equal the original task lease owner and do not call the legacy outcome RPC.
6. Atomically set attempt outcome and outbox terminal outcome.
7. Reproduce canonical state transitions:
   - ACKNOWLEDGED → task VERIFYING; request READY first becomes RUNNING and remains RUNNING.
   - FAILED → task FAILED; request READY first becomes RUNNING, then FAILED.
   - AMBIGUOUS or RECONCILIATION_REQUIRED → task BLOCKED; request READY first becomes RUNNING, then BLOCKED.
8. Recompute mission completed/failed/blocked arrays, progress percentage, and status using the canonical aggregation rules.
9. Apply exact task and mission version predicates. Any conflict aborts the entire transaction.
10. Consume the capability in the same transaction. If any prior update or version predicate fails, capability consumption and all state changes roll back together.

An already-consumed capability is never accepted for another outcome. A duplicate request may return a read-only idempotent result only if the complete stored outcome is byte-for-byte/equality identical and no second state transition occurs; conflicting reuse fails closed.

## Lock order and deadlock rule

All recovery mutators use the canonical five-row prefix:

mission → task → task lease → outbox → execution request

Then, and only then:

dispatch attempt → recovery capability.

Capability digest lookup before locks is a non-locking selector read. The digest, principal, scope and fence must be revalidated under the final capability row lock. No code path may lock capability before attempt or attempt before request. Do not call an RPC that takes these locks while already holding a later lock.

## Required test gates before enabling any runtime path

- Full empty PostgreSQL 17 replay of all canonical migrations and the recovery candidate.
- Two-session recovery-claim race: exactly one new epoch/capability.
- Claim vs provider-start race: exactly one winner; stale epoch cannot start.
- Start-intent commit with lost response: no provider call; recovery is reconciliation-only.
- Crash before start: a replacement may recover only with a newly issued capability and new epoch.
- Crash after start: no replacement provider call, even after lease expiry.
- Missing attempt row: not recoverable.
- Capability expiry, revocation, consumed reuse, wrong principal, wrong tenant, wrong mission/task/outbox/request and wrong fence all fail closed.
- Stale heartbeat/outcome and conflicting duplicate outcomes fail closed.
- Task or mission optimistic-version conflict rolls back outbox, attempt, request and capability changes.
- Mission/task/request approval-state race is serialized and cannot bypass founder approval.
- Exact worker RPC allowlist includes only the five reviewed recovery RPCs; zero direct table CRUD.
- Actual session_user proves the dedicated worker LOGIN; membership cannot SET ROLE.
- No plaintext capability token in table rows, logs, evidence, errors or CI artifacts.
- Full runtime tests prove provider is invoked only after a fresh COMMITTED start-intent response.

## Explicit non-goals

This algorithm does not authorize applying SQL to hosted staging or production, enabling the NOLOGIN worker role, provisioning secrets, deploying/activating ECS, changing the production app, or merging any PR. Those require separate review and explicit authorization.
