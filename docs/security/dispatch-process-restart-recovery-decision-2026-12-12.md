# Durable dispatch process-restart recovery — architecture decision (2026-12-12)

## Status

**BLOCKED DESIGN DECISION — no runtime recovery is authorized by this document.**

This document is based on the current PR #33 implementation and the draft SQL candidate
`supabase/drafts/20261212_worker_dispatch_attempt_epoch_candidate.sql`. It does not
change the canonical migration chain, apply SQL, activate a worker, or authorize a merge.

## Problem statement

The current worker can claim a `PENDING` outbox, move it to `DISPATCHED`, claim a
dispatch-attempt fence, commit provider-start intent, call the provider, and record a
fenced outcome. However:

1. The ordinary next-dispatch selector returns only `PENDING` rows.
2. An already-`DISPATCHED` outbox is not rediscovered by a replacement process.
3. The attempt claim RPC requires the existing task lease to remain live and its
   `owner_id` to equal the new RPC caller's owner ID.
4. The immutable outbox stores the original task lease ID, owner ID, and fencing token.
5. The current outcome path ultimately requires that same task lease binding.

Consequently, an expired attempt fence does **not** imply that a new process can safely
adopt the work. Extending the attempt epoch alone cannot transfer the task lease or
authorize a different process to record the result.

## Non-negotiable safety invariants

- An outbox row is immutable after dispatch. Never rewrite its task lease ID, owner,
  fencing token, request envelope, idempotency key, payload, or digest.
- A provider-start marker is a one-way barrier. If it exists, the attempt is
  reconciliation-only forever; no replacement process may call the provider again.
- A lost/unknown provider-start RPC response is not permission to call the provider.
- A timeout, process death, lease expiry, or missing heartbeat is not proof that the
  provider side effect did not happen.
- A row with no attempt record after `DISPATCHED` is ambiguous unless the system can
  prove that every deployed worker version was incapable of invoking the provider
  before writing the start marker. Treat it as reconciliation-only by default.
- A stale epoch, claim token, owner, task lease fence, or tenant scope must fail closed.
- A new attempt epoch is not a new task retry. Task retry counters and approval must
  not be changed by infrastructure recovery.
- Preserve tenant RLS, worker workload identity, exact CONTROL RPC allowlists, and
  the established global lock order. No direct table privileges for the worker login.

## Current deadlock in the authority model

The present model couples two independent lifetimes:

| Authority | Current binding | Recovery issue |
| --- | --- | --- |
| Task execution lease | lease ID + owner ID + fencing token | immutable outbox binds the original owner |
| Dispatch attempt | attempt ID + epoch + claim token + owner + expiry | takeover changes attempt owner but SQL still requires original task lease owner |
| Provider side effect | provider-start marker + provider idempotency key | must never be replayed after start may have committed |

Simply changing `owner_id` on the task lease or outbox is rejected: it mutates the
immutable dispatch authority and could let an old worker's late response overwrite a
new worker's result. Simply increasing the attempt epoch is insufficient because the
existing outcome RPC remains task-lease fenced.

## Required architecture direction

Before implementing recovery, split **task lifecycle authority** from **dispatch attempt
authority**. The outbox remains immutable and retains its original task-lease binding.
The replacement worker must receive a separate, database-issued recovery capability
that cannot be forged by a caller and cannot change the original task lease.

The recovery capability must be scoped to exactly:
- tenant (organization, workspace, user),
- mission and task,
- immutable outbox ID and execution-request ID,
- current dispatch-attempt epoch and claim token,
- recovery owner identity derived from trusted workload identity,
- pre-start-only state and a bounded expiry.

It must not authorize task graph mutation, new outbox creation, request mutation,
approval changes, or a second provider invocation after start intent.

### Candidate transaction shape (not yet approved)

A future RPC could atomically:

1. Verify the trusted worker principal and tenant grant for CONTROL.
2. Lock mission, task, task lease, outbox, approved execution request, then attempt,
   in the repository's established global order.
3. Verify the outbox remains `DISPATCHED`, immutable, and bound to the original lease.
4. Verify the original task lease state using a documented rule; do not silently
   substitute a new owner or fencing token.
5. Verify an existing attempt is expired and has no provider-start marker or outcome.
6. Increment only the dispatch-attempt epoch and rotate attempt ID and claim token.
7. Issue a recovery capability for the new worker, independently of the task lease
   owner, with a bounded expiry and auditable principal binding.
8. Require all subsequent start-intent, heartbeat, and outcome operations to present
   that exact recovery capability and current attempt fence.
9. Make outcome persistence a single transaction that validates the recovery
   capability and attempt fence before changing the outbox/task outcome. It must not
   call a legacy task-lease outcome RPC with fabricated or substituted owner fields.
10. Reject all old-epoch calls and ensure a late response from the old process cannot
    alter the new epoch's outcome.

This transaction shape is only a direction for design review. It is not a claim that
the current schema supports it.

## Critical unresolved decision: what does task-lease expiry mean?

Two viable models need explicit selection and PostgreSQL proof:

### Model A — task lease is execution authority; no cross-process adoption

- An expired task lease permanently blocks automatic redispatch for that outbox.
- The row enters reconciliation/operator recovery.
- This is safest with the current immutable outbox and existing outcome RPC.
- It sacrifices automatic recovery from a worker crash before provider start.

### Model B — dispatch recovery capability is independent

- Keep the original task lease immutable as historical task-claim authority.
- A narrowly scoped recovery RPC issues a separate dispatch-only capability to a new
  trusted worker after proving the attempt is pre-start and expired.
- A new outcome transaction validates this capability and current attempt fence
  without rewriting the original task lease or outbox binding.
- This requires a reviewed schema/RPC change and replacement of the coupled outcome
  path. It is more capable but has a larger proof burden.

Do not implement a hybrid that silently changes the task lease owner or uses an
attempt epoch as a substitute for task-lease authorization.

## Required PostgreSQL 17 two-session acceptance matrix

Run each concurrency case with two independent sessions and distinct trusted worker
principals. Capture SQL, session identities, transaction outcomes, and final rows.

| Case | Session A | Session B | Required result |
| --- | --- | --- | --- |
| First claim race | claims absent attempt | claims same outbox | exactly one ACQUIRED; other BUSY |
| Pre-start expiry | owns epoch N, then expires | attempts recovery | at most one epoch N+1; N is stale |
| Live attempt | owns unexpired N | attempts recovery | B denied/BUSY; no epoch increment |
| Start vs takeover | commits start intent | races takeover | either start wins and no takeover, or takeover wins and old start is stale; never both |
| Lost start response | start transaction commits, response dropped | retries/recovers | provider is not called by retry; reconciliation-only |
| Crash after start | start marker exists | replacement claims | reconciliation-only; no provider invocation |
| Missing attempt row | outbox is DISPATCHED, attempt absent | replacement scans | reconciliation-only unless legacy-worker exclusion is proven |
| Old epoch heartbeat | owns N | B has N+1 | old heartbeat rejected |
| Old epoch outcome | owns N and returns late | B owns N+1 | old outcome rejected; no overwrite |
| New owner outcome | B owns valid recovery capability | B records result | exactly one outcome commits |
| Duplicate outcome | two sessions submit same terminal result | race | one terminal transition only |
| Tenant mismatch | principal A presents tenant B | session B | denied with no row disclosure/change |
| Capability replay | reuse expired/consumed recovery capability | session B | denied |
| Post-start takeover | attempt has provider-start marker | session B | permanently denied |
| Revoke/disable principal | principal revoked | existing capability reused | rejected according to explicit revocation semantics |

### Required invariants checked after every test

- Exactly one current attempt epoch per outbox.
- Epoch is monotonically increasing; never decreases or repeats.
- Old claim tokens and old recovery capabilities are unusable.
- Outbox immutable columns are byte-for-byte unchanged.
- Provider-start marker is monotonic and immutable once set.
- No post-start automatic provider replay.
- Terminal outcome is written at most once.
- A failed transaction leaves no partial outbox/attempt outcome.
- Worker role has only the exact approved RPC EXECUTE grants and zero direct table CRUD.
- `session_user` is the dedicated worker LOGIN; `current_user` behavior is documented
  for SECURITY DEFINER execution and never mistaken for workload authentication.

## Runtime changes required after a model is selected

- Add a separate recovery poll path; do not broaden the existing PENDING selector to
  return arbitrary DISPATCHED rows.
- Make recovery results a distinct discriminated type, not a normal task claim.
- Require a trusted worker principal and server-generated owner on every call.
- Do not let a user-session route call recovery RPCs.
- Add bounded polling/backoff and shutdown behavior without retrying provider effects.
- Make reconciliation-only rows visible to the Founder Dashboard with evidence and
  explicit operator action, not a hidden automatic retry.
- Add metrics for stale attempts, recovery grants, reconciliation-only transitions,
  lost start-intent acknowledgements, and late provider responses.

## Implementation sequence

1. Approve Model A or Model B in a reviewed architecture decision.
2. Add disposable PostgreSQL 17 schema and two-session adversarial tests before runtime
   code. Use a fresh database; do not use hosted staging for exploratory DDL.
3. If Model B is selected, design the recovery-capability table, constraints, revocation
   semantics, RPC owner, ACL allowlist, and outcome transaction. Review lock order against
   all existing scheduler/outbox RPCs.
4. Implement the fixed broker methods and trusted-worker CONTROL facade.
5. Implement recovery poll/claim as a distinct worker-loop branch.
6. Run all security, tenant-isolation, TypeScript, lint, production-build, and AWS
   container validation at the exact resulting commit.
7. Replay the full canonical migration chain from an empty PostgreSQL 17 database and
   run the two-session acceptance matrix.
8. Only after those gates, request separate explicit approval for isolated staging
   migration/role configuration and worker activation. Production remains untouched.

## Current acceptance state

- PR #33's normal provider-start barrier: implemented; exact-head CI and image-build
  validation were reported passing at `ad91f9c76efa2af054d8537233f2a99af1dab6a0`.
- Process-restart discovery: NOT IMPLEMENTED.
- Cross-process task-lease/attempt authority separation: NOT IMPLEMENTED.
- PostgreSQL 17 two-session recovery tests: NOT RUN.
- Hosted staging SQL apply: NOT PERFORMED.
- Dedicated worker LOGIN and ECS service: INACTIVE.
- Production changes: NONE.

**This document deliberately leaves recovery blocked rather than weakening fencing or
replaying a potentially completed external side effect.**
