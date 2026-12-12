# ECS Fargate worker identity and secret-delivery implementation contract

**Status: BROKER + AWS SDK IMPLEMENTATION IN REPOSITORY; AWS INFRASTRUCTURE NOT PROVISIONED**  
**Parent architecture decision:** `docs/architecture/adr-node-worker-host-aws-ecs-fargate.md`

## 1. Purpose and security boundary

This document specifies how an ECS Fargate task may obtain a HAPPY worker identity and its staging PostgreSQL connection secret without trusting task-supplied claims.

The existing `TrustedWorkerIdentityProvider` accepts a `TrustedWorkerCredentialSource` and a cryptographic `WorkerCredentialVerifier`. Its verified identity is then checked against the worker principal registry and operation policy by `composeTrustedWorkerRuntime`. The ECS integration must preserve that sequence and fail closed.

**Do not treat any of the following as proof of workload identity:** ECS task metadata, environment variables, task ARN strings, container labels, caller-supplied headers, a database URL, or an unsigned JSON document. ECS task role credentials are useful only when used to authenticate an AWS-authorized request that the receiving service independently verifies.

## 2. Selected identity bridge

Use a small, separately deployed identity-broker service for the staging worker. The broker is a control-plane component, not part of the worker container and not a source of tenant authorization.

1. The ECS task receives a dedicated task role through the ECS task-role mechanism. The task role is not the ECS task execution role.
2. The worker obtains short-lived AWS credentials from the ECS task credential provider chain. It never reads credentials from user input or a checked-in file.
3. The worker requests a fresh, one-time challenge from the identity broker over TLS. The repository now implements the broker Lambda protocol, API Gateway IAM route template, DynamoDB challenge store, KMS RS256 signer, public JWKS response, and AWS SDK v3 SigV4 transport.
4. The worker submits the challenge using an AWS SigV4-signed request. The broker endpoint must enforce AWS IAM authentication (for example, an API Gateway route with `AWS_IAM` authorization) so AWS validates the signature and exposes the authenticated IAM principal to the broker backend.
5. The broker maps the authenticated principal ARN to the exact staging task role, extracts the ECS task ID from the STS role-session name, and calls ECS DescribeTasks. It requires the task to be RUNNING in the exact configured cluster, service, Fargate launch type, and task-definition family. It must not accept a role ARN, task ARN, cluster, service, or capability asserted in the request body.
6. The broker verifies challenge freshness and one-time use, then issues a short-lived HAPPY worker credential signed by a dedicated asymmetric key held in AWS KMS. The credential carries exact issuer, audience, subject, environment, issued-at, not-before, expiry, token ID, and server-assigned capabilities.
7. The worker passes that credential to the existing `TrustedWorkerIdentityProvider`. A verifier pinned to the broker issuer, JWKS URI, audience, exact ECS worker subject, environment, and bounded lifetime verifies the signature and claims.
8. The existing principal registry and operation authorization remain mandatory. A valid platform credential alone does not authorize a database operation.

The broker's signed identity should identify a stable logical worker principal, while its server-side mapping records the expected AWS account, region, ECS cluster, ECS service, and task role ARN. Do not use a task ARN as a wildcard subject. If per-task identity is required later, define an explicit, verified task registration protocol rather than trusting metadata.

### Required broker controls

- AWS IAM authentication at the edge; TLS; exact task-role principal allowlist.
- One-time challenge with cryptographically random nonce, short expiry, atomic consume, and replay rejection.
- KMS asymmetric signing key; public JWKS endpoint with key IDs and documented rotation.
- Fixed issuer/audience/environment and server-owned capabilities; no caller-controlled capability escalation.
- Credential lifetime target: 5 minutes maximum; clock skew bounded; no wildcard subject matching.
- Rate limits, structured audit events, request correlation IDs, and alerting for denied principals/replays.
- Separate staging and production issuer, audience, signing key, task role, and broker deployment.
- Broker outage or verification failure means worker dispatch is denied; no fallback to Vercel OIDC, user JWT, service-role credentials, or unsigned identity.

The existing JWKS verifier supports RS256 and strict issuer/audience/subject/workload-claim checks. The broker credential uses its existing exact claim schema (`owner_id`, `project_id`, `environment`) and the server-side verifier returns only configured capabilities. The broker enforces account/role and live cluster/service/task-family binding before signing. Do not weaken existing Vercel-specific verification to accommodate ECS.

## 3. Secrets Manager delivery

The PostgreSQL connection string is a runtime secret and must be stored in AWS Secrets Manager, not in GitHub Actions secrets, source code, task definition plaintext, image layers, or logs.

- Create a dedicated staging secret only after the staging database login has been provisioned and independently reviewed.
- Give the ECS **task role** `secretsmanager:GetSecretValue` for the exact secret ARN only; add `kms:Decrypt` only for the exact customer-managed key if one is used.
- Keep the ECS **task execution role** limited to image pull, log delivery, and ECS startup needs. It must not receive application database access.
- The repository includes `EcsWorkerDatabaseSecretReader`, an AWS SDK v3 Secrets Manager client using the ECS task-role default credential provider chain, and `runEcsNodePostgresWorkerHost` to compose secret retrieval with the existing bounded Node PostgreSQL host. The runtime rejects static credentials, profiles, web identity, full-URI credential overrides, and IMDS fallback. The task definition must set `AWS_EC2_METADATA_DISABLED=true`. The host uses a single-connection pool, bounded timeouts and deterministic cleanup. It still requires an approved concrete tenant-persistence adapter and idempotent provider adapter. The approved database hostname list must be environment-specific deployment configuration, not request input.
- Retrieve the secret at process startup. Validate that it is present and uses the approved TLS/pooler endpoint; never print it.
- Keep the secret in process memory only as long as required to construct the PostgreSQL pool. Do not put it in logs, telemetry, crash reports, command arguments, or diagnostic output.
- Rotation must use a controlled deployment/reconnect procedure. Do not silently switch principals or retry with a fallback URL.
- Use separate secret ARNs and task roles for staging and production. Staging tasks must be unable to read production secrets.

The AWS SDK v3 dependencies are pinned in `package.json`/`package-lock.json`. The SDK clients and runtime composition are source-tested; no AWS account/resource is assumed or provisioned.

## 4. PostgreSQL principal remains a separate gate

A broker-issued workload credential does not prove the database principal. The worker must connect through the exact approved Supabase staging pooler route using the dedicated PostgreSQL LOGIN `happy_worker_staging_ai`. The separate `happy_worker_dispatch` role is NOLOGIN and supplies only the reviewed worker-RPC EXECUTE privileges through explicit membership.

Before any dispatch grant is enabled, the read-only hosted principal check must prove on a fresh connection:

- `session_user = happy_worker_staging_ai` and `current_user = happy_worker_staging_ai` before entering any SECURITY DEFINER function.
- Dedicated LOGIN role attributes: LOGIN, NOINHERIT, NOSUPERUSER, NOCREATEDB, NOCREATEROLE, NOREPLICATION, NOBYPASSRLS. Its only intended membership is `happy_worker_dispatch` with `INHERIT TRUE, SET FALSE`.
- No membership in privileged registry/scheduler owner roles.
- No direct tenant-table or outbox access outside the reviewed narrow RPC path.

Do not use `postgres`, `service_role`, a human login, or a shared application role. Do not create the role, apply candidate SQL, grant RPC execution, or modify staging until the operator has approved that specific staging change.

## 5. Worker process composition

The ECS container should invoke the existing bounded Node host rather than introduce a second scheduler implementation:

- Create the task-role-backed AWS credential provider and broker credential source.
- Create the broker JWKS verifier and `TrustedWorkerIdentityProvider` with exact staging policy.
- Retrieve the staging database secret using the task role and create the host-owned `pg` pool.
- Compose the existing database broker, principal registry, tenant grant source, tenant persistence adapter, and idempotent provider adapters.
- Run one bounded smoke batch first: `maxBatches = 1`, concurrency 1, and a narrowly scoped staging fixture. Only after explicit approval and successful evidence should a bounded polling session be considered.
- Preserve SIGTERM/SIGINT handling: stop claiming new work, allow the active bounded operation to settle, reconcile ambiguous provider outcomes, and close the pool.
- Configure ECS health checks, task stop timeout, CPU/memory limits, deployment circuit breaker, and log redaction. ECS restart/replacement is not a substitute for durable lease fencing and reconciliation.

The container must not start polling merely because it can retrieve a secret or obtain a credential. Dispatch requires all identity, principal, tenant-grant, approval, and runtime gates to pass.

## 6. Staged implementation and acceptance evidence

| Stage | Work | Acceptance evidence |
|---|---|---|
| A | Implement broker contract and threat-model tests | SigV4 principal spoofing, wrong role/account/environment, expired/replayed challenge, and KMS/JWKS rotation tests fail closed |
| B | Implement ECS credential source and verifier configuration | No caller-controlled identity inputs; exact issuer/audience/subject/environment; bounded credential lifetime |
| C | Implement Secrets Manager integration | The exact-ARN/TLS reader contract and unit tests exist; still required: AWS SDK client, ECS task-role provider chain, exact IAM resource policy, and live denied/missing-secret verification |
| D | Build and scan worker image | Reproducible build, non-root runtime, pinned base/dependencies, no embedded secrets |
| E | Provision isolated staging infrastructure | Reviewed task role, execution role, broker, KMS key, secret, log group, network rules, and task definition; no production access |
| F | Verify hosted PostgreSQL principal read-only | Sanitized evidence for the exact staging pooler and dedicated LOGIN |
| G | Run approved one-batch staging smoke | Claim/execute/heartbeat/outcome/reconciliation evidence, tenant isolation tests, and graceful shutdown |
| H | Review bounded polling | Cross-process concurrency, lease fencing, crash recovery, idempotency, alerts, and stop/restart evidence |

Every stage is independently gated. Passing a unit test, building an image, or receiving a broker credential does not prove hosted database authorization or end-to-end dispatch.

## 7. Explicit non-goals and current state

This document does not provision AWS resources, create IAM roles, create KMS keys, create a broker, store secrets, add dependencies, modify Supabase, create PostgreSQL roles, apply migrations, grant RPC execution, run a worker, or deploy anything.

Current repository foundations include the trusted worker identity contract, strict JWKS verifier, worker database broker, Node PostgreSQL worker host, and bounded process supervisor. The ECS credential source and exact-ARN/TLS secret reader are backed by SDK transports. The broker challenge flow, real RSA/JWKS verification, task role binding, replay rejection, and ECS task attestation have focused CI tests. The AWS SDK SigV4 transport, SDK-backed Secrets Manager client, broker service, ECS image/task definition, hosted DB principal proof, and live staging dispatch are **not established**.

## 8. Go/no-go rule

**NO-GO** for staging dispatch until stages A–G have explicit review and evidence. **NO-GO** for production until a separate production architecture/security review, independent credentials and infrastructure, and explicit production approval are complete.
