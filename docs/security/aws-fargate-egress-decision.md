# HAPPY isolated staging — Fargate egress decision (2026-12-11)

Status: design decision only. No AWS networking, IAM, task, database, or production resource is changed by this document.

## Verified environment

- Account: `388439401318`; region: `ap-southeast-2`.
- Cluster: `happy-staging-worker`; worker SG: `sg-020d8b5b34c74159c`.
- VPC: `vpc-03cb6ee00972fe9b6`; public route table: `rtb-0c4e7d2d7d33e9143`.
- S3 Gateway endpoint: `vpce-003e8e6500c9c6466`, available and attached to that route table.
- Worker SG has zero ingress and zero egress rules.
- ECS has zero task definitions and zero services. No worker task is running.
- The ECR repository has an immutable staging image. Task execution role has the standard ECR/logging managed policy and scoped Secrets Manager read policy. Runtime task role has no permissions.
- Approved recurring AWS ceiling remains ₹1,000/month; NAT Gateway and broad egress are excluded.

## Fargate image-pull requirements

For Fargate platform 1.4.0 or later, AWS documents both ECR interface endpoints (`ecr.api` and `ecr.dkr`) plus an S3 Gateway endpoint for private ECR image pulls. ECR stores image layers in the regional S3 starport-layer bucket. The existing S3 endpoint alone is therefore not a complete private ECR path.

AWS also documents a public-subnet alternative: assign a public IP to the task ENI and provide an Internet Gateway route. This does not mean unrestricted egress is acceptable; the task SG must still enforce the approved destination allowlist. Public-IP assignment must be explicitly enabled in the ECS task/service network configuration; subnet `MapPublicIpOnLaunch` alone is not proof that Fargate assigns one.

Sources:
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/fargate-tasks-services.html
- https://docs.aws.amazon.com/AmazonECR/latest/userguide/vpc-endpoints.html
- https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html

## Decision

Do not create ECR interface endpoints until their hourly per-AZ and data-processing charges are checked against the ₹1,000/month cap. Do not assume the existing S3 Gateway endpoint provides ECR API or Docker Registry connectivity.

The candidate low-fixed-cost design is a public-subnet Fargate task with explicit public-IP assignment, the existing Internet Gateway route, the existing S3 Gateway endpoint for image layers, and a task SG whose outbound rules are reconciled from a fixed, code-owned FQDN allowlist. The candidate allowlist must cover only the required staging endpoints:

- Supabase shared session pooler on TCP 5432.
- Gemini API on TCP 443.
- Regional STS, ECR API, ECR DKR, Secrets Manager, and CloudWatch Logs on TCP 443.
- S3 image-layer downloads through the S3 managed prefix list, not arbitrary public S3 IPs.

A DNS reconciler may run outside the VPC on a scheduled Lambda and update only the one worker SG. Before deployment it must be reviewed for: fixed hostname/port constants; public-address validation; bounded DNS answer counts; atomic reconcile; removal of stale managed rules; fail-closed behavior on any lookup or EC2 API error; rule-count limits; duplicate-safe idempotency; no ingress mutation; and CloudWatch audit logs without secrets. It must not accept hostnames, ports, SG IDs, or CIDRs from invocation payloads. Its IAM permissions must be restricted to the exact worker SG wherever EC2 supports resource scoping; otherwise the wildcard-resource limitation must be documented and accepted before deployment.

## Activation gates

1. Confirm the updater's exact IAM resource scope and test code against DNS changes, empty answers, private/reserved IP answers, partial DNS failures, rule exhaustion, and API throttling.
2. Verify Fargate public-IP assignment, subnet route, S3 prefix-list egress, ECR API/DKR egress, Secrets Manager, CloudWatch Logs, STS, Supabase TLS, and Gemini TLS from a disposable task.
3. Measure recurring costs and data transfer; reject the design if it can exceed ₹1,000/month.
4. Create worker secrets only through Secrets Manager; never put secret values in Git, task-definition plaintext, chat, or logs.
5. Only after the network and secret path pass, enable the dedicated PostgreSQL LOGIN, prove both `session_user` and `current_user` equal `happy_worker_staging_ai` over verified TLS, and then register the exact AWS role principal and canonical tenant grant.
6. Run hosted identity, tenant-isolation, approval, lease-fencing, crash-recovery, idempotency, reconciliation, graceful-shutdown, and real provider smoke tests before enabling any ECS service or unlocking Command Center.

The task-role STS implementation uses the ECS task-role credentials endpoint and SigV4 `GetCallerIdentity`; do not add broad IAM policies to the runtime task role. Network access to the regional STS HTTPS endpoint is still required.

Production, `main`, and `happypersonpvtltd.lovable.app` remain out of scope. This document does not authorize ECS activation.


## DNS reconciler implementation — 2026-12-11

Source has been added under `infra/aws/staging-egress-reconciler/`:

- `lambda_function.py`: fixed code-owned hostname/port allowlist; public IPv4-only resolution (dual-stack AAAA answers are ignored); rejects private/reserved IPv4 answers and excessive/empty DNS answers; verifies the exact account/VPC/worker SG and S3 prefix-list identity; creates tagged egress rules only; refuses unmanaged egress; adds new rules before stale-rule removal; removes only its own rules after DNS or partial EC2 mutation failures.
- `iam-policy.template.json`: read-only describe access plus exact worker-SG egress authorization/revocation and tagged security-group-rule creation. No ingress, VPC, IAM, or broad EC2 mutation permissions.
- `test_lambda_function.py`: 16 offline/mock cases covering DNS validation, dual-stack behavior, tagging, quota accounting, unmanaged-rule rejection, DNS-failure cleanup, DNS rotation ordering, and cleanup after partial EC2 mutation failure.
- `.github/workflows/staging-egress-reconciler.yml`: dedicated Python 3.12 unit-test workflow.

Verification:
- Dedicated GitHub Actions run #10 passed the 11-test version before the final four lifecycle/mock cases were added.
- The expanded 16-case suite was run in an isolated local Python harness and passed 16/16. The expanded version has not yet received a fresh GitHub Actions run.
- IAM policy simulation allowed the exact worker-SG and tagged security-group-rule creation resources, exact-SG egress revocation, region-scoped describe calls, and the scoped log-stream writes; an incorrect ManagedBy request tag was denied.
- Fresh AWS read-only audit confirms the S3 prefix list is `pl-6ca54005` / `com.amazonaws.ap-southeast-2.s3` (AWS-managed weight 1), the worker SG still has zero egress rules, and there is no reconciler Lambda, reconciler role, or schedule. ECS remains at zero task definitions, services, and running tasks.

The reconciler is source-only and not deployed. No AWS resource was changed by this implementation. Before deployment, repeat the full GitHub Actions run on the expanded suite, then perform a disposable-security-group integration test and verify the Lambda role and schedule costs against the ₹1,000/month ceiling. The Lambda must run outside the VPC (no NAT), with a dedicated role, 30-second timeout, 128 MB memory, and a five-minute schedule. This does not authorize worker activation: database LOGIN, secret injection, real TLS session identity, principal/tenant grant, task-role identity, and end-to-end worker acceptance remain separate gates.

Sources:
- https://docs.aws.amazon.com/vpc/latest/userguide/working-with-aws-managed-prefix-lists.html
- https://aws.amazon.com/lambda/pricing/
- https://aws.amazon.com/eventbridge/pricing/


## Latest hosted staging audit — 2026-12-11

Supabase project `happy-worker-staging` is `ACTIVE_HEALTHY`, PostgreSQL 17.12. Migration history includes worker login role migration `0031`.

Read-only catalog/count audit:
- `happy_worker_dispatch` and `happy_worker_staging_ai` exist; neither has LOGIN enabled.
- The approved membership is present with INHERIT=true, SET=false, ADMIN=false.
- Worker principal registry rows: 0.
- Worker tenant grant rows: 0.
- Tenant records: 1 (the existing founder smoke-test memory); dispatch outbox rows: 0; mission lease rows: 0.
- The SQL inspection session reports `current_user=postgres` and `session_user=postgres`; this is an admin audit, not proof of the worker connection identity.

Supabase Security Advisor reports 12 authenticated-callable SECURITY DEFINER RPCs and leaked-password protection disabled. Catalog inspection confirms these 12 RPCs have fixed `search_path=pg_catalog`, deny `anon` execution, and deny `service_role` execution. The authenticated RPCs are part of the current tenant-scoped application interface; do not blanket-revoke them based only on the linter warning. Review their function bodies and tenant predicates before changing any grants. Leaked-password protection remains an Auth dashboard configuration item and was not changed.

Performance Advisor reports nine unindexed foreign keys and several low-usage/overlapping indexes. These are optimization findings, not grounds for speculative DDL on the staging database. Review query plans and workload before adding/removing indexes.

No database DDL, role mutation, secret creation, or worker registration was performed during this audit.
