# Model B recovery — immutable attempt epoch and transaction design

**Status:** design supplement for PR #41; not an applied migration or runtime implementation.  
**Scope:** pre-provider-start replacement-worker recovery only. Provider-started, unknown-start, missing-attempt, and outcome-unknown cases remain reconciliation-only.

## Why an immutable epoch record is required

The current private.happy_dispatch_attempts candidate stores one mutable row per tenant/outbox. A takeover mutates attempt_id, epoch, claim_token, owner_id, and expiry in that row. A capability ledger that merely copies those values can become detached from the authoritative attempt. A composite foreign key directly to the mutable row is also unsuitable for retained capability history: advancing the current attempt would invalidate or block historical capability bindings.

Use two distinct records:

1. **Attempt head** — one mutable row per tenant/outbox, containing the current epoch pointer and current lifecycle summary used for serialization.
2. **Attempt epoch ledger** — one row per (organization_id, workspace_id, user_id, outbox_id, epoch) with immutable attempt identity (attempt_id, claim_token, owner_id/principal binding, original lease/fence snapshot, creation time). Lifecycle facts may be represented as append-only events or narrowly monotonic state fields; immutable identity columns must never be rewritten.

The capability ledger should reference the immutable epoch ledger using a composite foreign key over tenant, outbox, epoch, and attempt identity. A stale capability then remains historically well-formed but cannot authorize work because every recovery RPC also compares its epoch to the locked attempt head's current epoch.

Do not add a foreign key from retained capability rows to mutable attempt-head identity columns.

## Capability lifecycle

- Mint a cryptographically random, high-entropy token inside the trusted issuance RPC; persist only its SHA-256 digest. Return the raw token once and never log it.
- Bind digest to tenant, trusted worker principal, mission/task, outbox, execution request, immutable source epoch identity, original lease ID/fencing token, issue time, and expiry.
- TTL must be positive and no greater than five minutes.
- Enforce at most one unconsumed/unrevoked capability per dispatch. Before issuing a replacement, lock the dispatch head and revoke expired active capabilities in the same transaction; the partial unique index alone does not clear expired rows.
- Consumption must require expires_at > clock_timestamp() at the point of use, exact principal/session identity, exact tenant CONTROL grant, exact outbox/request binding, and exact current source epoch. Expired, revoked, consumed, cross-tenant, cross-principal, and stale-epoch capabilities fail closed.
- Capability consumption is irreversible. No reset, token replacement, or second use.

## Transaction boundaries

All mutating recovery RPCs must derive the worker identity from PostgreSQL session_user through the existing principal registry and CONTROL tenant grant. Caller-supplied principal/user IDs are selectors only.

### Issue recovery capability

1. Validate session principal and CONTROL tenant scope.
2. Discover immutable outbox selectors without locking the outbox first.
3. Lock in the established scheduler order: mission -> task -> original lease -> outbox -> execution request -> attempt head -> source epoch.
4. Revalidate mission/task status, immutable outbox lease/fence binding, approved founder-gated execution request, and current attempt head/epoch.
5. Permit issuance only when the source epoch is expired, has no committed provider-start intent, has no outcome, and no conflicting recovery is active.
6. Revoke expired active capabilities for this dispatch while holding the attempt-head serialization lock.
7. Insert digest-only capability bound to the exact immutable source epoch; return raw token once.
8. Commit before the replacement worker can call recovery.

If the outbox is DISPATCHED but no attempt epoch exists, do not synthesize an attempt and do not mint a capability. Return reconciliation-required.

### Recover / advance epoch

1. Validate session principal and tenant scope.
2. Discover immutable selectors; lock mission -> task -> original lease -> outbox -> request -> attempt head -> source epoch -> capability.
3. Verify token digest, expiry, active state, principal, tenant, full outbox/request binding, original lease/fence snapshot, and that source epoch is still the current head.
4. Verify source epoch has no provider-start intent and no outcome.
5. Atomically consume capability, append the next immutable epoch, and advance the attempt head to that epoch with the replacement worker principal. Do not mutate the original mission task lease or rewrite the immutable outbox lease/fence fields.
6. Return the new epoch fence only after transaction commit.

A concurrent recovery sees a consumed capability or changed head and loses. A stale source epoch cannot advance the head.

### Provider-start intent, heartbeat, outcome

- Each operation locks the same selector chain and verifies the exact current epoch plus replacement principal and CONTROL scope.
- Provider-start intent is a one-way barrier. Only a fresh committed result for the exact current epoch permits the external provider call.
- A timeout/lost acknowledgement from the provider-start RPC is unknown, not permission to retry the provider call. Reconcile.
- Heartbeats can extend only the current pre-start/recovered attempt within a bounded TTL; they cannot revive an old epoch.
- Outcome recording must be a dedicated recovery-aware transaction. It must not call the legacy lease-owner-bound outcome RPC, impersonate the old owner, or accept caller-supplied original lease authority.
- Outcome transaction must atomically update outbox, task, execution request, and mission aggregate with the canonical version predicates and state transitions. Any failed predicate rolls back all writes.
- After provider start, an expired worker, lost response, or crash is reconciliation-only; no automatic replay.

## Required PostgreSQL 17 regression matrix

Run against an empty disposable database after replaying the complete canonical migration chain and applying the reviewed attempt + capability candidates:

- First issuance succeeds; second concurrent issuance has one winner.
- Expired capability is revoked before replacement issuance; expired token cannot be consumed.
- Consumed/revoked capability cannot be reused or reset.
- Principal mismatch, tenant mismatch, revoked CONTROL grant, and wrong session_user fail closed.
- Source epoch mismatch, stale head, old claim token, old principal, and old original lease/fence fail closed.
- Two concurrent recovery transactions produce one epoch advance.
- Missing attempt epoch for a DISPATCHED outbox returns reconciliation-required and creates no attempt.
- Provider-start intent and recovery race has one serialized winner.
- Lost start-intent acknowledgement, post-start crash, and unknown provider result never call provider again.
- Duplicate/conflicting outcomes are rejected; outcome and all task/request/mission changes are atomic.
- Task/mission version conflict rolls back capability consumption and all lifecycle changes.
- RLS and ACL checks prove worker LOGIN has only intended RPC EXECUTE, no direct table CRUD, and RPC owner is not BYPASSRLS.
- Two-session tests prove lock order and fencing under actual concurrent transactions.

## Explicit non-goals

This supplement does not authorize hosted/staging SQL, paid Supabase branches, AWS provisioning, ECS worker activation, PR merge, or production deployment. It does not claim the recovery RPCs, worker loop, or Founder Dashboard reconciliation UI exist.
