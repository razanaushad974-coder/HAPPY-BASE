# HAPPY isolated AWS staging access audit

> **Superseding correction (2026-12-12):** The database LOGIN instructions below are corrected against migration `0031_worker_login_role`, `aws-ecs-worker-environment.ts`, and `aws-worker-postgres-pool.ts`. Any earlier reference in this document to `happy_worker_dispatch` as the LOGIN/connection user is obsolete. The only configured LOGIN identity is `happy_worker_staging_ai`, currently intentionally NOLOGIN; `happy_worker_dispatch` remains a NOLOGIN inherited RPC-grant role. This correction is documentation only and does not authorize enabling a role, creating credentials/secrets, changing network rules, registering tenants/workers, or starting ECS.

**Date:** 2026-12-08  
**Scope:** isolated staging only  
**Production:** untouched

## AWS access verification

An authenticated AWS STS caller-identity request succeeded in `ap-southeast-2` using the connected `AccountFullAccessRole`. This confirms the AWS account connection is active for staging operations.

## Existing resources discovered

- ECS cluster `happy-staging-worker`: ACTIVE; 0 running tasks, 0 pending tasks, 0 active services.
- ECR repository `happy-staging-worker`: immutable tags, scan-on-push enabled, AES256 encryption; one staging worker image is now published (tag `84c25c98d08a32f3d460f3bd9cb2a6cc7343181d`, digest `sha256:1c31ad0947357f8cc2630e1ff5bf77dabccc4a9a75f8f5be7c30df7522cbd09f`, approximately 194 MB).
- CloudWatch log group `/happy/staging/worker`: exists with 30-day retention.
- `HAPPYStagingTaskExecutionRole`: ECS task execution trust; `AmazonECSTaskExecutionRolePolicy` attached plus inline `HAPPYStagingWorkerSecretsRead` permission limited to `happy/staging/worker/*` Secrets Manager values.
- `HAPPYStagingWorkerTaskRole`: ECS task trust; no attached or inline policies, intentionally least-privilege until the worker's runtime AWS API needs are confirmed.
- `HAPPYStagingWorkerTaskRole`: ECS task trust; no attached or inline policies.
- No HAPPY ECS service, task definition, or task exists.
- No HAPPY staging Secrets Manager secrets exist.
- VPC is the default VPC with public subnets. The only pre-existing security group found was the default group; it has broad self-ingress and unrestricted egress and must not be attached to the worker.

## Changes made during this audit

- Created dedicated security group `happy-staging-worker-egress` (`sg-020d8b5b34c74159c`) in the existing VPC. Verified it has no ingress rules and no egress rules (default allow-all egress was immediately revoked). It is a default-deny placeholder and is not attached to any resource.
- Created the GitHub Actions OIDC provider and role `HAPPYStagingGitHubEcrPublisherRole`. CloudTrail revealed GitHub's immutable subject format includes owner/repository numeric IDs; the role trust now matches the exact observed subject for this repository and staging branch `agent/happy-multi-provider-ai-20261208`.
- The role's inline policy grants ECR authorization and repository-scoped push/manifest-verification actions only on `happy-staging-worker`. CloudTrail verified the exact GitHub immutable subject and the OIDC assume-role path now succeeds.
- Added `.github/workflows/staging-worker-ecr.yml` on the staging branch. The successful run built `Dockerfile.worker`, authenticated to AWS using OIDC, and published the immutable commit-SHA image to isolated staging ECR. The first push attempt exposed a missing `ecr:BatchGetImage` permission; the permission was added only for the single staging repository, and the retry passed.

No charge-bearing AWS resources were created during this audit.

## Activation blockers

- Worker image is published and the staging image workflow completed successfully. The image has not been run as an ECS task or service.
- No worker Secrets Manager values exist. The staging database connection secret and Gemini API key must be supplied through AWS Secrets Manager; do not place credentials in source control or chat.
- `happy_worker_dispatch` remains NOLOGIN. No database password or Secrets Manager database credential was provisioned; a secure coordinated password setup and direct/session-mode proof are still required.
- Founder tenant onboarding is established in isolated staging: PR #17's 2026-12-11 evidence records authenticated bootstrap for HAPPY PERSON PRIVATE LIMITED (FOUNDER) and Founder Workspace (OWNER), with active membership confirmed and one founder-authenticated durable-memory save/reload smoke test. This is limited smoke-test evidence, not full lifecycle or cross-tenant acceptance. Separately, worker principal registry rows and worker tenant capability grants remain empty; no worker identity or grant may be inferred from the founder membership. Do not create synthetic persistent tenants or grants.
- Dedicated network egress destinations are not yet configured. The new security group intentionally remains closed until the Supabase database and required HTTPS egress path are approved and verified.
- The ECS task definition/service must not be created or started until image, secrets, dedicated DB identity, canonical tenant grants, and egress checks are complete.

## Safety boundary

No production resources, production database, production deployment, PR merge, or user/tenant records were changed. Existing staging Supabase migrations remain applied as documented in `staging-activation-evidence.md`.
## Cost approval and egress decision

- The staging owner approved a recurring AWS budget ceiling of INR 1,000/month for staging-only infrastructure.
- A public NAT Gateway is outside that ceiling at the published baseline: USD 0.045/hour for the gateway plus USD 0.005/hour per public IPv4 address and data processing, before tax. At 730 hours, the gateway alone is approximately USD 32.85/month, so it is not approved for this budget.
- A small EC2 proxy appears materially cheaper (the Sydney t4g.nano compute estimate is approximately USD 3.87/month, with public IPv4 and storage billed separately), but it is not yet approved as an architecture or deployed. It would require a reviewed domain-restricted CONNECT proxy, worker-side proxy integration for both HTTPS and PostgreSQL TCP, host hardening, monitoring, and an explicit spend guard. No proxy resources have been created.
- Until an egress design that fits the ceiling is implemented and tested, the worker security group remains closed and ECS remains stopped. The INR 1,000/month ceiling is a hard cap, not permission to exceed it.
## Worker launch contract verified from source (2026-12-09)

The current `aws-ecs-worker-environment.ts` loader requires the following ECS-injected environment variables. Do not create an ECS task definition with guessed or placeholder values:

- Non-secret: `AWS_REGION=ap-southeast-2`, `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI` (provided by ECS task-role credentials), `HAPPY_AWS_EXPECTED_ACCOUNT_ID=388439401318`, `HAPPY_AWS_EXPECTED_ROLE_ARN_PREFIX=arn:aws:sts::388439401318:assumed-role/HAPPYStagingWorkerTaskRole/`, `HAPPY_AWS_EXPECTED_ROLE_ID=AROAVU4GK4NTJVRWWJVDX`, `HAPPY_WORKER_PRINCIPAL_SUBJECT` (must match the real registry principal), and `HAPPY_WORKER_ENVIRONMENT=staging`.
- Database secret values (only after all activation gates are approved): `HAPPY_DB_HOST`, `HAPPY_DB_PORT=5432`, `HAPPY_DB_NAME=postgres`, `HAPPY_DB_USER=happy_worker_staging_ai`, `HAPPY_DB_PASSWORD`, and `HAPPY_DB_TLS_CA_CERTIFICATE`. The password must be injected from the staging secret manager; never commit it or paste it into chat.
- AI secret: `GEMINI_API_KEY`.
- Optional bounded tuning: `HAPPY_WORKER_LEASE_MS` (5,000–300,000; default 60,000), `HAPPY_WORKER_IDLE_DELAY_MS` (0–300,000; default 2,000), and `HAPPY_WORKER_MAX_TENANT_SCOPES` (1–2,000; default 200).
- The loader rejects static AWS credential variables and requires `HAPPY_DB_USER=happy_worker_staging_ai` plus a PEM CA certificate. Pool startup verifies both `session_user` and `current_user` equal `happy_worker_staging_ai`, with TLS certificate verification enabled. The task role is checked via ECS task-role credentials and STS identity. `happy_worker_dispatch` is deliberately NOLOGIN and is only the inherited RPC-grant role; it must never be used as the connection username.

### Remaining hard gates (confirmed against source and staging)

1. Migration `20261211101627_0031_worker_login_role.sql` creates `happy_worker_staging_ai` as NOLOGIN (until a separately approved password/secret provisioning step) and grants it inherited membership in `happy_worker_dispatch` with INHERIT true, SET false, ADMIN false. `happy_worker_dispatch` remains NOLOGIN. Do not enable either role or provision a password until all network, principal-registry, tenant-grant, secret, TLS/session-user, and cost gates have passed. Never use the Supabase service role or owner role as a substitute.
2. Founder Auth identity and founder organization/workspace memberships are reported established by PR #17's 2026-12-11 isolated-staging evidence. Worker principal registry rows and worker tenant capability grants remain absent; these are separate worker-specific records and must not be inferred from founder membership. `HAPPY_WORKER_PRINCIPAL_SUBJECT` therefore cannot be populated truthfully. Do not create synthetic persistent tenants or grants.
3. No `happy/staging/worker/*` secret values exist for the DB password, CA certificate, or Gemini API key. The execution role policy only grants scoped read access; it does not create the values.
4. Current worker source has no configured HTTP CONNECT proxy or PostgreSQL TCP tunnel setting. A proxy EC2 instance alone would not solve this. The worker networking/client implementation and controlled DNS/egress policy must be designed, tested, and costed before enabling egress.
5. No ECS task definition or service is registered. The cluster remains empty by design until all hard gates pass.

No ECS task, service, proxy, NAT, database login, tenant onboarding, or secret was created in this verification. Budget ceiling remains INR 1,000/month; production remains untouched.