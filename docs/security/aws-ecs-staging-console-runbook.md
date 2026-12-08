# HAPPY staging AWS ECS worker — operator console runbook

**Scope:** isolated staging only. Production is out of scope. This is an operator runbook, not evidence that AWS resources have been provisioned.

## Existing staging resources

- Region: `ap-southeast-2` (Sydney).
- ECS cluster: `happy-staging-worker` (Fargate).
- ECR repository: `388439401318.dkr.ecr.ap-southeast-2.amazonaws.com/happy-staging-worker` (immutable tags, AES-256 encryption, manual image scanning).
- CloudWatch log group: `/happy/staging/worker` (one-month retention).
- Task execution role: `HAPPYStagingTaskExecutionRole` (currently has `AmazonECSTaskExecutionRolePolicy`).
- Task role: `HAPPYStagingWorkerTaskRole` (currently has no permissions policy; keep it that way unless a reviewed requirement emerges).
- VPC currently has default public subnets, no NAT/private subnet, and only a default security group. Do not attach the worker to the default security group.

## Hard activation gate

Do not create an ECS task/service or start a task until all of these exist and have been independently verified:

1. Hosted migration 0023 is applied (done) and the exact function ACLs remain verified.
2. A dedicated PostgreSQL LOGIN `happy_worker_dispatch` is provisioned through a secure password path.
3. The real direct/session-mode connection proves both `session_user` and `current_user` equal `happy_worker_dispatch`.
4. A real canonical worker-principal row and operator-approved tenant-grant rows exist, with capabilities `CONTROL`, `VERIFY`, `AI`, and `PERSIST`. Do not invent UUIDs or grant all tenants.
5. Apply the exact registry-helper, scheduler, scope-discovery, invocation-ledger, and PERSIST RPC grant candidates; verify no direct table grants and no function-owner role membership.
6. The network path to Supabase Tokyo and Gemini is approved and egress-controlled.

Current staging has no worker LOGIN, no principal/tenant grant rows, and no proven hosted worker session identity. The canonical organization, workspace, organization-membership, and workspace-membership tables are also empty, so there are no real tenant/user IDs to authorize yet. Complete the normal authenticated HAPPY tenant bootstrap first; never fabricate IDs. Therefore the worker must remain stopped.

## 1. Secrets Manager and execution role

1. In Secrets Manager (Sydney), create separate secrets for the dedicated PostgreSQL LOGIN password and Gemini API key. Do not put values in the task definition, repository, image, or logs.
2. Record the exact secret ARNs. If a customer-managed KMS key is used, record its exact key ARN.
3. In IAM, add an inline policy to `HAPPYStagingTaskExecutionRole` granting only `secretsmanager:GetSecretValue` on those two exact secret ARNs. Add `kms:Decrypt` only for the exact customer-managed key if applicable.
4. Keep `HAPPYStagingWorkerTaskRole` free of broad managed policies. The worker's STS `GetCallerIdentity` request does not require an IAM allow policy.
5. In IAM, record the task role's **Role ID** (not just its ARN); the entrypoint requires it as `HAPPY_AWS_EXPECTED_ROLE_ID`.

## 2. Network boundary

1. Do not use the default security group. Create a dedicated worker security group with no inbound rules.
2. Design controlled outbound access for PostgreSQL TLS to the approved Supabase endpoint on TCP 5432, AWS STS HTTPS, Secrets Manager at task startup (via the execution role), and Gemini HTTPS.
3. Security groups do not provide FQDN egress rules. Choose and review an explicit egress design (for example, a controlled egress proxy/firewall or a documented public-subnet route with narrow, maintained destination ranges). Do not assume a VPC endpoint can reach the public Supabase endpoint.
4. The existing VPC has no NAT/private subnet. Creating NAT or firewall resources has ongoing cost; confirm the cost and network design before provisioning.
5. The Supabase project is in Tokyo (`ap-northeast-1`) while ECS is in Sydney (`ap-southeast-2`). Measure TLS connection success and latency before enabling a long-running service.

## 3. Build and publish

The repository CI workflow builds `Dockerfile.worker`, verifies the non-root `node` user and entrypoint, and does not publish the image. After the activation gates above pass and an operator approves the image push:

1. Build from the reviewed commit: `docker build -f Dockerfile.worker -t happy-worker:<immutable-commit-tag> .`.
2. Scan the image and resolve critical/high findings before push.
3. Authenticate to the existing ECR repository and push the immutable commit tag. Do not use `latest`.
4. Record the pushed image digest and use the digest (not a mutable tag) in the ECS task definition.
5. Pin the Node base image digest before production use.

## 4. ECS task definition

Create a Fargate task definition in Sydney with:

- Linux/X86_64, `awsvpc` networking, and the dedicated worker security group.
- `HAPPYStagingTaskExecutionRole` as execution role and `HAPPYStagingWorkerTaskRole` as task role.
- The immutable ECR image digest.
- CloudWatch `awslogs` driver, group `/happy/staging/worker`, region `ap-southeast-2`, stream prefix `ecs`.
- Secrets Manager references for `HAPPY_DB_PASSWORD` and `GEMINI_API_KEY`.
- The non-secret variables documented in `aws-ecs-worker-runtime-design.md`: expected AWS account/role ARN prefix/role ID, principal subject, staging environment, database host/port/name/user, TLS CA, and bounded poll/lease settings.
- Do not set static AWS credentials or capability overrides. ECS supplies the container credentials relative URI.

Choose CPU and memory from a measured staging load test; do not guess. Configure a bounded stop timeout and ensure SIGTERM is delivered so the worker can stop polling and close its pool.

## 5. First start and rollback

1. Start one **standalone task** first; do not create an autoscaling service yet.
2. Confirm logs show successful STS role verification, dedicated database session verification, active principal registration, and tenant-scope discovery. No secret, password, token, or full connection string may appear in logs.
3. Confirm the worker sees only its approved tenant grants and that AI execution requires the normal approval and durable invocation checks.
4. Observe lease heartbeat, evidence, outcome, reconciliation, SIGTERM shutdown, and restart behavior before creating a desired-count-1 service.
5. If identity, tenant scope, approval, or reconciliation checks fail, stop the task, revoke the database principal/grant, and preserve logs/evidence. Never bypass a failed gate with `service_role`, a human session, or direct table grants.

## Current execution boundary

The container build is validated in CI but no image has been pushed. No task definition, ECS service, or ECS task has been created. AWS console provisioning is not available to the current automation session; an authorized operator must perform the AWS account changes above.
