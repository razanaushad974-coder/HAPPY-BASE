# AWS ECS Worker Runtime — Security Design

Status: design decision / implementation gate. This document does not authorize AWS or hosted Supabase changes.

## Existing invariants to preserve

- Keep the Vercel OIDC runtime and its credential verifier unchanged.
- Reuse the fixed-operation PostgreSQL worker broker, live principal registry, transaction session guard, invocation ledger, and durable worker loop.
- Never accept worker identity, tenant selectors, capabilities, role names, or database credentials from an HTTP request.
- Never substitute a Supabase service-role client, a human-authenticated pool, or an in-memory scheduler.
- A composed runtime is not proof of a live database connection or hosted authorization.

## AWS workload identity decision

ECS task metadata and environment variables are not sufficient identity evidence. The AWS runtime reads only the ECS agent's `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` endpoint at `169.254.170.2`, obtains short-lived task-role credentials, and signs an STS GetCallerIdentity request with SigV4 using Node's built-in crypto. It rejects static AWS key variables, web-identity/profile sources, and caller-controlled full credential URIs. This intentionally avoids adding an AWS SDK credential-provider chain whose fallback order could silently select a different principal.

The verifier must fail closed unless all of the following are true:

1. Temporary credentials are retrieved only from the ECS agent's link-local credentials endpoint; the STS request itself uses HTTPS and SigV4. No caller-supplied ARN/account/region is accepted.
2. The returned AWS account ID exactly matches a deployment-pinned account ID.
3. The returned ARN matches one exact configured IAM role ARN (not a wildcard, account-wide principal, or user ARN).
4. The ARN partition is pinned to `aws`, and the STS endpoint/signature region is constructed only from the deployment-pinned AWS region.
5. The worker environment and capability set are fixed server-side configuration, not claims supplied by task input.
6. Credential retrieval, STS errors, malformed responses, unexpected role/session identity, or configuration mismatch deny the identity.
7. The verifier does not log credentials, session tokens, signed request headers, or raw STS authorization material.

The stable worker principal should be derived from the exact approved IAM role identity. An ECS role session name may be recorded only as non-authoritative diagnostic metadata; it must not widen authorization. Registry revocation and capability downgrade continue to be checked before every broker operation.

### Identity-contract integration requirement

The current TrustedWorkerIdentityProvider consumes verified claims and applies a private runtime attestation. AWS STS is not a JWT issuer. Do not fabricate JWTs or pass unsigned STS-shaped JSON through JwksOidcWorkerCredentialVerifier. The AWS-only source/verifier is private to its factory and receives the STS result only from the SigV4 client.

Implement a separate AWS identity provider behind the existing TrustedWorkerIdentityResolver contract. Its construction path must produce the same non-forgeable verified-identity attestation only after successful STS verification. Keep the attestation issuer internal to trusted identity implementation code; do not expose a general public helper that lets arbitrary callers mint verified identities. Add tests proving unverified objects and failed STS calls cannot compose a worker runtime.

## PostgreSQL pool requirements

- Use the pinned `postgres` (postgres.js) runtime dependency and lockfile entry through the narrow `PgPoolLike` adapter; do not expose its general SQL API to worker code.
- Construct the pool from server-only secret configuration; never put credentials in source, logs, task definitions, or public environment variables.
- Require TLS certificate verification; do not use `rejectUnauthorized: false`.
- Use the dedicated `happy_worker_staging_ai` LOGIN role and a narrowly scoped database endpoint. The LOGIN must inherit only the approved `happy_worker_dispatch` function EXECUTE grants (`INHERIT TRUE`, `SET FALSE`); it must not be able to switch to the NOLOGIN dispatch role. Registry authorization continues to map the exact LOGIN `session_user` to the worker principal.
- Set bounded connection and idle timeouts and cap pool size; the worker session provider applies bounded statement and idle-transaction timeouts. Connection lifetime policy remains a deployment review item.
- On every broker transaction, retain the existing check that PostgreSQL reports both `session_user` and `current_user` equal to the configured dedicated LOGIN.
- On startup, perform a read-only principal probe. A mismatch must stop the process before tenant discovery or task execution.
- Handle pool errors, connection release, and graceful pool shutdown. Never retry an ambiguous external side effect from the pool layer.

## Execution-provider readiness and capability isolation

The durable dispatch wrapper and ledger are implemented, but they do not make every HAPPY execution capability production-ready:

- `ExecutionEngineDispatchProvider` validates the persisted approved HIGH-risk envelope and atomically claims/completes the PostgreSQL invocation ledger. After an ambiguous crash it deliberately refuses replay. This is a durable single-attempt gate; it does not prove that an upstream provider itself honors idempotency keys.
- `createDefaultExecutionRegistry()` currently registers all ten execution capabilities with `ContractExecutionAdapter(..., "NOT_YET_CONNECTED")`. It is intentionally not a production execution engine.
- `AIExecutionAdapter` is a concrete Gemini-backed adapter, but it requires a server-injected `GEMINI_API_KEY`. Other concrete adapters have additional prerequisites: FILE needs an explicitly provisioned tenant workspace executor and independent read/mutation authorizers; API and BROWSER need trusted host allowlists plus network-level egress/DNS protections; DATABASE needs a real provider; CODE remains disconnected. No generic production adapter exists for every capability.
- The worker database claim RPCs currently accept any of the ten execution capabilities. The worker loop first claims pending outbox work and then claims a ready mission task. Therefore, wiring an AI-only engine into the current loop could claim a non-AI task and record it as `NOT_YET_CONNECTED`/failed. An application-side check after claim is too late: the lease/outbox has already been consumed.
- Before enabling any capability-limited executable worker, add a reviewed, additive SQL migration that enforces the deployment-pinned execution-capability allowlist atomically inside both the mission-task claim and pending-outbox claim RPCs. Pass the allowlist only from server-owned runtime configuration, validate it against the worker's configured adapters, and test that disallowed rows remain PENDING/unleased while allowed rows retain existing fencing and approval checks. Do not edit checksummed historical migrations.

A first production entrypoint must only be enabled for the exact capabilities whose adapters, secrets, egress boundary, database RPC allowlist, and reconciliation semantics have all been verified. It must not silently fall back to the default contract registry or mark an unavailable adapter as successful.

## Worker process and ECS packaging

- The AWS SigV4 identity client, TLS-verifying postgres.js pool adapter, AWS ECS/PostgreSQL runtime composition, HAPPY MissionOrchestrator adapter, SIGTERM/SIGINT process runner, and `PostgresWorkerTenantPersistenceAdapter` are implemented. The runtime constructs tenant persistence from the same principal-verified session provider used by the broker and invocation ledger. The five SECURITY DEFINER RPCs remain a reviewed SQL candidate (not an ordered migration); a disposable local Supabase integration now provisions a test-only worker LOGIN and verifies real `session_user`, exact RPC grants, tenant isolation, CAS concurrency, revocation, and direct-table denial. A staging-only executable entrypoint (`src/core/mission/aws-ecs-entrypoint.ts`), strict environment parser, and non-root `Dockerfile.worker` now exist. The entrypoint pins `CONTROL`, `VERIFY`, `AI`, and internal `PERSIST` capabilities in code, requires the dedicated `happy_worker_staging_ai` LOGIN (never the restricted NOLOGIN `happy_worker_dispatch` role), enforces staging-only configuration, and refuses static AWS credentials or non-session PostgreSQL ports. The Docker build is validated by a non-publishing CI workflow; no ECR image or ECS task definition has been deployed.
- The process runner converts SIGTERM/SIGINT to AbortSignal, stops polling, lets the bounded current iteration settle, then closes the pool in `finally`.
- Preserve the existing bounded polling, failure backoff, tenant-scope rotation, outbox-first recovery, lease fencing, invocation ledger, and reconciliation behavior.
- `Dockerfile.worker` uses a multi-stage Node 22 image, runs as the unprivileged `node` user, installs the pinned `tsx@4.23.15` runtime loader, excludes repository secrets through `Dockerfile.worker.dockerignore`, and starts the staging-only entrypoint. The base image digest still needs pinning before production use. A non-publishing container validation workflow builds and inspects the image.
- Task execution role may pull the exact ECR image and write only the required log stream. Task role receives only the AWS identity permissions required by the chosen verifier; do not attach broad managed policies.
- Inject `HAPPY_DB_PASSWORD`, `HAPPY_DB_TLS_CA_CERTIFICATE`, and `GEMINI_API_KEY` from dedicated ECS Secrets Manager references. Keep all secret values out of task definitions, logs, images, and the repository. Configure `HAPPY_DB_PORT=5432` only (direct or session-mode route); transaction pooling is rejected by the entrypoint.
- Network design must explicitly account for ECS Sydney to Supabase Tokyo connectivity, TLS, egress restrictions, and data-transfer/latency cost. Do not assume VPC endpoints provide connectivity to a public Supabase endpoint.

## Required automated tests

1. STS valid exact role/account -> verified identity; SigV4 signature headers and ECS credential endpoint are asserted.
2. Wrong account, wrong role, IAM user, wrong partition/region, malformed response -> denied.
3. STS timeout, credential endpoint failure, throttling, and network failure -> denied; no fallback identity.
4. Caller-controlled environment/metadata values cannot alter role, account, environment, or capabilities.
5. A plain object cannot pass the verified-identity attestation check.
6. Revoked registry principal or downgraded capability is denied on the next broker call.
7. Pool startup fails closed for wrong `session_user` or `current_user`.
8. TLS verification is mandatory; pool errors and release paths are covered; postgres.js adapter is typechecked.
9. SIGTERM/SIGINT stops new polls and closes the pool; bounded in-flight provider dispatch and lease expiry are preserved.
10. End-to-end disposable PostgreSQL tests cover tenant isolation, CONTROL/VERIFY separation, invocation idempotency, fencing, crash recovery, and reconciliation.

## Activation gates

Do not create hosted PostgreSQL roles, grants, schemas, or migrations; do not provision AWS policies, task definitions, services, secrets, or network resources; and do not deploy or merge until:

- implementation and lockfile changes are reviewed; the SigV4 STS, postgres.js, and tenant-persistence adapters have disposable tests; a capability-limited engine plus atomic DB-side task/outbox capability filtering must be implemented before the server-only executable host entrypoint and Docker/ECS packaging;
- all unit, integration, typecheck, lint, build, and security tests pass;
- the exact hosted schema and role/grant model have been read-only audited;
- a dedicated LOGIN is provisioned through an explicitly approved change;
- a real connection proves the dedicated `session_user` and `current_user`;
- the AWS task role and network plan are least-privilege reviewed.

A local/fake-pool test is not hosted database proof. A successful image build is not deployment proof. A successful STS identity check is not tenant authorization proof. The staging entrypoint must remain stopped until a real dedicated LOGIN, operator-approved principal/tenant grant, and real `session_user`/`current_user` verification exist.


## Staging container environment contract

The entrypoint rejects missing or unsafe configuration. Set these non-secret task environment values:

- `AWS_REGION=ap-southeast-2` (ECS also supplies the task-role credentials URI).
- `HAPPY_AWS_EXPECTED_ACCOUNT_ID=388439401318`.
- `HAPPY_AWS_EXPECTED_ROLE_ARN_PREFIX=arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/`.
- `HAPPY_AWS_EXPECTED_ROLE_ID` = the exact unique role ID shown for `HAPPYStagingWorkerTaskRole` in IAM.
- `HAPPY_WORKER_PRINCIPAL_SUBJECT` = the exact subject provisioned in the worker principal registry.
- `HAPPY_WORKER_ENVIRONMENT=staging`.
- `HAPPY_DB_HOST=aws-0-ap-northeast-1.pooler.supabase.com` (verified from the staging Connect dialog); `HAPPY_DB_PORT=5432`, `HAPPY_DB_NAME=postgres`, `HAPPY_DB_USER=happy_worker_staging_ai`.
- On 2026-12-11, Windows DNS resolution returned a CNAME-backed pooler endpoint with three IPv4 A records and a 44-second TTL. Treat these addresses as dynamic; do not pin the observed IPs as a permanent Security Group allowlist. Re-resolve and revalidate destination policy before any network change.
- `HAPPY_DB_TLS_CA_CERTIFICATE` = the PEM CA certificate used for PostgreSQL TLS verification.
- Optional bounded tuning: `HAPPY_WORKER_LEASE_MS` (default 60000), `HAPPY_WORKER_IDLE_DELAY_MS` (default 2000), `HAPPY_WORKER_MAX_TENANT_SCOPES` (default 200).

Inject `HAPPY_DB_PASSWORD` and `GEMINI_API_KEY` through ECS Secrets Manager references, never as literal task-definition values. ECS supplies `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`; do not set it manually. Do not set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, or capability override variables. The image pins its capability profile in code to `CONTROL`, `VERIFY`, `AI`, and `PERSIST`.
