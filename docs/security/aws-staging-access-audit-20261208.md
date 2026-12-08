# HAPPY isolated AWS staging access audit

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
- Staging Supabase currently has zero organizations, workspaces, organization memberships, workspace memberships, worker principal registry rows, and worker tenant grant rows. A real authenticated founder onboarding flow must create canonical tenant records before any worker principal/grant is approved.
- Dedicated network egress destinations are not yet configured. The new security group intentionally remains closed until the Supabase database and required HTTPS egress path are approved and verified.
- The ECS task definition/service must not be created or started until image, secrets, dedicated DB identity, canonical tenant grants, and egress checks are complete.

## Safety boundary

No production resources, production database, production deployment, PR merge, or user/tenant records were changed. Existing staging Supabase migrations remain applied as documented in `staging-activation-evidence.md`.