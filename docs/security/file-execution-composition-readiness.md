# FILE execution composition — lifecycle and production readiness

**Status: validated local security candidate; execution remains NOT CONNECTED.** This document supersedes the older PR #54 checkpoint below. Passing local PostgreSQL/Supabase tests validates the candidate contracts; it does not authorize hosted migration, FILE execution, worker activation, or production deployment.

## Current implementation

### Request-scoped authorization composition

The request-scoped factory in `src/core/execution/supabase-file-execution-composition.ts`:

- verifies the current user through Supabase Auth;
- resolves the immutable execution request assigned to that user;
- validates the exact canonical organization/workspace membership;
- uses the same user-JWT client for grant lookup, persisted approver membership, and atomic one-shot consume;
- requires an explicitly supplied tenant-isolated persistent workspace provider;
- rejects FILE READ before provisioning or grant lookup because no path-scoped read authorizer is composed.

The role policy is server-owned: FOUNDER grants require organization-level FOUNDER; ADMIN grants accept organization-level FOUNDER or ADMIN. Workspace role proves membership only and never elevates approval authority.

### Durable FILE grant lifecycle candidate

`supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql` is a design-only candidate against the existing canonical `private.execution_requests` envelope. It defines grant/event persistence, strict persisted-operation parsing, V2 operation digest binding, a dedicated NOLOGIN/NOINHERIT/NOBYPASSRLS RPC owner, tenant-scoped RLS, and authenticated RPCs for:

- create-or-get pending grant;
- founder approve/reject;
- executor/approver revoke;
- exact executor-bound lookup;
- current approver-membership lookup;
- atomic one-shot consume;
- bounded founder pending inbox.

The grant is distinct from generic execution-request approval. A request approval does not itself authorize a FILE mutation. The candidate is intentionally still under `supabase/drafts/`; it is **not migration 0033**, is not part of the ordered migration chain, and is not deployable.

### Authenticated application routes

The application has authenticated routes for grant creation, pending inbox, approve/reject, and revoke. They use the request-scoped Supabase user session, reject caller-supplied actor IDs, validate bounded input and origin/content type, return private/no-store responses, and explicitly report `dispatch: NOT_DISPATCHED`.

The founder dashboard inbox clears tenant-specific state on scope changes and prevents stale asynchronous responses or decisions from updating a newly selected tenant.

### Worker boundary

The current AWS/Vercel worker execution engine is deliberately AI-only. It does not execute FILE operations. The FILE approval routes do not enqueue work. Do not expand the worker capability allowlist or dispatch FILE work until a trusted worker-side authorization contract exists that can prove the persisted grant, current approver authority, executor identity, exact operation digest, tenant binding, and one-time consumption in a single safe execution protocol.

## Exact-head validation — 2026-12-18

Branch head: `f1b555b02b66ebaa3ba0a1c8f2ca5820f79b03f9`.

All four required workflows completed successfully on this exact head:

| Workflow | Run | Result |
|---|---:|---|
| HAPPY CI — lint, TypeScript, security/contract tests, production build | `50277321646` | PASS |
| PostgreSQL security integration — canonical PG17 prerequisites and lifecycle/concurrency suites | `50277321653` | PASS |
| Clean local Supabase migration/security-extension replay | `50277321766` | PASS |
| AWS worker container validation — build only, no publish | `50277321716` | PASS |

The local Supabase replay started a disposable stack, replayed the committed 32-migration candidate chain from an empty local database, applied the FILE lifecycle draft only to that disposable local database, verified the dedicated worker LOGIN and tenant-persistence RPCs, and passed real Supabase Auth/PostgREST JWT checks.

The JWT integration exercised requester and distinct founder identities across execution-request approval and FILE grant create/retry/approve/lookup/consume/replay-denial/revoke. It also verified live approver-membership revocation, tenant/workspace and row-owner boundaries, authenticated mission graph RPCs, founder mission approval, and the draft-only Model B recovery checks. The PostgreSQL 17 integration additionally passed concurrent one-winner grant consumption, revoke-vs-consume serialization, membership/role downgrade, organization suspension, and request-cancellation race checks.

These are disposable local test results. The migration chain itself is still a staging candidate and has not been applied to a hosted Supabase project.

## Remaining release gates

1. **Canonical migration promotion:** independent review of the full prerequisite chain and FILE lifecycle candidate is still required before authoring/accepting migration 0033. Preserve the candidate under `supabase/drafts/` until that review is complete.
2. **Persistent workspace provider:** no production-ready tenant-isolated persistent storage provider is configured. A provider must prove exact user/org/workspace binding, durable persistence, path confinement, quotas, lifecycle/retention, and safe concurrency.
3. **Worker authorization and dispatch:** no authenticated API route dispatches FILE operations and the current worker is AI-only. A trusted worker-side grant validation/consumption protocol and end-to-end dispatch/outcome path are required.
4. **Storage execution and evidence:** no production FILE storage operation or durable evidence persistence is connected to the approval lifecycle.
5. **FILE READ:** remains fail-closed until a separate server-owned path-scoped read authorizer is implemented and tested. A target reference or mutation grant is not read authority.
6. **Delegation:** execution-request creation v1 derives requester and executor from the same `auth.uid()`. Delegated execution requires a separately reviewed trusted-principal policy; do not infer a worker or delegate from caller-supplied IDs.
7. **End-to-end release test:** prove request → founder approval → FILE grant → trusted worker → tenant storage operation → verification/evidence, including cancellation, revocation, replay, retries, and concurrency.


## Latest pull-request validation — 2026-12-18

Current PR #55 source head: `3e6db3400b69988d0ea0b0b7f950523b7e9981de`. GitHub associated the following completed pull-request validation runs with this source head (the Actions run `head_sha` is the PR merge-ref commit `0020ca961f20a189c982551b444d95629dda37c6`):

| Workflow | Run | Result |
|---|---:|---|
| HAPPY CI — lint, TypeScript, security contracts, production build | `50277832404` | PASS |
| PostgreSQL security integration — both jobs | `50277832391` | PASS |
| Clean local Supabase migration/security-extension replay | `50277832480` | PASS |
| AWS worker container build validation — build only, no publish | `50277832395` | PASS |

All four runs completed successfully; each run's associated pull-request metadata identifies source head `3e6db3400b69988d0ea0b0b7f950523b7e9981de`. This validates the PR candidate and its merge-ref against the current base. It does not promote the draft SQL, enable FILE dispatch, or authorize hosted deployment.

## Safety and deployment status

- The FILE lifecycle candidate has passed disposable PostgreSQL 17 and real local Supabase Auth/PostgREST JWT validation.
- The candidate remains design-only and is not migration 0033.
- FILE READ and WRITE execution remain unavailable in the production application.
- No hosted Supabase migration/write, AWS provisioning, worker activation, production deployment, or PR merge was performed.
- PR #55 remains an open draft. Passing CI does not constitute merge or production approval.

## Canonical digest protocol

See `docs/security/file-mutation-digest-v2.md` for the V2 wire format and golden vectors. The PostgreSQL 17 fixture verifies TypeScript/PostgreSQL digest parity, and the canonical lifecycle fixture binds the digest to the persisted request operation. The general execution-request `input_digest` remains distinct from the FILE-specific `operation_digest`.
