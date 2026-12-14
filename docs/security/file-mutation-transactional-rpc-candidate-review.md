# Transactional FILE grant RPC candidate — review notes

**Status:** executable design candidate committed on PR #8; not an approved production migration. It has not been applied to any Supabase project.

## Chosen database caller model

The candidate chooses a **user-scoped Supabase JWT** for the consume call:

- The public RPC accepts no requester, executor, or approver user-ID parameter.
- The function derives executor only from auth.uid().
- The durable private.execution_requests row supplies requester, immutable executor, task, mission, and tenant scope.
- The grant row supplies approver; the function locks and revalidates that approver's current organization membership and explicit role.
- The RPC is executable by authenticated only; anon, PUBLIC, and service_role are explicitly revoked.
- The function is SECURITY DEFINER with fixed search_path = pg_catalog; every application table/function reference is schema-qualified. It contains no dynamic SQL.

This means the production consume client must be a server-side, user-scoped Supabase client carrying the same verified executor JWT. A service-role client must not call this RPC, because auth.uid() would not establish the end-user executor. Do not add an executor-ID argument to make service-role calls work.

## Candidate files

- supabase/drafts/20261119_file_mutation_atomic_consume_candidate.sql
  - Full proposed private tenant, membership, execution request, grant, and audit tables.
  - One public transactional RPC.
  - Row lock order: organization → workspace → durable request → organization membership rows sorted by user UUID → executor workspace membership → grant.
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
3. The existing SupabaseNamedExecutorGrantStore still performs a conditional REST UPDATE and is not switched to this RPC. A production adapter must use a user-scoped client for the RPC and must prove that its JWT subject matches the current server session. Do not mix a service-role grant lookup with an assumed service-role consume identity.
4. Grant creation, approval, revocation, cancellation, and complete audit workflow are not implemented by this candidate. Membership revocation is expected to update the same locked membership row; all future tenant/membership writers must preserve the documented lock discipline.
5. A complete production migration requires explicit review of the schema, trigger/immutability rules, grants, RLS, role mapping, indexes, request lifecycle, RPC client, and migration-backed adapter tests.
6. FILE READ and FILE mutations remain default-deny. The authorizer is not wired into production composition.

## Safety boundary

No SQL has been executed against the connected Supabase project. No migration, schema, data, RLS policy, or production configuration was changed. No merge, production deployment, or main change was performed.

## Follow-up hardening — approver workspace membership (2026-11-19)

The first candidate validated the approver's active organization membership and organization-level FOUNDER/ADMIN role, but did not require the approver to remain a member of the exact workspace. The TypeScript `SupabasePersistedApproverMembershipProvider` resolves both organization and workspace membership, so the SQL candidate had a policy mismatch.

The design is now made consistent:

- The approver must have an ACTIVE organization membership in the exact organization.
- The approver must also have an ACTIVE workspace membership in the exact organization/workspace.
- Approval authority still comes only from the explicit **organization role** allowlist: FOUNDER grants require FOUNDER; ADMIN grants accept FOUNDER or ADMIN. A workspace role never grants organization approval authority.
- Executor and approver workspace-membership rows are locked in deterministic user-ID order, matching the documented lock discipline for membership revocation/demotion.
- The disposable PostgreSQL integration harness now seeds both workspace memberships and verifies that a revoked approver workspace membership denies consumption.

This closes the scope-membership mismatch; it does not establish production integration. The candidate remains design-only, the test uses disposable PostgreSQL with a stubbed `auth.uid()`, and no live Supabase schema or data was changed.


## Request-scoped runtime composition — 2026-12-14
- Added `src/core/tenant/request-scoped-supabase-file-mutation-authorizer.ts`.
- The composition creates one fresh Supabase SSR client per authorization attempt and uses that same cookie/JWT-bound client for `auth.getUser()`, durable execution-request lookup, active tenant membership, authenticated grant lookup, approver membership lookup, and the atomic consume RPC.
- No service-role client, private-schema table reader, caller-supplied requester/executor/approver ID, or cross-request client cache is used by this composition.
- Role mapping is explicit and matches the draft SQL policy: FOUNDER grants require organization role FOUNDER; ADMIN grants accept organization role FOUNDER or ADMIN. Workspace membership remains independently required to be active by the membership/approver RPCs.
- Added `request-scoped-supabase-file-mutation-authorizer.test.ts` to `npm run test:security`; it verifies infrastructure failure, invalid session, and missing durable request all deny, and that no tenant/grant RPC runs before auth verification.
- This is now a concrete request-scoped authorizer composition, but it is not yet injected into the orchestration engine's `FileExecutionAdapter`; the adapter also still requires a separately provisioned tenant workspace executor and READ authorizer. The SQL dependencies remain draft candidates and have not been applied to hosted Supabase.


## End-to-end grant issuance and digest binding — 2026-12-14
- The prior FILE authorization chain had a missing issuance path: the execution-request founder decision changed the request to READY but did not create a row in `private.file_mutation_approval_grants`. A lookup/consume adapter alone could never authorize a real FILE mutation.
- The draft `decide_authenticated_execution_request` RPC now validates the exact FILE mutation envelope and atomically creates a PENDING grant, transitions it to APPROVED, and records the founder decision in the same transaction. Invalid operation/path/target/digest returns false before the request is approved; transaction failure rolls back both request decision and grant.
- The grant's `input_digest` is now the immutable SHA-256 digest computed by PostgreSQL for the full persisted execution-request input. TypeScript no longer invents a second envelope hash. The named-executor context carries this durable digest, verifies the operation passed to the authorizer is the same operation extracted from the persisted input, and binds grant lookup/consume to it.
- The grant lookup RPC requires `grant.input_digest = execution_request.input_digest`; the consume RPC independently rechecks the same equality while locking the request. A unique index allows only one FILE grant per execution request.
- PostgreSQL integration now checks founder approval creates exactly one APPROVED grant with the exact request digest and approver identity; READ requests do not create mutation grants; replay is denied.
- These changes remain draft SQL and isolated CI integration. They have not been applied to hosted staging because the original candidate creates canonical tables that already exist in staging and still needs a schema-compatible migration plus dedicated function-owner privilege review.


## Atomic FILE grant issuance and dedicated owner hardening — 2026-12-14
- The founder's authenticated execution-request decision now mints the FILE mutation grant inside the same PostgreSQL transaction. It validates action, FILE target, relative source/destination paths, digest, and required role before changing request state. Invalid paths leave the request in WAITING_APPROVAL and create no grant.
- Only one grant may exist per execution request. The grant stores the database-computed immutable `execution_requests.input_digest`; lookup and consume independently compare it to the durable request row.
- The full isolated PostgreSQL harness now covers approval → grant creation → executor-only grant discovery → persisted approver membership/role → one-time consume → replay denial. It also covers rejected requests, READ requests, path traversal, and service-role denial from grant creation.
- The consume RPC is owned by a dedicated `NOLOGIN NOBYPASSRLS` role with SELECT plus column-limited row-lock privileges, only `status/consumed_at` updates on grants, and INSERT on append-only events. It cannot rewrite membership/request status, insert grants, delete grants/events, or invoke as anon/service_role. The immutable grant trigger is invoker-only.
- The authenticated lookup RPC owner has SELECT-only table rights; temporary CREATE on public is revoked immediately after function ownership transfer.
- The original SQL candidates still create canonical core tables and therefore cannot be applied verbatim to the current hosted staging schema. A staging-specific additive migration is still required, and the complete file-grant approval chain must pass the exact-head CI before any staging DDL.


## Staging-compatible additive migration candidate — 2026-12-14
- Added `supabase/drafts/20261214_staging_file_mutation_grants_additive_candidate.sql`. Unlike the earlier disposable-schema candidate, it does not recreate canonical tenant or execution-request tables. It preflights the existing staging schema and extends only the FILE grant tables, policies, owner roles, and RPCs.
- It reuses the existing `happy_execution_request_decision_rpc_owner` (already NOLOGIN/NOBYPASSRLS in staging), adds only the FILE grant privileges/policies, and narrows its row-lock privileges on organization/workspace/membership tables to `UPDATE(created_at)`.
- New lookup and consume RPC owners are NOLOGIN/NOBYPASSRLS with explicit SELECT/lock/update/insert RLS policies. They do not bypass RLS and service_role receives no direct grant-table privileges.
- The additive candidate is now part of isolated PostgreSQL CI and is applied after the disposable canonical fixture, followed by end-to-end approval → lookup → approver membership → consume → replay tests. It has **not** been applied to hosted staging yet.
