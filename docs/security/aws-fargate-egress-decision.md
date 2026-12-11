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
