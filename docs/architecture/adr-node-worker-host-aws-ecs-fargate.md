# ADR: HAPPY dedicated Node.js worker host

- Status: **DECIDED FOR STAGING DESIGN; NOT PROVISIONED**
- Date: 2026-12-03
- Scope: HAPPY background mission/task execution only

## Decision

Use **AWS ECS Fargate** as the dedicated Node.js worker host. Keep the existing Next.js application and user-facing routes on Vercel. Keep GitHub Actions for CI, OIDC-authenticated deployment, and bounded preflight checks—not as the always-on worker process. Supabase remains the staging/production data platform, with separate projects and credentials.

This is a host decision, not authorization to create AWS resources, connect a database, or deploy a worker.

## Why ECS Fargate

- Runs a long-lived Node.js process without a serverless request-duration lifecycle.
- Provides isolated task networking, task IAM roles, controlled resource sizing, service health, and managed replacement of failed tasks.
- Supports a dedicated worker task definition and separate deployment lifecycle from the Vercel web app.
- Integrates with AWS Secrets Manager and CloudWatch without placing credentials in source control.
- Can start with one worker task and single-concurrency execution; horizontal scaling remains disabled until cross-process claims, leases, fencing, and provider idempotency are proven.

## Runtime topology

1. **Vercel web app/API** — user-facing HAPPY interface and authenticated request handling. It does not run the durable background polling loop.
2. **ECS Fargate worker** — Node.js process using the existing `runNodePostgresWorkerDaemonHost()` composition. The host owns the real `pg.Pool`, signal handlers, secret retrieval, identity adapter, tenant persistence adapter, provider adapter, and process lifecycle.
3. **Supabase** — durable tenant-scoped data and worker database functions. The worker connects only through the approved staging endpoint and a dedicated least-privilege PostgreSQL LOGIN.
4. **GitHub Actions** — tests and controlled deploy pipeline. GitHub OIDC authenticates the deployment workflow to AWS; it is not treated as the runtime identity of an ECS task.
5. **AWS IAM / Secrets Manager / CloudWatch** — task execution role, narrowly scoped task role, secret delivery, logs, metrics, alarms and deployment evidence.

## Region and network placement gate

Supabase staging is currently in `ap-northeast-1` (Tokyo); the AWS account assessment was performed in `ap-southeast-2` (Sydney). Do not treat the previously quoted 100–130 ms as measured latency. The preferred candidate for a database-heavy worker is Tokyo because it is colocated with the staging database, but this remains provisional until a disposable Fargate network probe measures DNS, TCP connect, TLS handshake, and PostgreSQL `SELECT 1` round trips through the exact Supabase pooler endpoint.

The AWS assistant's pricing report estimated approximately USD 138.31/month for Sydney and USD 147.82/month for Tokyo for its proposed hybrid design. These are estimates, not a verified bill or a live quote. The estimated USD 9.51/month difference does not override measured database latency if the worker performs sequential database round trips. Reprice the final AZ count, endpoint set, NAT data processing, cross-AZ traffic, and expected egress before selecting a region.

Network design for a later approved deployment:
- Run worker tasks in private subnets in at least two AZs, with no public IP.
- A single NAT Gateway is a lower-cost staging option but is an AZ dependency and may incur cross-AZ transfer. For higher availability, use one NAT Gateway per AZ and route each private subnet to its same-AZ NAT.
- Keep the broker Lambda outside the worker VPC unless it needs private resources. Its DynamoDB, KMS, and ECS calls do not justify VPC interface endpoints while it remains outside the VPC.
- Evaluate ECR API and ECR Docker interface endpoints, an S3 gateway endpoint for image layers, CloudWatch Logs, and Secrets Manager endpoints. DynamoDB gateway endpoint is only needed for VPC workloads that call DynamoDB; the worker currently does not.
- Do not provision KMS or STS interface endpoints unless a VPC-attached workload actually calls those services.
- The current regional API Gateway endpoint and Supabase pooler are public HTTPS endpoints; private worker subnets need NAT or another approved egress path to reach them.

No region, VPC, subnet, NAT Gateway, endpoint, or route is selected for deployment by this ADR. The final choice requires measured latency, validated pricing, and separate explicit staging approval.

## Mandatory identity boundary

Do not treat ECS environment variables, task names, container labels, or user-supplied HTTP headers as proof of worker identity.

The repository now implements this boundary: ECS task-role credentials sign API Gateway `AWS_IAM` requests; the broker allowlists the exact role, extracts the task ID from the STS role session name, and verifies the live task through `ecs:DescribeTasks` against the exact cluster, service, Fargate launch type, and task-definition family. DynamoDB atomically consumes one-time challenges, and KMS signs short-lived RS256 credentials published through JWKS. The worker uses the existing strict `TrustedWorkerIdentityResolver` path. These are source-level implementations and automated tests; the AWS template is not deployed and live task identity is not yet proven. Do not accept caller-supplied identity or tokens generated solely from container environment variables.

The task IAM role must have only the minimum permissions needed to retrieve the exact staging secret and publish worker telemetry. It must not be able to administer IAM, databases, or unrelated secrets. GitHub's deployment role must be separate from the runtime task role.

## Database and tenant controls

- Use `happy_worker_staging_ai` as the dedicated PostgreSQL LOGIN, provisioned/enabled only through a reviewed staging DBA procedure. Keep `happy_worker_dispatch` as a NOLOGIN RPC privilege group; the dedicated LOGIN may inherit only that group through explicit `INHERIT TRUE, SET FALSE` membership. The LOGIN must be non-superuser, non-owner and `NOBYPASSRLS`.
- Store the PostgreSQL connection URL only in AWS Secrets Manager, with access restricted to the exact ECS task role. Do not duplicate it into GitHub Environment secrets for the runtime worker.
- Verify `session_user = current_user = happy_worker_staging_ai` through the same Supabase pooler, TLS settings and network path used by the worker.
- Apply the tenant-grant RPC candidate only after separate SQL/ACL review and explicit staging approval. A draft SQL file is not a migration.
- Use canonical, active tenant grants only. No tenant IDs from environment variables, request bodies or untrusted task payloads.
- Never use `service_role`, `postgres`, superuser credentials, or RLS bypass as a shortcut.

## Rollout sequence

### Phase 0 — design only (current)

Record this architecture. No cloud resources, database objects, secrets, or deployments are created.

### Phase 1 — isolated staging infrastructure

After explicit approval, create one ECS cluster/service and one Fargate task definition in a dedicated staging account/project boundary. Configure private task networking where feasible, outbound access only to required AWS services and the approved Supabase endpoint, encrypted logs, resource limits, health checks, deployment rollback, and a single task replica. Use a non-production provider adapter.

### Phase 2 — identity and secret verification

Implement and test the runtime workload identity adapter and task-role policy. Provision the dedicated staging PostgreSQL LOGIN through the approved DBA process. Store the DB URL in Secrets Manager. Verify the worker's actual PostgreSQL principal read-only before enabling any task scan.

### Phase 3 — bounded smoke test

After SQL/RPC/ACL and tenant fixture approvals, run exactly one bounded session: `maxBatches=1`, `maxTenants=1`, `pollIntervalMs=1000`, single concurrency, staging-only provider, and an approved disposable tenant fixture. Verify claim, lease/fencing, durable outcome, idempotency, reconciliation, SIGTERM shutdown, and pool closure. Stop on any authorization, identity, database, or ambiguous provider outcome.

### Phase 4 — controlled staging operation

Only after evidence review, allow bounded sessions under an explicit restart policy, alarms, runbook, rollback and operator ownership. Keep one replica until cross-process lease/fencing and recovery tests prove safe scaling. Do not enable unbounded polling or automatic unlimited restarts.

### Phase 5 — production proposal

Production requires a separate written approval and independent production identity, database principal, secret, tenant grant, provider credentials, observability and rollback plan. Staging success does not authorize production deployment.

## Explicit non-goals

- No Vercel serverless polling loop.
- No GitHub Actions cron as a permanent worker.
- No automatic database role creation, migration push, RPC grant, fixture mutation, or production change.
- No horizontal autoscaling before distributed concurrency and fencing are proven.
- No claim of deployment readiness until live identity, database principal, dispatch, recovery and operational checks have passed.

## Current implementation evidence

The repository contains host-independent Node PostgreSQL composition, bounded sequential daemon execution, SIGINT/SIGTERM shutdown, AWS SDK SigV4 and Secrets Manager clients, a DynamoDB/KMS identity broker, exact live ECS task attestation, strict JWKS composition, a staging-only SAM/CloudFormation broker template, and focused CI tests. These are source-level foundations only. The AWS template is not deployed; ECS cluster/service/task definition, execution role, broker resources, database secret, hosted PostgreSQL principal, tenant-grant RPC and live dispatch remain unprovisioned and unverified.
