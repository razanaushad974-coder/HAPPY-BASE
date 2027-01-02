# HAPPY staging AWS ECS worker — operator activation runbook

**Scope:** isolated staging only. Production is out of scope. This runbook records the latest verified staging shape and the remaining activation gates. It is not evidence of a successful live worker execution.

## Verified staging inventory (2027-01-01)

- AWS region: `ap-southeast-2` (Sydney).
- ECS cluster/service: `happy-staging-worker` / `happy-staging-worker`.
- ECS service desired/running/pending count: `0 / 0 / 0` (verified 2027-01-01 12:36 UTC). The service is stopped.
- Current task definition: revision `5`.
- Image: immutable ECR digest `sha256:7131e05cc85791b0dbbefe26083a67b72823401f38e5b1e017486a492f6903de`.
- ECR repository: `388439401318.dkr.ecr.ap-southeast-2.amazonaws.com/happy-staging-worker`.
- CloudWatch log group: `/happy/staging/worker`.
- Task role: `HAPPYStagingWorkerTaskRole`; execution role: `HAPPYStagingTaskExecutionRole`.
- VPC: `vpc-03cb6ee00972fe9b6`; worker security group: `sg-020d8b5b34c74159c`.
- Supabase staging project: `kcbbfwtvkjepvtbmbrse`, Tokyo (`ap-northeast-1`), status `ACTIVE_HEALTHY`; hosted migration ledger is through migration 0036.
- Hosted worker roles: `happy_worker_dispatch` is NOLOGIN; `happy_worker_staging_ai` is LOGIN, NOBYPASSRLS, connection limit 4, and is a member of `happy_worker_dispatch` with INHERIT enabled and SET disabled.
- Read-only hosted counts: one worker-principal registry row, one worker-tenant grant row, and zero execution requests. These counts do not prove a worker has authenticated or executed a task.
- The configured database host in task definition revision 5 is `aws-0-ap-northeast-1.pooler.supabase.com:5432`. Confirm the canonical host in the Supabase Dashboard Connect dialog before changing it.

## Hard activation gate — current blocker

The staging service remains at desired/running/pending `0 / 0 / 0`. Previous IAM policy simulation returned explicit Deny for `ecs:RegisterTaskDefinition`, `ecs:RunTask`, `ecs:UpdateService`, and `ec2:AuthorizeSecurityGroupEgress`. No mutation or bypass is attempted. An AWS Organizations administrator must authorize the required staging-scoped operations before any activation change.

Read-only network inspection on 2027-01-01 found the Secrets Manager, ECR API, ECR Docker, CloudWatch Logs, and STS interface endpoints in `available` state, with private DNS enabled and the worker-to-endpoint TCP 443 ingress rule present. The worker security group currently permits egress only to the endpoint security group on TCP 443 and to the S3 prefix list; it has no TCP 5432 egress rule for the Supabase pooler. A separate DNS/TCP preflight stream recorded `TCP_OK supabase ... 5432`, but that does not prove the ECS task security group can reach the pooler. Keep this as an unresolved worker-network path gap; do not open broad egress. The current Secrets Manager endpoint inventory is healthy, but the earlier timeout is not conclusively explained.

Until the AWS administrator clears the staging permission Deny and a reviewed database egress path is approved, keep desired count at zero. Production must remain untouched.

## Required task-definition correction

Revision 5 has the following relevant database settings:
- `HAPPY_DB_USER=happy_worker_staging_ai`
- `HAPPY_DB_HOST=aws-0-ap-northeast-1.pooler.supabase.com`
- `HAPPY_DB_PORT=5432`
- `HAPPY_DB_NAME=postgres`
- `HAPPY_DB_TLS_CA_CERTIFICATE` contains a PEM certificate.
- `HAPPY_DB_PASSWORD` is injected from Secrets Manager secret `happy/staging/worker/runtime`.

**Revision 5 is missing `HAPPY_DB_POOLER_TENANT_ID`.** The worker environment validator requires it. Before any approved task-definition revision is registered, set:

```text
HAPPY_DB_USER=happy_worker_staging_ai
HAPPY_DB_POOLER_TENANT_ID=kcbbfwtvkjepvtbmbrse
```

Keep `HAPPY_DB_USER` as the bare PostgreSQL role name. Do not append the project reference to this variable: the worker pool composes the Supavisor username as `<HAPPY_DB_USER>.<HAPPY_DB_POOLER_TENANT_ID>` itself.

The password must remain in Secrets Manager; never paste it into chat, source control, task-definition plaintext, or logs. Latest redacted CloudWatch preflight evidence (2027-01-01) records two distinct failures: `ENOIDENTIFIER` because no tenant identifier was supplied, followed by PostgreSQL `28P01` password authentication failure for `happy_worker_staging_ai`. DNS/TCP preflight separately recorded `TCP_OK` for Supabase on port 5432. Therefore both the missing pooler tenant identifier and credential synchronization require correction/verification. Do not rotate only one side, and do not expose the secret value.

## Pre-start checks

1. Confirm the active hosted migration ledger and exact RPC/function ACLs. Do not apply draft FILE lifecycle SQL as a hosted migration.
2. Confirm the existing worker principal and tenant grant are active, correctly scoped, and approved. Never fabricate tenant/user UUIDs or grant all tenants.
3. Confirm the Supabase Dashboard Connect host, pooler mode, TLS CA, and the secret's current password without exposing secret material.
4. Confirm the actual database login via a controlled staging task: both `session_user` and `current_user` must equal `happy_worker_staging_ai`. TCP reachability alone is not authentication proof.
5. Confirm the worker principal issuer, subject, audience, environment, and capability set match the registered staging identity. Confirm the worker sees only its approved tenant grant.
6. Review outbound network access to the exact Supabase pooler endpoint on TCP 5432 and required HTTPS endpoints. Do not add `0.0.0.0/0:5432`; security groups do not support FQDN rules. Use an approved, documented egress design.
7. Confirm Secrets Manager injection permissions on the execution role and keep the task role least-privileged. Do not add broad managed policies or static AWS credentials.

## Approved activation sequence (only after the AWS administrator clears the explicit Deny)

1. Re-read the task definition and secret metadata; preserve the immutable image digest and existing least-privilege roles.
2. Register a new staging task-definition revision containing the missing `HAPPY_DB_POOLER_TENANT_ID` and any independently verified corrections. Do not modify production.
3. Run one standalone task with the approved staging network configuration. Do not scale the service yet.
4. Verify STS caller identity, PostgreSQL TLS/authentication and `session_user=current_user=happy_worker_staging_ai`, worker-principal validation, tenant-scope discovery, and secret-safe logs.
5. Exercise a harmless staging task through the complete approved request → claim → heartbeat → provider execution → persisted outcome → reconciliation path. Verify immutable evidence and tenant isolation.
6. Test lease expiry, retry bounds, duplicate/replay handling, and SIGTERM shutdown. Only after these pass may an operator consider desired count 1.
7. On any identity, scope, approval, or reconciliation failure, stop the task and investigate. Never bypass a gate using `service_role`, a human database session, direct table grants, or fabricated tenant identifiers.

## Repository and product acceptance boundaries

- Exact-head GitHub checks passed for commit `f441f23a316a893acb65b4efab3882bbd4e78b70`: HAPPY CI (run `53153115797`), canonical migration/ledger replay (run `53153115758`), AWS worker container validation (run `53153115763`), and PostgreSQL security integration (run `53153115736`). These are repository/disposable-environment checks, not live worker execution.
- Mission approval, task-level execution-request creation, and FILE-grant issuance are separate operations. The current API reports `NOT_DISPATCHED`; do not describe the full approval-to-worker chain as connected.
- FILE lifecycle SQL remains a draft candidate. Durable tenant workspace storage and the server-owned path-scoped FILE READ authorizer are not configured; FILE execution remains fail-closed.
- Browser/app control, voice/digital-human, and complete public Workspace OS acceptance are not established by worker CI.
- PR #66 remains open and unmerged (not draft). Do not merge or deploy production without explicit approval.

## Rollback and incident handling

If a standalone task starts but fails any identity, tenant-scope, approval, or persistence check, stop it, retain redacted logs/evidence, and revoke only the affected staging principal/grant if required by the incident procedure. Never log passwords, tokens, full connection strings, or secret payloads.


## Live re-check addendum — 2027-01-01 15:50 UTC

A second read-only AWS inspection was performed after the earlier runbook snapshot:

- ECS service still reports desired/running/pending `0 / 0 / 0`.
- The worker security group `sg-020d8b5b34c74159c` was inspected directly. Its egress is restricted to TCP 443 through interface endpoint security group `sg-075273e3223892206` and the S3 gateway prefix list. There is still no TCP 5432 egress path to the Supabase pooler. The endpoint security group's separate broad egress rule does not change the worker security group's outbound restriction.
- Secrets Manager metadata (secret value not read) shows current version stage `AWSCURRENT` changed at `2027-01-01T13:04:37Z`. A redacted CloudWatch diagnostic event still records PostgreSQL `28P01` at `2027-01-01T13:21:00Z`, after that metadata change. Therefore the password-authentication failure remains current evidence; the secret's value was not inspected or disclosed.
- IAM `SimulatePrincipalPolicy` returned `explicitDeny` for `ecs:RegisterTaskDefinition`, `ecs:RunTask`, `ecs:UpdateService`, `ec2:AuthorizeSecurityGroupEgress`, and `secretsmanager:GetSecretValue` for the inspected task-execution role. Its attached managed policy inventory contains only `AmazonECSTaskExecutionRolePolicy`; no permissions boundary was reported. An AWS Organizations administrator must identify and amend the governing explicit deny and separately ensure the execution role has narrowly scoped access to the exact runtime secret.
- The task-definition revision 5 remains missing `HAPPY_DB_POOLER_TENANT_ID`. No task-definition registration, secret read/rotation, security-group change, service scale-up, hosted DB write, PR merge, or production change was performed.

### Exact next operator actions

1. AWS Organizations administrator: remove/override only the applicable staging-scoped explicit denies for the five actions above, with resource scoping and change record. Do not grant broad account-wide permissions.
2. AWS administrator: add a narrowly scoped execution-role `secretsmanager:GetSecretValue` permission for the exact `happy/staging/worker/runtime` secret, plus the required KMS decrypt permission only if the secret uses a customer-managed key.
3. Approve a narrowly scoped outbound design for the Supabase pooler on TCP 5432. Do not use `0.0.0.0/0` egress or weaken the worker security group.
4. Reconcile the current Secrets Manager password with the dedicated staging PostgreSQL LOGIN through a secure secret-management path, without exposing the value. Then register a new task-definition revision containing `HAPPY_DB_POOLER_TENANT_ID=kcbbfwtvkjepvtbmbrse`.
5. Run one standalone staging task and verify TLS, `session_user=current_user=happy_worker_staging_ai`, trusted worker identity, and approved tenant scope before enabling the service.

## Live re-check addendum — 2027-01-02

A further read-only revalidation was completed against the staging account after the latest PR #66 source validation:

- PR #66 exact source head: `2868ef8826dcd4f31cb0667f43eb5dea786874c7`; four required automated workflows passed. Two Vercel preview deployments were reported READY. These results validate source/build artifacts, not hosted worker activation.
- ECS service `happy-staging-worker` remains at desired/running/pending `0 / 0 / 0`; no worker task is running.
- IAM policy simulation for `HAPPYStagingTaskExecutionRole` returned `explicitDeny` for `ecs:RegisterTaskDefinition`, `ecs:RunTask`, `ecs:UpdateService`, `ec2:AuthorizeSecurityGroupEgress`, and `secretsmanager:GetSecretValue`.
- A read-only attempt to identify the governing AWS Organizations policy via `organizations:ListParents` was itself denied with `AccessDeniedException`. The exact governing policy could not be independently identified from the current credential. Do not infer or claim a specific SCP identifier from this check.
- The task-definition revision 5 still lacks `HAPPY_DB_POOLER_TENANT_ID`; worker security-group egress still has no approved TCP 5432 route to the Supabase pooler; redacted staging diagnostics still include PostgreSQL `28P01` authentication failure.
- No AWS resource, IAM/SCP, security-group, task-definition, secret, hosted database, PR merge, or production resource was modified.

### Operator handoff

An AWS Organizations administrator must inspect the account's inherited and directly attached SCPs using an organization-authorized identity, then approve only the staging-scoped actions required by this runbook. Separately, the task execution role needs narrowly scoped access to the exact runtime secret and any required KMS key. After these controls are resolved, follow the standalone-task sequence above; do not scale the service until database identity, tenant scope, and a complete harmless execution/reconciliation test pass.


## Live re-check addendum — 2027-01-02 latest source and AWS evidence

A further read-only verification was completed against PR #66 head `326f2a56a554b65dde2c0c94050f49ec4ff71861`.

### Source and image

- The following exact-head workflows completed successfully: HAPPY CI (run `53284730040`), PostgreSQL security integration (run `53284730097`), canonical Supabase migration/ledger replay (run `53284730086`), and AWS worker container validation (run `53284730132`). The staging image publication workflow also completed successfully (run `53284727835`).
- The immutable image published for this head is `388439401318.dkr.ecr.ap-southeast-2.amazonaws.com/happy-staging-worker@sha256:a13503a36702471bf2817f01e6778baf008dadb9e3befd0f9ab4a6c6812a4e61`.
- The currently configured ECS service task definition is still revision `5`; it has not been advanced to this image digest.

### Current AWS activation state

- ECS service desired/running/pending counts remain `0 / 0 / 0`.
- A fresh security-group read confirms worker SG `sg-020d8b5b34c74159c` allows outbound TCP 443 only to endpoint SG `sg-075273e3223892206` and the S3 gateway prefix list. No TCP 5432 egress rule to the Supabase pooler is present.
- A fresh IAM policy simulation for `HAPPYStagingTaskExecutionRole` returns `explicitDeny` for `ecs:RegisterTaskDefinition`, `ecs:RunTask`, `ecs:UpdateService`, `ec2:AuthorizeSecurityGroupEgress`, and `secretsmanager:GetSecretValue`. The simulation reports `AllowedByOrganizations=false`; the exact governing organization policy has not been identified with the available identity.
- No task-definition registration, task launch, service scale-up, secret read/rotation, IAM/SCP change, security-group change, hosted database write, PR merge, or production change was performed during this verification.

### Required next action

An AWS Organizations administrator must resolve the staging-scoped explicit denies and approve a narrowly scoped network route to the confirmed Supabase pooler endpoint. Then reconcile the secret-backed database password with the dedicated staging LOGIN through the secure secret-management path, register a new task-definition revision with `HAPPY_DB_POOLER_TENANT_ID=kcbbfwtvkjepvtbmbrse`, and perform the standalone-task identity/tenant-scope/execution checks above. Keep ECS desired count at zero until all checks pass.
