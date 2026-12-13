# Model B audit: blockers in dispatch-attempt SQL candidate

Date: 2026-12-13
Scope: source-level review of `supabase/drafts/20261212_worker_dispatch_attempt_epoch_candidate.sql` against the Model B decision in PR #35, broker contract in PR #36, and canonical outcome RPC in migration `20261124123001_0017_worker_scheduler_rpcs.sql`.

Status: audit findings only. This document does not modify or apply SQL and is not PostgreSQL execution proof.

## Finding 1 — Recovery still requires the original live task lease

The candidate `happy_worker_claim_dispatch_attempt` locks the task lease and rejects unless the lease ID and fencing token equal the immutable outbox binding, lease owner equals caller-supplied `p_owner_id`, and lease expiry is later than database time.

The provider-start-intent and heartbeat RPCs repeat the original owner and unexpired-lease checks. This is incompatible with process-restart recovery: the replacement worker is not the original owner, and the original task lease may have expired precisely because the process died. Model B must authenticate the replacement via an independent recovery capability and registered trusted principal while preserving the original lease/outbox columns unchanged. It must not require the original lease to remain live or impersonate its owner.

## Finding 2 — Outcome RPC delegates to legacy owner-bound outcome

The candidate `happy_worker_record_dispatch_attempt_outcome` calls `private.happy_worker_record_dispatch_outcome(...)` with the original lease ID, owner and fencing token before checking the attempt fence. The canonical function independently validates that the current lease owner/fence still matches those values. A replacement worker cannot safely satisfy this check after lease expiry/transfer without impersonation. Model B requires a separate recovery-aware outcome transaction that validates the one-time recovery capability and atomically reproduces task, outbox, request and mission transitions. It must not call the legacy owner-bound outcome RPC.

## Finding 3 — Missing attempt row is silently initialized

The candidate claim RPC inserts epoch 1 when no attempt row exists. That may be suitable for first-time attempt initialization, but it is not proof of a recoverable pre-start attempt during process-restart recovery. Recovery discovery must distinguish first dispatch initialization from recovery. Under the fail-closed Model B contract, a DISPATCHED outbox with no attempt row is reconciliation-only/ineligible unless a separately proven pre-start state exists.

## Finding 4 — No independent capability authority exists in this candidate

The candidate has no recovery-capability table, token digest, capability expiry/revocation/consumption state, or binding to replacement worker principal, tenant, mission, task, execution request, outbox, attempt ID, epoch and claim token. Its owner/fence tuple remains the authority. Model B requires a database-issued high-entropy one-time token, digest-only persistence, exact principal/tenant/attempt binding, database-time expiry, revocation/supersession, and atomic consumption by the recovery outcome transaction.

## Finding 5 — No bounded recovery discovery operation

The candidate implements the ordinary attempt claim and four existing attempt operations, but not a dedicated bounded selector for already-DISPATCHED outbox rows requiring process-restart recovery. The ordinary PENDING selector must remain unchanged. A new recovery selector must be bounded server-side, tenant/principal scoped, and return only immutable selectors/state; it must never itself authorize provider invocation.

## Required implementation split

Do not patch the existing owner-bound attempt RPCs in place and assume they become Model B. Preserve them for their current same-process contract. Add a distinct recovery surface:
1. bounded `happy_worker_list_recoverable_dispatches`;
2. `happy_worker_recover_dispatch_attempt` issuing a one-time capability for an expired, provably pre-start attempt;
3. `happy_worker_mark_recovered_provider_start_intent`;
4. `happy_worker_heartbeat_recovered_dispatch_attempt`;
5. `happy_worker_record_recovered_dispatch_outcome` with its own atomic transaction.

The recovery claim must not alter original task lease/outbox lease bindings. Provider-start intent or unknown/lost acknowledgement is reconciliation-only and never permits an automatic second provider call. Recovery outcome must preserve canonical task/request/mission state transitions and optimistic version checks, with a globally consistent lock order and rollback of capability consumption on any conflict.

## Acceptance evidence still required

- Clean PostgreSQL 17 replay of the entire canonical migration chain plus the candidate recovery migration.
- Two-session races for recovery claim vs claim, claim vs provider-start, stale epoch, and outcome vs state/version change.
- Capability expiry, revocation, consumption, principal mismatch and tenant mismatch tests.
- Crash/lost-response tests proving no provider invocation after uncertain start intent.
- Exact worker EXECUTE allowlist and zero direct table CRUD; prove the actual DB session principal is the dedicated worker LOGIN.
- Exact-head CI and runtime integration tests.

No hosted staging/production writes, no ECS activation, and no production deployment are part of this audit.
