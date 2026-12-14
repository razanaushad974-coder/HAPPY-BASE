# Transactional FILE grant RPC candidate — review notes

**Status:** executable design candidate committed on PR #8; not an approved production migration. It has not been applied to any Supabase project.

## Chosen database caller model

The candidate chooses a **user-scoped Supabase JWT** for the consume call:

- The public RPC accepts no requester, executor, or approver user-ID parameter.
- The function derives executor only from auth.uid().
- The durable private.execution_requests row supplies requester, immutable executor, task, mission, and tenant scope.
- The grant row supplies approver; the function locks and revalidates that approver's current organization and workspace memberships. The explicit FOUNDER/ADMIN approval role is evaluated from the organization membership; workspace role does not independently confer approval authority.
- The RPC is executable by authenticated only; anon, PUBLIC, and service_role are explicitly revoked.
- The function is SECURITY DEFINER with fixed search_path = pg_catalog; every application table/function reference is schema-qualified. It contains no dynamic SQL.

This means the production consume client must be a server-side, user-scoped Supabase client carrying the same verified executor JWT. A service-role client must not call this RPC, because auth.uid() would not establish the end-user executor. Do not add an executor-ID argument to make service-role calls work.

## Candidate files

- supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql
  - Full proposed private tenant, membership, execution request, grant, and audit tables.
  - One public transactional RPC.
  - Row lock order: organization → workspace → durable request → organization membership rows sorted by user UUID → executor and approver workspace membership rows sorted by user UUID → grant.
  - Role policy is explicit: FOUNDER grants require current organization role FOUNDER; ADMIN grants accept only FOUNDER or ADMIN. Workspace roles do not grant approval authority.
  - Consumption timestamp comes from clock_timestamp() once, and expiry is checked against that same timestamp and repeated in the UPDATE predicate.
  - Exact binding uses IS DISTINCT FROM so NULL caller values cannot turn a failed comparison into SQL NULL that accidentally passes an IF.
  - One audit row is inserted in the same transaction after the grant transition.
  - Database triggers require new grants to start PENDING, freeze all immutable binding/expiry fields, and allow only the documented decision/revocation/consumption state transitions. The service role has no direct UPDATE privilege on grant or audit rows.
  - Audit event privileges are append-only for service_role (SELECT/INSERT; no UPDATE/DELETE).

- scripts/security/postgres-file-grant-transaction-integration.sh
  - Runs the candidate against a disposable PostgreSQL database.
  - Stubs only auth.users and auth.uid() to emulate the Supabase database contract; it does not test the external JWT verifier or a live Supabase deployment.
  - Tests distinct requester/approver/executor, JWT executor mismatch, exact digest binding, expiry, replay, revoked/demoted approver, revoked executor, one audit event, concurrent single-winner consumption, revocation-first blocking, consume-first serialization, role-downgrade race, NULL target binding denial, and anon EXECUTE denial. The fixture seeds grants through PENDING → APPROVED so the insert/transition guards are exercised.

- .github/workflows/postgres-security-integration.yml
  - Runs the original fixture and this candidate-RPC integration script in an isolated PostgreSQL 17 service container.

## Important limitations / gates

1. This schema is a self-contained candidate, not reconciled with the final HAPPY tenant model. It proposes UUID tenant/workspace IDs and a particular table/column naming contract. The connected Supabase project was previously inspected read-only and had no HAPPY application tables or migrations. Do not apply this file to that project.
2. The local PostgreSQL harness stubs Supabase auth.uid() claim context. It tests database transaction behavior and function ACLs, not the JWT signature validation performed by Supabase Auth/PostgREST.
3. The legacy SupabaseNamedExecutorGrantStore still performs a conditional REST UPDATE and must not be used with this candidate's grant-table privilege model. A separate SupabaseTransactionalNamedExecutorGrantStore now invokes consume_file_mutation_approval_grant through a VerifiedExecutorUserScopedRpcClient; its contract test verifies the exact RPC argument allowlist, omission of caller-supplied principal IDs/time, false-result denial, and error fail-closed behavior. This is an adapter contract, not proof that a concrete production client carries the same verified executor JWT. The runtime composition root has not yet wired this adapter. Production integration must create the RPC client from the server-verified executor session and prove its JWT subject is auth.uid() inside PostgreSQL. Do not mix a service-role grant lookup with an assumed service-role consume identity.
4. Grant creation, approval, revocation, cancellation, and complete audit workflow are not implemented by this candidate. Membership revocation is expected to update the same locked membership row; all future tenant/membership writers must preserve the documented lock discipline.
5. A complete production migration requires explicit review of the schema, trigger/immutability rules, grants, RLS, role mapping, indexes, request lifecycle, RPC client, and migration-backed adapter tests.
6. FILE READ and FILE mutations remain default-deny. The authorizer is not wired into production composition.

## Safety boundary

No SQL has been executed against the connected Supabase project. No migration, schema, data, RLS policy, or production configuration was changed. No merge, production deployment, or main change was performed.

## Approver workspace membership revalidation (2026-12-14)
- Closed a transaction-boundary gap: the TypeScript named-executor verifier required active approver organization and workspace membership, but the PostgreSQL consume RPC previously rechecked only organization membership.
- The RPC now locks both executor and approver workspace membership rows in deterministic user-ID order and requires both to remain ACTIVE at the consume serialization point. The organization membership continues to be the source of the explicit FOUNDER/ADMIN role policy; workspace role does not grant approval authority.
- The disposable PostgreSQL integration fixture now seeds the approver workspace membership, rejects a revoked approver workspace membership, and tests workspace-membership revocation racing with grant consumption. Revocation-first must deny and produce no audit event.
- This is still a draft SQL candidate and disposable fixture only; no Supabase project was modified.


## Workspace-membership race and dependency checkpoint (2026-12-14)
- PostgreSQL RPC now locks and revalidates both executor and approver workspace membership rows in deterministic user-ID order. The organization membership remains the sole source for the explicit FOUNDER/ADMIN role mapping.
- Disposable PostgreSQL 17 integration passed on the updated SQL candidate, including revoked approver workspace membership and workspace-revocation-first race denial with no audit event (GitHub run `49334926937`).
- The initial security workflow found three transitive dependency advisories (cross-spawn critical, ws high, minimatch low). A non-forced `npm audit fix --package-lock-only` produced a lockfile with zero reported vulnerabilities; after `npm ci`, the complete TypeScript, ten security harnesses, ESLint, audit, and Next.js production build all passed (GitHub run `49334926878`).
- The exact lockfile produced by that successful run was committed to this feature branch as `8f80bc3b334ec7d493b9761b9c642c2cbaa1341c`. A subsequent exact-head validation run is required before recording the lockfile commit as fully verified.
- These checks use an isolated GitHub Actions PostgreSQL container and CI runner only. The SQL remains under `supabase/drafts/`; no connected Supabase project, hosted database, production deployment, merge, or `main` branch was changed.


## Transactional RPC adapter contract clarification (2026-12-14)
- The code contains two grant-store implementations: the legacy conditional REST UPDATE store and the new `SupabaseTransactionalNamedExecutorGrantStore`, which calls the atomic RPC via the narrow `VerifiedExecutorUserScopedRpcClient` interface.
- `src/tests/core/tenant/supabase-transactional-grant-rpc-store.test.ts` is included in `npm run test:security` and checks the exact argument set, rejects caller-provided requester/executor/approver IDs and timestamps, and denies false/error RPC responses.
- The new adapter is not yet wired into an authenticated runtime composition root. The client interface name is a contract, not cryptographic proof of JWT provenance. A production factory must derive it from the verified executor session and use the same JWT for PostgREST RPC so PostgreSQL `auth.uid()` matches the durable request executor.
- The older REST adapter remains for isolated contract compatibility only; do not use it against the candidate schema's locked-down grant privileges.
