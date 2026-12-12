# Dispatch-attempt epoch runtime contract

**Status: design contract only — not an executable migration or runtime implementation.**  
**Base audited:** `platform/full-happy-audit-and-integration`  
**Safety:** no hosted SQL, grants, worker activation, AWS mutation, or production deployment is authorized by this document.

## Why a second fence is required

The current worker broker and scheduler bind dispatch claims, heartbeats, and outcomes to the mission-task lease (`lease_id`, `owner_id`, `fencing_token`). That fence protects task ownership, but it does not identify one specific dispatch attempt. A worker process can disappear while an external provider call may already have been accepted. Reusing the task lease as the only dispatch fence leaves no independent, durable ownership epoch for that provider attempt.

The task lease fence and dispatch-attempt fence are different identities and must remain separate:

- **Task fence:** `taskLeaseId + taskFencingToken`; protects task ownership and task state.
- **Dispatch fence:** `outboxId + dispatchAttemptId + dispatchEpoch + dispatchOwnerId`; protects one attempt to deliver one immutable outbox item.

Never overwrite the task fencing token with a dispatch epoch or infer one from the other.

## Required persisted model

Use a tenant-scoped append-only attempt history plus a current-head row (or an equivalently strong schema with immutable history):

- Attempt identity: organization, workspace, user, outbox ID, attempt UUID, monotonically increasing epoch, owner ID.
- Lease: claimed-at, lease-expiry, heartbeat/update timestamps.
- State: `CLAIMED`, `PROVIDER_START_INTENT`, `OUTCOME_RECORDED`, or `RECONCILIATION_REQUIRED`.
- Provider binding: provider ID, provider request ID, idempotency key, immutable payload digest, execution-request ID.
- Outcome/evidence: outcome JSON and timestamps; append-only reconciliation evidence remains separate.
- Current head: one authoritative attempt UUID/epoch per tenant-scoped outbox ID, updated atomically with attempt creation/takeover.

Required uniqueness and integrity include one attempt UUID globally, one epoch per tenant/outbox, one current head per tenant/outbox, and foreign keys back to the exact tenant-scoped outbox row. Attempt identity and provider-start binding are immutable once written. Direct table privileges remain revoked; only narrowly scoped SECURITY DEFINER RPCs may mutate this state.

## State machine and replay policy

| Current state | Condition | Permitted transition |
|---|---|---|
| No attempt | Outbox is eligible and still `PENDING` | Create epoch 1 in `CLAIMED` |
| `CLAIMED` | Same owner, live lease | Idempotently return the same fence |
| `CLAIMED` | Lease expired; no provider-start intent exists | Atomically create epoch + 1 and replace current head |
| `CLAIMED` | Lease live under another owner | Return busy; do not create a second attempt |
| `PROVIDER_START_INTENT` | Lease live | Same attempt may heartbeat and proceed |
| `PROVIDER_START_INTENT` | Lease expired, provider result unknown | Do **not** take over for execution; mark/return reconciliation required |
| `PROVIDER_START_INTENT` | Late result arrives and this attempt is still the current head | Accept one late outcome for this exact attempt, even if its lease time elapsed |
| Terminal attempt | Any replay or stale owner | Reject; preserve outcome and append reconciliation evidence if needed |

**Critical rule:** expiry before provider-start intent permits safe takeover; expiry after provider-start intent never authorizes another provider execution. A crash after provider acceptance is an ambiguous side effect, not a retry signal.

## Required RPC boundary

All RPCs must call the existing worker principal / tenant-scope guard and derive the principal from PostgreSQL `session_user`. Caller-supplied worker, tenant, owner, and outbox IDs are selectors only.

1. `happy_worker_claim_dispatch_attempt(..., outbox_id, owner_id, lease_ms)`
   - Lock exact tenant-scoped outbox row, validate `PENDING` and immutable task lease binding.
   - Lock/create current-head row.
   - Create epoch 1, or atomically replace an expired `CLAIMED` attempt with epoch + 1.
   - Never replace an attempt with provider-start intent.
   - Return the outbox plus attempt UUID, epoch, owner and expiry.
2. `happy_worker_heartbeat_dispatch_attempt(..., outbox_id, attempt_id, epoch, owner_id, lease_ms)`
   - Require exact current head, exact owner/epoch/attempt, unexpired lease, and a non-terminal state.
   - Extend only that attempt lease; never mutate the task lease fence.
3. `happy_worker_mark_dispatch_provider_start(..., outbox_id, attempt_id, epoch, owner_id, provider_id, provider_request_id, idempotency_key, payload_digest)`
   - Require exact current head and live lease.
   - Revalidate the outbox's immutable idempotency key, payload digest, execution request, approval and task lease binding.
   - Persist `PROVIDER_START_INTENT` and provider binding **before** any external provider call.
   - Idempotent same-binding repeat may return the existing intent; any changed binding must fail closed.
4. `happy_worker_record_dispatch_attempt_outcome(..., outbox_id, attempt_id, epoch, owner_id, status, outcome)`
   - Require exact current head and immutable provider-start intent.
   - Permit a late result only while this same attempt remains current; a takeover can occur only before start intent, so stale epochs can never write.
   - Atomically persist attempt terminal outcome and the existing outbox/task transition exactly once.
5. `happy_worker_expire_dispatch_attempts(...)` (optional bounded reconciler)
   - Select expired `PROVIDER_START_INTENT` attempts with `FOR UPDATE SKIP LOCKED`.
   - Mark reconciliation-required; never requeue them or create a new execution attempt.

The claim, heartbeat, provider-start and outcome functions must use a single documented lock order (tenant authorization guard → outbox → attempt head → attempt row → execution request/task records as needed). Review every existing RPC for lock-order compatibility before implementation. Never call a provider inside a database transaction.

## Runtime integration requirements

- Extend `WorkerDatabaseBroker` with typed dispatch-attempt operations and return the separate dispatch fence from both next-item and exact-item claim paths.
- Update `PostgresWorkerDatabaseBroker` to call only the new fixed-purpose RPCs and strictly validate every returned epoch, UUID, owner, state and timestamp.
- Change `runNextDurableDispatch` so it cannot reach a provider without a successful current dispatch-attempt claim and a persisted provider-start intent.
- Heartbeats and outcome writes must carry both task fence and dispatch fence. Each fence is independently checked.
- Remove the old task-lease-only dispatch claim/outcome path once all callers and migrations are proven updated. Do not keep a fallback path that silently bypasses the epoch.
- Preserve the existing invocation ledger's fail-closed `IN_PROGRESS` semantics. An `IN_PROGRESS` invocation is never reclaimed as permission to execute again.
- Provider timeout, connection loss after request write, worker crash after start intent, or failed outcome persistence must result in ambiguity/reconciliation; never automatic provider replay.

## PostgreSQL 17 adversarial acceptance suite

Use two independent sessions and barriers, not only mocked broker calls.

1. Two owners claim one pending outbox concurrently: exactly one current epoch is returned.
2. A `CLAIMED` attempt expires before start intent: one contender wins epoch + 1; all old-epoch heartbeat/start/outcome writes fail.
3. Old worker races takeover: exactly one transaction wins; no overlapping current heads.
4. Provider-start intent commits, then worker crashes: expiry cannot create a new executable epoch.
5. Two sessions attempt provider-start intent: one immutable provider binding wins; conflicting provider/request/digest values fail.
6. Provider call returns late after lease expiry with unchanged current head: one outcome is accepted.
7. A newer epoch exists: every late old-epoch outcome is rejected and cannot mutate the outbox/task.
8. Two outcome writers race: exactly one terminal outcome commits.
9. Timeout and lost DB response after outcome commit: read/lookup returns the committed outcome; no provider replay.
10. Invocation ledger is already `IN_PROGRESS`: a new dispatch epoch cannot bypass it or invoke the execution engine again.
11. Wrong tenant, worker principal, owner, attempt UUID, epoch, outbox, idempotency key or digest: denied.
12. `PUBLIC`, `anon`, `authenticated`, `service_role` and unrelated worker roles cannot execute the new RPCs or write attempt tables directly.
13. Re-run all committed migrations from empty PostgreSQL 17 and the complete existing worker security/contract suite.

## Rollout gates

- [ ] Reconcile this contract against canonical migration order and all effective worker RPC definitions.
- [ ] Implement additive migration and owner-role/grant migration; keep them as drafts until review.
- [ ] Implement broker types, Postgres adapter, runtime composition and remove unsafe fallback.
- [ ] Add two-session PostgreSQL 17 tests for all crash/race boundaries above.
- [ ] Pass exact-head lint, TypeScript, security/contracts, production build, migration replay and worker container checks.
- [ ] Review staging identity, dedicated LOGIN, role grants, connection/session behavior and cost cap.
- [ ] Obtain separate explicit authorization before any hosted staging SQL, AWS worker activation or deployment.
- [ ] Keep production untouched unless separately and explicitly authorized.

## Current audited status

- Existing task lease and outbox fences: present.
- Existing invocation ledger with non-reclaimable `IN_PROGRESS`: present and must be preserved.
- Separate dispatch-attempt epoch in runtime: **not implemented**.
- Atomic takeover before provider-start intent: **not implemented**.
- Durable provider-start intent tied to a dispatch epoch: **not implemented**.
- Epoch-fenced heartbeat/outcome RPCs and PostgreSQL 17 two-session tests: **not implemented**.
