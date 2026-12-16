# FILE execution composition — lifecycle and production readiness

**Status:** PR #54 adds request-scoped authorization composition and cross-language digest V2. FILE mutations remain unavailable unless a tenant-isolated workspace provider and the remaining canonical lifecycle/route controls are supplied. This is not production acceptance.

## What PR #54 composes

The factory uses one request-scoped Supabase client created by trusted server code. It verifies the session with `auth.getUser()`, loads the durable execution request assigned to that session, resolves canonical organization/workspace membership, and composes the named-executor verifier with authenticated grant lookup, persisted approver membership, and the atomic consume RPC.

The approval role policy is server-owned:
- `FOUNDER` grants require organization role `FOUNDER`.
- `ADMIN` grants accept organization role `FOUNDER` or `ADMIN`.
- Workspace role proves membership only; it never elevates approval authority.

No service-role client or caller-supplied principal identity is accepted. The same request-scoped user client is passed to every authenticated RPC, including `consume_file_mutation_approval_grant`, so the database can derive the executor from `auth.uid()`.

The factory deliberately does not inject a FILE READ authorizer. READ and mutations remain denied unless their separate server-owned policies are composed.

## Verification completed on PR #54 head c91d523

The exact head `c91d5230bb97511035f20c528a19baa20a36e902` passed all three relevant GitHub Actions workflows:

- HAPPY CI run `49730425849`: lint, TypeScript, security/contract tests, and production build — SUCCESS.
- PostgreSQL security integration run `49730425932`: PostgreSQL 17 FILE digest V2 ASCII and multilingual parity; authorization/concurrency; transactional FILE grant RPC; authenticated execution-request/approval; dedicated worker-principal registry; and invocation-ledger checks — SUCCESS.
- AWS worker container validation run `49730425805`: image build without publishing, non-root runtime, and entrypoint validation — SUCCESS.

The PostgreSQL parity fixture proves the digest serializer's test vectors in PostgreSQL 17. It does not by itself prove that a canonical durable execution-request row persists the full operation envelope or that grant creation binds that row to the digest.

## Why the grant lifecycle is not fully wired yet

The draft `supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql` is a self-contained schema proposal, not a canonical migration. It defines a minimal `private.execution_requests` table with request/task/mission/principal/tenant/status fields, but it does not persist the complete operation envelope needed to prove that a pending grant is tied to the exact durable request input (capability, action, normalized path(s), target reference and content digest).

The current authenticated execution-request runtime is richer: it stores approval status, risk, required role, input and digests, and allows lifecycle states such as `WAITING_APPROVAL`, `READY`, `RUNNING`, `COMPLETED`, `FAILED`, `BLOCKED` and `NOT_YET_CONNECTED`. The draft consume candidate's request table and status constraint do not match that runtime contract. Treating the draft as canonical or adding a grant-creation RPC against its minimal row would permit a mismatch between an approved execution request and the exact FILE operation being authorized.

There is also a lifecycle distinction:
- `decide_authenticated_execution_request` approves/rejects the durable execution request.
- `consume_file_mutation_approval_grant` consumes a distinct, exact FILE mutation grant.
- A generic request approval is not itself a FILE mutation grant and must never be used as a substitute.

## Required canonical grant lifecycle contract

Before enabling grant creation or approval, reconcile the draft schema with the actual durable request table and add migration-backed RPCs with these properties:

1. **Create pending grant:** derive requester/executor from the persisted request and verified JWT; accept no principal IDs from the caller. Bind the grant to the exact request/task/mission, tenant, FILE target, operation, normalized source/destination, and canonical digest of the complete mutation envelope. Reject if the persisted request is not approved/READY for execution or if any envelope field differs.
2. **Approve/reject:** derive approver only from `auth.uid()`; lock the organization, workspace, request, membership rows and grant in a documented global order; require active organization/workspace membership and explicit organization-level FOUNDER/ADMIN role; prohibit requester or executor self-approval; atomically transition only PENDING grants and append immutable decision audit events.
3. **Revoke/cancel:** authorize the original requester or currently authorized approver according to an explicit policy; serialize with consumption; never mutate immutable bindings; append an audit event.
4. **Consume:** retain the existing atomic one-time consume transaction and directly assert that approver and executor are distinct. Use the database clock, exact immutable bindings, membership/role checks, one-winner semantics and same-transaction audit event.
5. **Test the canonical schema:** run migration-created tables and RPCs under PostgreSQL 17 and real Supabase Auth/PostgREST JWT integration; test mismatch, replay, expiry, cross-tenant, role downgrade/revocation races, concurrent approve/revoke/consume and audit completeness.

## Current safety state

- PostgreSQL 17 digest parity and the existing transactional/authenticated integration suites pass in CI on the recorded head.
- No complete canonical grant creation/approval/rejection/revocation lifecycle has been promoted to a canonical migration.
- No hosted Supabase migration or data write has been performed.
- No FILE workspace storage provider is configured in the composition.
- No authenticated API route or worker dispatch path is wired to this factory.
- No FILE READ policy is supplied.
- The durable execution-request creation path currently derives requester and executor as the same `auth.uid()` (self-execution v1); delegated execution requires a separately reviewed trusted-principal policy.
- Do not enable FILE execution, merge this draft, or deploy until schema reconciliation, lifecycle RPCs, provider, route/worker wiring, FILE READ policy and exact-head security tests pass.

## Canonical digest protocol

See `docs/security/file-mutation-digest-v2.md` for the V2 wire contract and golden vectors. The PostgreSQL 17/pgcrypto parity fixture is now executed by the PostgreSQL security CI workflow and passed on the exact head above. Grant creation must still compute/validate the digest from the persisted canonical operation envelope inside the same database transaction that creates the pending grant; the fixture alone does not provide that binding.
