# Dispatch-attempt epoch runtime contract

**Status: design contract only — not an executable migration or runtime implementation.**  
**Audited base:** `platform/full-happy-audit-and-integration`  
**Safety:** this document authorizes no hosted SQL, grants, worker activation, AWS mutation, or production deployment.

## Verified existing execution path

The current durable worker has two distinct existing fences:

- **Task lease:** tenant + mission + task, `lease_id`, `owner_id`, `fencing_token`, expiry.
- **Outbox binding:** immutable tenant + mission + task + lease + fencing token + execution request + idempotency key + payload digest.

The worker's outbox claim transitions `PENDING → DISPATCHED`. The worker then renews the task lease and reaches the provider path. There is no independent persisted dispatch-attempt epoch or committed provider-start-intent barrier between outbox claim and provider invocation.

The invocation ledger in migration `0020_execution_invocation_ledger` is a separate, later fence: it is keyed by tenant/idempotency/outbox and deliberately leaves `IN_PROGRESS` non-reclaimable. A duplicate claim observes `IN_PROGRESS`; it must not be converted into permission to execute again. The new attempt fence must not weaken or replace that rule.

Relevant audited sources:
- `src/core/mission/worker-database-broker.ts`
- `src/core/mission/postgres-worker-database-broker.ts`
- `src/core/mission/durable-dispatch-worker-contract.ts`
- `src/core/mission/execution-engine-dispatch-provider.ts`
- `src/core/mission/postgres-execution-invocation-ledger.ts`
- migrations `0014_durable_mission_scheduler`, `0017_worker_scheduler_rpcs`, `0020_execution_invocation_ledger`, and `0026_worker_dispatch_rpc_grants`.

## Two independent fences

Never reuse or overwrite one fence with the other:

- **Task fence:** `taskLeaseId + taskFencingToken`; protects task ownership and task/outbox binding.
- **Dispatch fence:** `outboxId + dispatchAttemptId + dispatchEpoch + dispatchOwnerId`; protects one execution attempt for one already-dispatched immutable outbox item.

Task lease expiry alone is not replay authority. Existing scheduler logic rejects reclaim of a RUNNING task when an outbox exists, because an external side effect may already have happened.

## Persisted model

Use a tenant-scoped current attempt head plus immutable attempt history (or an equivalently strong schema):

- Identity: organization, workspace, user, outbox ID, attempt UUID, monotonically increasing epoch, worker owner ID.
- Lease: claimed-at, expiry, heartbeat/update timestamps.
- State: `CLAIMED`, `PROVIDER_START_INTENT`, `OUTCOME_RECORDED`, `RECONCILIATION_REQUIRED`.
- Provider binding: provider ID, provider request ID, immutable outbox idempotency key, payload digest, execution-request ID.
- Outcome: JSON result and timestamps; reconciliation evidence remains a separate append-only record.
- Integrity: unique attempt UUID; unique epoch per tenant/outbox; one current head per tenant/outbox; composite FK to the exact tenant-scoped outbox row. Direct table privileges remain revoked.

The attempt is created only after the existing outbox has successfully transitioned to `DISPATCHED`. It does not create or requeue outbox work and does not alter the outbox's immutable task lease binding.

## State machine and replay policy

| Current state | Condition | Permitted transition |
|---|---|---|
| Outbox `DISPATCHED`, no attempt | Current task lease and immutable outbox binding verify | Create epoch 1 in `CLAIMED` |
| `CLAIMED` | Same owner, live attempt lease | Idempotently return same attempt fence |
| `CLAIMED` | Attempt lease expired; no provider-start intent | Atomically create epoch + 1 and replace current head |
| `CLAIMED` | Another owner's attempt lease is live | Return busy; do not create another attempt |
| `PROVIDER_START_INTENT` | Same current attempt | Heartbeat and await/record its provider result |
| `PROVIDER_START_INTENT` | Lease expired or worker crashed | Reconciliation only; never create a new executable epoch |
| `PROVIDER_START_INTENT` | Late result arrives and attempt remains current | Accept one outcome for this exact attempt |
| Terminal attempt | Replay or stale owner/epoch | Reject; preserve outcome and use reconciliation evidence |

**Critical rule:** takeover is permitted only after expiry while no provider-start intent exists. The provider-start-intent transaction must commit before the provider call is reachable. Once intent is committed, expiry never authorizes another provider execution.

## Database RPC contract

Every RPC must call the existing worker principal/tenant-scope guard, deriving the worker principal from PostgreSQL `session_user`. Caller-supplied worker, tenant, owner, outbox, attempt and epoch values are selectors, never proof of identity.

1. `happy_worker_claim_dispatch_attempt(worker, tenant, outbox_id, owner_id, lease_ms)`
   - Accept only the exact tenant-scoped outbox already in `DISPATCHED`.
   - Verify its immutable lease/fencing binding against the current live task lease.
   - Lock/create the current attempt head and create epoch 1, or atomically replace an expired pre-intent attempt with epoch + 1.
   - Never take over a row with provider-start intent.
   - Return attempt UUID, epoch, owner, status and expiry.

2. `happy_worker_heartbeat_dispatch_attempt(worker, tenant, outbox_id, attempt_id, epoch, owner_id, lease_ms)`
   - Require exact current head, exact owner/attempt/epoch, live lease and non-terminal state.
   - Extend only the attempt lease; task lease heartbeat remains a separate operation.

3. `happy_worker_mark_dispatch_provider_start(worker, tenant, outbox_id, attempt_id, epoch, owner_id, provider_id, provider_request_id)`
   - Require exact current head and unexpired attempt and task leases.
   - Revalidate immutable outbox idempotency key, payload digest, execution-request binding and persisted founder approval at the dispatch boundary.
   - Persist provider-start intent and immutable provider binding before any external call.
   - Same-binding retry is idempotent; changed provider/request binding fails closed.

4. `happy_worker_record_dispatch_attempt_outcome(worker, tenant, outbox_id, attempt_id, epoch, owner_id, status, outcome)`
   - Require exact current head and committed provider-start intent.
   - Persist attempt outcome and existing outbox/task/request transition exactly once and atomically.
   - Accept a late response only for the same current attempt; reject stale epochs.
   - Must preserve all existing outcome validation, approval, tenant and idempotency checks.

5. Optional bounded reconciler:
   - Select expired post-intent attempts using `FOR UPDATE SKIP LOCKED`.
   - Mark reconciliation-required; never requeue them or authorize provider execution.

### Lock-order constraint

The existing SQL scheduler uses **task lease → outbox** order. Outbox claim first performs a non-locking lookup to discover the task binding, then locks the task lease, re-reads/locks the outbox, and revalidates the approved execution request. The outcome path additionally locks mission/task state before the lease/outbox/request records.

New functions must preserve the compatible order: **mission/task (when needed) → task lease → outbox → execution request → attempt head/attempt row**. Do not lock an attempt row and then call an existing outcome RPC that acquires earlier locks; that would introduce lock inversion. Never call a provider inside a database transaction.

Migration `0026_worker_dispatch_rpc_grants` currently asserts an exact allowlist of 18 private worker RPCs and zero direct table privileges. Every new callable function requires an explicit worker-role grant and an exact allowlist/assertion update. No blanket grants; no public SECURITY DEFINER execution; no direct attempt-table CRUD.

## Runtime integration requirements

- Extend `WorkerDatabaseBroker` with typed attempt claim, heartbeat, provider-start-intent and fenced outcome operations.
- Extend `PostgresWorkerDatabaseBroker` using only fixed-purpose RPCs; strictly validate UUIDs, positive safe epochs, owner, status and timestamps.
- Change `runNextDurableDispatch` so provider invocation is structurally unreachable unless attempt claim and provider-start-intent RPC both return the exact current fence.
- Carry both task fence and dispatch fence through heartbeat, provider result and outcome persistence.
- Remove the task-lease-only provider path as a fallback after all callers and migrations are integrated. Fail closed if attempt support is absent.
- Preserve invocation-ledger `IN_PROGRESS` as non-reclaimable. A new dispatch epoch must never bypass an existing in-progress invocation.
- Timeout, connection loss after request write, worker crash after start intent, or failed outcome persistence means ambiguous/reconciliation; never automatic provider replay.

## PostgreSQL 17 adversarial acceptance

Use two independent database sessions with explicit barriers, not only mocked broker tests.

1. Two owners concurrently claim one `DISPATCHED` outbox: one current epoch wins.
2. A pre-intent attempt expires: exactly one contender wins epoch + 1; old epoch heartbeat/start/outcome fail.
3. Old owner races takeover: exactly one transition wins; no overlapping current heads.
4. Provider-start intent commits then worker crashes: no later epoch can execute.
5. Two sessions mark provider start with conflicting bindings: one immutable binding wins.
6. Same current attempt returns late after expiry: one outcome may commit.
7. Newer epoch exists: every old-epoch outcome is rejected and cannot mutate outbox/task.
8. Two terminal outcome writers race: exactly one commits.
9. Outcome commit response is lost: lookup returns committed state; no provider replay.
10. Invocation ledger already says `IN_PROGRESS`: retry cannot invoke the execution engine again.
11. Wrong tenant, principal, owner, attempt UUID, epoch, outbox, idempotency key or digest is denied.
12. `PUBLIC`, `anon`, `authenticated`, `service_role` and unrelated worker roles cannot execute new RPCs or directly write attempt tables.
13. Replay every committed migration from empty PostgreSQL 17; run full worker security/contract suite and worker container validation.

## Rollout gates

- [ ] Reconcile this contract against canonical migration order and all effective RPC definitions.
- [ ] Implement additive attempt schema/RPC migration and exact owner/grant migration as drafts.
- [ ] Implement broker types, Postgres adapter, runtime composition and remove unsafe fallback.
- [ ] Add two-session PostgreSQL 17 crash/race tests above.
- [ ] Pass exact-head lint, TypeScript, security/contracts, production build, migration replay and worker container checks.
- [ ] Verify staging worker principal, dedicated LOGIN, grants, connection/session behavior and ₹1,000/month cost cap; no NAT Gateway.
- [ ] Obtain separate explicit authorization before hosted staging SQL, AWS worker activation or deployment.
- [ ] Keep production untouched unless separately and explicitly authorized.

## Current verified status

- Task lease, immutable outbox and task-fenced worker RPCs: present.
- Invocation ledger with non-reclaimable `IN_PROGRESS`: present and must remain unchanged.
- Existing worker claim changes outbox `PENDING → DISPATCHED` before provider path.
- Separate dispatch-attempt epoch in runtime: **not implemented**.
- Atomic takeover before provider-start intent: **not implemented**.
- Durable provider-start intent before provider invocation: **not implemented**.
- Epoch-fenced heartbeat/outcome RPCs: **not implemented**.
- PostgreSQL 17 two-session dispatch-attempt race/crash tests: **not implemented**.
