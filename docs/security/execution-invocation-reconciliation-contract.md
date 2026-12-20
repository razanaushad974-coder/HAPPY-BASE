# Execution invocation recovery and reconciliation contract

**Status: DESIGN CONTRACT ONLY.** This document defines safe recovery semantics for a worker that may have crashed after initiating an external side effect. It does not authorize provider calls, worker activation, SQL migration, hosted database changes, retries, or deployment.

## 1. Problem statement

A database transaction cannot atomically commit both a PostgreSQL state change and an external provider side effect. A worker can therefore:

1. acquire a durable invocation claim;
2. send a request to an external provider;
3. cause the provider to perform the operation;
4. crash before recording the provider response in PostgreSQL.

The database then retains `IN_PROGRESS`, but the external effect may already exist. Treating lease expiry, worker disappearance, timeout, or a missing local response as proof of non-execution can duplicate the side effect.

The invocation ledger is not a second queue. The dispatch outbox controls delivery; the invocation ledger fences one provider invocation for one immutable outbox payload.

## 2. Current safe behavior

The current design intentionally keeps an invocation in `IN_PROGRESS` after an ambiguous crash. A VERIFY-capability principal can look up the immutable invocation binding and observe `IN_PROGRESS`; it cannot claim, complete, or replay the CONTROL invocation. A CONTROL principal cannot use the VERIFY lookup RPC unless separately granted VERIFY.

This is deliberately incomplete recovery, but it is safer than automatic replay. Do not add lease-based reclamation to the existing claim function.

## 3. Provider adapter contract

A provider adapter may participate in automated reconciliation only if its provider documents the relevant guarantees and the adapter can prove them for the exact operation.

The adapter contract must expose:

- a stable provider idempotency key derived from the durable invocation identity, not a new random key per retry;
- the exact immutable request payload and its digest;
- the provider account/project/region/environment identity;
- a provider operation/request identifier, if one exists;
- an authenticated, read-only lookup by provider request ID or idempotency key;
- the provider's consistency and retention guarantees for that lookup;
- a normalized result with provider evidence and an observation timestamp.

The lookup must be tenant-bound and must never accept an arbitrary provider account, endpoint, or credential selector from the user-controlled execution payload.

If the provider has no authoritative lookup API and no documented idempotency guarantee, automated reconciliation is unsupported. Keep the invocation ambiguous and require an explicit human resolution path; do not infer success or failure from local worker logs alone.

## 4. Normalized reconciliation outcomes

| Provider observation | Durable interpretation | Retry policy |
| --- | --- | --- |
| `SUCCEEDED` / authoritative acknowledgement | Side effect is confirmed. Record provider evidence and reconcile the mission/task outcome. | Never invoke again. |
| `FAILED_NO_EFFECT` / authoritative terminal rejection | Provider guarantees no side effect occurred. Record terminal failure evidence. | A new attempt may be considered only through a separately authorized attempt policy. |
| `PENDING` / `PROCESSING` | Provider may still perform the side effect. | No retry. Poll only within bounded provider-specific limits. |
| `NOT_FOUND` | Not proof of non-execution unless the provider guarantees strongly consistent lookup after request acceptance and the retention window covers the invocation. | Remain ambiguous by default. |
| `UNKNOWN`, timeout, rate limit, authentication failure, malformed response | No authoritative conclusion. | No retry of the side effect. Retry only the read-only lookup within bounded limits. |
| Conflicting provider identity, idempotency key, payload digest, or operation ID | Evidence does not bind to this invocation. | Fail closed; do not mutate the invocation. |

A provider's HTTP status code by itself is not an authoritative normalized outcome. The adapter must validate the provider response schema, account identity, request identity, payload binding, and documented semantics.

## 5. Required durable evidence

A future canonical reconciliation extension must persist an append-only observation record containing at least:

- invocation primary key and immutable outbox binding;
- tenant scope and worker principal identity;
- provider name and provider account/environment identity;
- provider request/operation ID and stable idempotency key;
- original payload digest and provider-observed payload digest when available;
- normalized provider state and raw-response digest (not secrets or credentials);
- observation timestamp, adapter version, and provider API/version;
- evidence classification and reason code;
- reconciliation actor/principal and a correlation ID.

Do not overwrite the original claim or erase the fact that the invocation was once ambiguous. Preserve the original `IN_PROGRESS` claim as history and append reconciliation evidence as a separate record.

A trusted VERIFY principal may submit a candidate observation, but the database must not trust caller-supplied `SUCCEEDED` or `FAILED_NO_EFFECT` labels by themselves. The verifier must be registered, enabled, tenant-granted, and authorized for the provider/account. A trusted server-side verifier must fetch and validate provider evidence before the database accepts a normalized observation.

## 6. State transition and retry rules

The current invocation table supports `IN_PROGRESS -> COMPLETED` only. Do not widen that transition or overload `COMPLETED` to mean "reconciled" until a separately reviewed schema and state machine exists.

A future design should separate:

- **Invocation state:** whether a provider invocation was acquired and whether a terminal provider response was durably recorded.
- **Reconciliation state:** whether an ambiguous invocation has been authoritatively resolved, remains pending, or requires human intervention.
- **Execution outcome:** whether the mission/task's intended effect is verified, failed, or still unknown.

A new attempt must have an explicit attempt identity and append-only history. It may reuse the same provider idempotency key only when the provider guarantees deduplication for the same key and byte-identical payload. It must never silently reuse a consumed approval grant or mutate the original invocation binding. If the provider cannot guarantee deduplication, a new side-effect attempt requires an explicit policy decision and, where applicable, a new approval.

A `NOT_FOUND` lookup result is insufficient to authorize a retry unless the provider's documented consistency and retention contract proves the original request could not have been accepted. Expired provider lookup retention makes the invocation permanently ambiguous, not safe to replay.

## 7. Concurrency and authorization

- Serialize reconciliation decisions per invocation using a database row lock or an equivalent compare-and-swap version.
- Verify the immutable tenant, outbox, idempotency, payload-digest, provider, and provider-account binding on every observation.
- Only a trusted VERIFY-capability principal may request provider reconciliation; it must not receive CONTROL claim/complete privileges.
- A verifier must not directly update invocation rows or dispatch-outbox state.
- A separate narrow SECURITY DEFINER RPC may append a validated reconciliation observation after trusted server-side verification. It must be owned by a NOLOGIN, NOINHERIT, NOBYPASSRLS role with exact grants and FORCE RLS.
- No PUBLIC, anon, authenticated, service_role, or worker LOGIN receives direct ledger-table access.
- A reconciliation observation must be idempotent by invocation + provider observation identity; conflicting duplicates fail closed.
- Reconciliation must not implicitly requeue the outbox or dispatch another worker.

## 8. Required tests before implementation is accepted

The disposable PostgreSQL 17 and provider-contract test suites must cover:

1. crash before provider submission;
2. crash after submission but before response;
3. provider accepted/pending, then later succeeded;
4. authoritative terminal rejection with no side effect;
5. eventually consistent `NOT_FOUND` followed by a late provider acknowledgement;
6. lookup retention expiry;
7. mismatched provider account, request ID, idempotency key, and payload digest;
8. duplicate and conflicting observations under concurrent verifier sessions;
9. disabled/revoked verifier and tenant-grant revocation races;
10. VERIFY cannot claim, complete, update, delete, or dispatch;
11. CONTROL cannot call VERIFY-only reconciliation unless explicitly dual-authorized;
12. no automatic dispatch/retry after an ambiguous result;
13. exact same-key/same-payload provider deduplication where the provider supports it;
14. a new attempt requires a new attempt identity and the documented approval policy;
15. mission/task outcome remains unverified until independent evidence satisfies its persisted verification criteria.

Provider simulators must model eventual consistency and late acknowledgements; a mock that returns an immediate `NOT_FOUND` is insufficient.

## 9. Release gate

Until the provider adapter, trusted verifier identity, append-only evidence schema, narrow reconciliation RPC, exact PostgreSQL/JWT tests, and mission/task evidence reconciliation are implemented and reviewed:

- leave crashed invocations in `IN_PROGRESS`;
- expose them to VERIFY-only lookup for investigation;
- do not automatically reclaim, replay, or mark them successful/failed;
- do not dispatch a replacement attempt;
- keep FILE, BROWSER, SHELL, CODE, API, DATABASE, DEPLOYMENT, PUBLISH, and AUTOMATION capabilities disabled in the AI-only worker;
- do not apply draft SQL to hosted/shared/production Supabase or activate a worker.

This is a fail-closed checkpoint, not a claim that end-to-end recovery is complete.


## Ledger outcome binding on replay and reconciliation

A completed invocation ledger row is not trusted merely because its state is
COMPLETED. The execution-engine dispatch adapter validates that the persisted
provider identity matches its own immutable provider ID. For acknowledged
outcomes, the provider request ID must also equal the deterministic request ID
derived from the original idempotency key. In-progress records are checked
against that same request ID before they are surfaced as PROCESSING. A foreign
or mismatched outcome is rejected during replay and surfaced as UNKNOWN during
status reconciliation.

This protects the boundary against cross-provider/cross-key ledger corruption
or an incorrectly scoped ledger adapter. It does not replace database-side
unique constraints, tenant binding, payload-digest comparison, claim fencing,
or append-only audit evidence.

## 10. Runtime replay binding hardening

Both `ACKNOWLEDGED` and `DEFINITIVE_FAILURE` provider observations carry a stable `providerRequestId`. The ExecutionEngine dispatch adapter derives this identifier from the idempotency key, persists it with terminal success and failure observations, and verifies exact equality before replay or reconciliation. Same-provider records with a different request ID are rejected as untrusted. Failure replay is permitted only after the exact provider-request binding check succeeds. This identifier is correlation evidence, not a substitute for a durable atomic ledger, unique idempotency constraints, or fenced claim completion.


## Provider response snapshot boundary

The runtime reconciliation adapter snapshots provider lookup responses before
interpreting or appending them. It accepts only plain data objects with a
closed status-specific field set; accessors, symbols, unexpected fields,
proxies/hostile descriptors, non-JSON values, sparse arrays, cycles, excessive
depth, excessive node counts, and oversized result payloads fail closed.
Nested result values are copied and frozen so a provider-owned mutable object
cannot change the evidence after validation. A malformed response is not
appended to the evidence store and does not alter invocation or dispatch state.

These runtime checks protect the adapter boundary; they do not prove provider
account identity, remote payload digest, provider API semantics, or durable
database authorization. Those remain mandatory provider-specific and
database-side release gates.
