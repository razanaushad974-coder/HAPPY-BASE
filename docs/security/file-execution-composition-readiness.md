# FILE execution composition — lifecycle and production readiness

**Status:** request-scoped authorization composition added in PR #54; FILE mutations remain unavailable unless an explicit tenant-isolated workspace provider is supplied. This is not production acceptance.

## What PR #54 composes

The factory uses one request-scoped Supabase client created by trusted server code. It verifies the session with `auth.getUser()`, loads the durable execution request assigned to that session, resolves canonical organization/workspace membership, and then composes the named-executor verifier with authenticated grant lookup, persisted approver membership, and the atomic consume RPC.

The approval role policy is server-owned:
- `FOUNDER` grants require organization role `FOUNDER`.
- `ADMIN` grants accept organization role `FOUNDER` or `ADMIN`.
- Workspace role proves membership only; it never elevates approval authority.

No service-role client or caller-supplied principal identity is accepted. The same request-scoped user client is passed to every authenticated RPC, including `consume_file_mutation_approval_grant`, so the database can derive the executor from `auth.uid()`.

The factory deliberately does not inject a FILE READ authorizer. READ and mutations remain denied unless their separate server-owned policies are composed.

## Why the grant lifecycle is not wired yet

The current draft `supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql` is a self-contained schema proposal, not a canonical migration. It defines a minimal `private.execution_requests` table with request/task/mission/principal/tenant/status fields, but it does not persist the complete operation envelope needed to prove that a pending grant is tied to the exact durable request input (capability, action, normalized path(s), target reference and content digest).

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
4. **Consume:** retain the existing atomic one-time consume transaction and add/retain a direct database assertion that approver and executor are distinct. Use the database clock, exact immutable bindings, membership/role checks, one-winner semantics and same-transaction audit event.
5. **Test the canonical schema:** run migration-created tables and RPCs under PostgreSQL 17 and real Supabase Auth/PostgREST JWT integration; test mismatch, replay, expiry, cross-tenant, role downgrade/revocation races, concurrent approve/revoke/consume and audit completeness.

## Current safety state

- No grant creation/approval/revocation RPC has been promoted to a canonical migration.
- No hosted Supabase migration or data write has been performed.
- No FILE workspace storage provider is configured in the composition.
- No API route or worker dispatch path is wired to this factory.
- No FILE READ policy is supplied.
- Do not enable FILE execution, merge this draft, or deploy until the schema reconciliation, lifecycle RPCs, provider, route/worker wiring and exact-head security tests pass.

## Canonical digest protocol added in this branch

The TypeScript FILE operation digest now uses the versioned, cross-language
V2 serializer documented in `docs/security/file-mutation-digest-v2.md`.
It uses an explicit field order, UTF-8 byte lengths, distinct null/empty
encodings, LF delimiters, and a SHA-256 golden vector. This avoids the
previous JSON serialization ambiguity between JavaScript and PostgreSQL.

This is a protocol definition plus TypeScript golden-vector coverage only.
PostgreSQL 17 parity is still a required gate: implement the equivalent
database serializer with `octet_length(convert_to(value, 'UTF8'))`, prove the
same golden digest through pgcrypto, and add a multilingual vector before
building canonical grant lifecycle RPCs. Do not use the standalone candidate
schema as the lifecycle foundation.
