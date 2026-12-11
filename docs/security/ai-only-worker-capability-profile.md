# AI-only worker capability profile

**Status: design/activation contract only. Not deployed.**

The AI-only execution engine registers only `AIExecutionAdapter`. That application-level restriction is not sufficient by itself: the database claim RPCs must also refuse non-AI execution envelopes before they lease a mission task or transition an outbox row to `DISPATCHED`.

## Required capability intersection

For an AI-only worker instance, configure all three independent authority layers to the same exact capability set:

- Trusted AWS worker identity configuration: `CONTROL`, `VERIFY`, `AI`, `PERSIST`.
- Operator-managed `happy_worker_principal_registry.capabilities`: `CONTROL`, `VERIFY`, `AI`, `PERSIST`.
- Each authorized `happy_worker_tenant_grants.capabilities`: `CONTROL`, `VERIFY`, `AI`, `PERSIST`.

`PERSIST` is an infrastructure-only persistence authority, not an execution capability and is excluded from the database claim allowlist. The ordered candidate migration adds it to the worker registry's internal capability vocabulary and changes tenant-record CRUD authorization to PERSIST. No other execution capability (`CODE`, `FILE`, `API`, `BROWSER`, `SHELL`, `DATABASE`, `DEPLOYMENT`, `PUBLISH`, or `AUTOMATION`) may be present for this profile. `CONTROL` is required for bounded tenant discovery, task/outbox claims, and outcome recording. `VERIFY` is required only for reconciliation evidence operations. `AI` is the sole execution capability.

`PERSIST` authorizes only the five fixed tenant-record persistence RPCs. It is not an execution capability and must never be added to the database claim allowlist or task execution request capability enum. The database registry and tenant-grant arrays are operator-managed authority. Do not assume that registering an AI-only adapter automatically narrows either database array.

## Database enforcement

The additive candidates `supabase/drafts/20261208_worker_execution_capability_allowlist_candidate.sql` and `supabase/drafts/20261208_worker_persist_and_tenant_scope_discovery_candidate.sql` replaces both worker claim paths:

1. `private.happy_worker_claim_mission_task` checks the persisted approved execution request's capability against the session_user-mapped principal and exact tenant grant before returning a lease. A denied capability raises `WORKER_EXECUTION_CAPABILITY_DENIED`; the enclosing statement transaction rolls back task/mission status and lease changes.
2. `private.happy_worker_claim_next_dispatch_outbox` filters unsupported pending rows before selection and rechecks the exact outbox capability after locking the request, before changing status to `DISPATCHED`. Unsupported rows remain `PENDING`.

Both checks require the requested capability to be present in both the principal and tenant-grant arrays, and the principal must map to PostgreSQL `session_user`, be enabled/activated/not revoked, and match the requested tenant scope.

The claim functions first call `happy_require_worker_tenant_scope(..., 'CONTROL')`. The canonical helper locks the session_user-mapped principal and exact tenant-grant rows `FOR SHARE` for the duration of the transaction. This serializes capability evaluation against concurrent operator updates/revocation of those same rows. Do not remove that initial scope check or weaken its row-lock contract.

The candidate is not an ordered migration and has not been applied to hosted Supabase. Do not apply it until the complete canonical prerequisite chain, exact hosted schema/owners/RLS/grants, and dedicated LOGIN `session_user` behavior are independently reviewed and staging activation is explicitly authorized.

## Disposable integration evidence

The local Supabase integration harness exercises the real candidate SQL:

- With only `CONTROL` on the principal and tenant grant, an approved AI mission-task claim is denied and the task remains `PENDING` with no lease.
- Under the same restriction, outbox claim returns no rows and the outbox remains `PENDING`.
- After `AI` is added to both arrays, the same mission task can be claimed and the outbox can transition to `DISPATCHED`.
- The harness verifies the worker LOGIN cannot execute the private capability predicate directly.

These are disposable local PostgreSQL tests, not hosted staging acceptance evidence.

## Activation gate

Before starting an AI-only worker, verify the four capability sets above from trusted deployment configuration and the authoritative database registry/grant records. Verify the dedicated PostgreSQL LOGIN over the actual intended pooler/direct connection. Keep API/BROWSER egress, FILE workspace access, DATABASE execution, CODE execution, deployment, and publishing disconnected until each capability has its own separately reviewed adapter, authorization boundary, and tests.

No worker service, task definition, ECR image, hosted SQL, role, grant, secret, or production deployment is authorized by this document.
