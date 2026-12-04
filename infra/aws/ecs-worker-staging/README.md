# HAPPY staging ECS worker identity broker

**Infrastructure status: template only. No AWS resources have been deployed.**

This package implements the staging identity broker used by the ECS task-role adapter:

1. API Gateway REST API enforces `AWS_IAM` on `POST /challenge` and `POST /credential`.
2. The broker accepts only the exact configured ECS task role's AWS-authenticated principal ARN from API Gateway's request context.
3. DynamoDB stores a short-lived challenge bound to the authenticated principal and SHA-256 nonce digest.
4. A conditional DynamoDB delete atomically consumes the challenge once. Expired, wrong-principal, wrong-nonce, and replay attempts fail closed.
5. KMS signs a 5-minute RS256 JWT. The public key is published at `GET /jwks`.
6. The worker's existing strict JWKS verifier pins issuer, audience, subject, environment, owner, project, and server-configured capabilities. The broker also verifies the STS role session name is a 32-hex ECS task ID and checks the live task through ECS DescribeTasks before issuing either challenge or credential.

## Files

- `worker-execution-role-template.yaml`: separate CloudFormation template that creates only the ECS task execution role, attaches the exported third permissions boundary, and grants ECR authorization-token access plus image-pull access to one exact repository and log writes to one exact log-stream ARN pattern. It does not create an ECR repository/image, log group, ECS cluster, task definition, service, VPC, or any live resource until a separately approved deployment.
- `broker-template.yaml`: isolated staging CloudFormation/SAM template for the broker, challenge table, RSA KMS key, API Gateway routes, Lambda execution role, and ECS task role. It creates and attaches separate managed permissions boundaries to the broker Lambda role and ECS application task role, and creates a third, separately scoped managed boundary for the future ECS task execution role. The execution-role boundary conditionally includes image-pull permissions only for `WorkerEcrRepositoryArn` and log-write permissions only for `WorkerLogStreamArnPattern`; it is not attached because this template does not create the execution role. The task-role boundary conditionally includes only the exact pre-existing database secret ARN when `DatabaseSecretArn` is supplied. The template remains a broker stack only; it does not create the worker task execution role, ECR repository/image, ECS cluster/service, or VPC.
- `docs/security/ecs-staging-iam-policies.md`: reviewed policy drafts for the ECS task role, ECS task execution role, broker Lambda execution role, and optional common permissions boundary. All ARNs remain placeholders until a staging region and resources are approved.
- `src/core/mission/ecs-worker-identity-broker.ts`: provider-independent broker protocol and principal validation.
- `src/core/mission/aws-ecs-identity-broker-adapters.ts`: DynamoDB atomic challenge store and KMS RS256 signer/JWKS adapter.
- `src/core/mission/ecs-worker-identity-broker-lambda.ts`: API Gateway REST Lambda handler.
- `src/core/mission/ecs-worker-identity-broker.test.ts`: real RSA signing + JWKS verification integration test, role allowlist, challenge expiry, wrong-principal, replay, and capability-drift tests.
- `src/core/mission/ecs-node-postgres-worker-host.ts`: composes the AWS identity/secret ports with the existing bounded Node PostgreSQL worker host; enforces a dedicated `happy_worker_*` LOGIN, one-connection pool, 5-second connect timeout, 15-second statement timeout, 30-second idle-transaction timeout, bounded tenant count, and deterministic pool/AWS-client cleanup.
- `src/core/mission/ecs-node-postgres-worker-host.test.ts`: verifies missing-secret fail-closed behavior, no pool creation without a secret, and no PostgreSQL connection when workload identity is denied.
- `src/core/mission/postgres-worker-tenant-persistence-adapter.ts`: implements the five fixed worker tenant-record RPC mappings, strict returned-row validation, SQLSTATE mapping, and same-connection nested savepoints.
- `src/core/mission/postgres-worker-tenant-persistence-adapter.test.ts`: verifies the RPC contract, data mapping, SQLSTATE handling, scope binding, and nested savepoint reuse.

## Template inputs and outputs

Required deployment parameters:
- `BrokerAudience`: exact audience pinned in the worker verifier.
- `HappyOwnerId` and `HappyProjectId`: exact signed workload claims expected by the existing verifier.
- `EcsClusterArn`, `EcsServiceName`, and `EcsTaskDefinitionFamily`: exact existing staging ECS cluster, service, and task-definition family. The broker calls `ecs:DescribeTasks` and requires the role-session task ID to be a running Fargate task in that exact service/family.
- `WorkerCapabilities`: server-owned allowlist. Start with `DATABASE,VERIFY`; do not grant broader capabilities without review.
- `BrokerIssuer`: stable unique HTTPS issuer identifier. This is the JWT `iss`; the actual API Gateway JWKS URL is emitted separately.

Optional:
- `DatabaseSecretArn`: only an already-created staging secret ARN. If empty, the ECS task role receives no Secrets Manager permission. Do not create or attach a database secret until the dedicated PostgreSQL login and secret contents have been approved.

Outputs include the broker issuer, JWKS/challenge/credential URLs, ECS task role ARN, KMS key ARN, challenge table name, and the exact ARN of the third ECS task execution-role permissions boundary. Pass that boundary ARN, the exact existing ECR repository ARN, and the exact pre-created worker log-stream ARN pattern to `worker-execution-role-template.yaml`; its output role ARN is intended for a later reviewed task definition.

## Build and validation

Run from the repository root after dependencies are installed. The template's CodeUri resolves to the repository root; still run SAM lint/build locally before requesting any deployment review:

```bash
sam validate --lint --template-file infra/aws/ecs-worker-staging/broker-template.yaml
sam build --template-file infra/aws/ecs-worker-staging/broker-template.yaml
```

The SAM build uses the repository root as CodeUri and esbuild to bundle the Lambda handler with the pinned AWS SDK dependencies. Repository CI currently parses YAML and runs TypeScript/tests; it does not replace `sam validate --lint` or an AWS change-set review.

Deployment is deliberately not performed by this change. Before a future deployment, review the CloudFormation change set and the AWS account/region, ensure the target is a dedicated staging account or isolated staging boundary, confirm the exact issuer/audience/owner/project/subject/capabilities, and obtain explicit approval. Do not pass production identifiers or credentials.

## Node worker host composition

The host entrypoint first creates `createEcsWorkerAwsRuntime(...)`, then passes that runtime's `identityProvider`, `databaseSecretReader`, and `close()` into `runEcsNodePostgresWorkerHost(...)`. The caller must inject a real `pg.Pool` factory, the idempotent provider adapter, and the process signal emitter. The host itself constructs `PostgresWorkerDatabaseSessionProvider` against that pool and wires `PostgresWorkerTenantPersistenceAdapter`; the session provider checks PostgreSQL `session_user` and `current_user` against the exact dedicated LOGIN on each transaction. The pool factory receives the unmodified secret URL and must never log it; the URL's TLS mode is enforced by the secret reader. The helper uses a single-connection pool and closes it and the AWS SDK clients on every exit path. Missing DB secret returns `NOT_CONNECTED`; missing/denied workload identity prevents dispatch.

This is source-level composition only. The real `happy_worker_dispatch` PostgreSQL principal, approved tenant-persistence grants/RPC, concrete provider credentials/adapter, ECR image, task definition and service remain unprovisioned.

The ECS host rejects startup before reading the database secret unless the dedicated worker LOGIN name, trusted AWS runtime, bounded operation settings, idempotent dispatch provider, and matching reconciliation contract are valid. It constructs the worker persistence adapter internally rather than accepting a caller-supplied CRUD implementation. The SQL candidate still has no worker LOGIN EXECUTE grants; local integration and hosted activation remain separate gates.

`src/core/mission/ecs-worker-runtime-environment.ts` validates the complete worker-owned environment contract (same-region exact secret ARN, same-origin HTTPS broker endpoints, pinned identity metadata, exact DB hostname allowlist, dedicated `happy_worker_*` login, explicit bounded operation/tenant/poll/batch settings). Missing or malformed settings return `NOT_CONFIGURED`; no production/staging identifiers or permissive defaults are synthesized. Its contract tests are included in `test:ecs-worker-identity`.

## Worker task-definition gate

Do not author or register an ECS task definition until the worker has a reviewed, reproducible container build and a real process entrypoint. The current repository review did not locate a root or staging Dockerfile, and the host composition now wires the worker tenant-persistence RPC adapter internally but still requires a caller-provided idempotent-provider adapter. A task definition that merely starts the Next.js web application, or that invents placeholder adapters, would not be a working HAPPY worker.

Before a task-definition template is approved, settle and test:
- the worker-only Docker image build, immutable image digest, process entrypoint, signal handling, and non-root runtime;
- the concrete AWS runtime, JWKS verifier policy, approved tenant-grant source, reviewed worker persistence RPC candidate and exact staging grants, idempotent staging provider adapter, and bounded operation mode;
- exact broker URLs, issuer/audience/owner/project/subject/capabilities, exact staging database hostname/secret ARN, and the task-role/execution-role ARNs;
- pre-created encrypted log group and exact log-stream ARN pattern, CPU/memory sizing, ephemeral storage, health/readiness behavior, and stop timeout;
- approved VPC/subnets/security groups/egress path, region choice after measured database latency, and a one-task/no-autoscaling staging rollout.

Until these inputs exist, the separate execution-role template is the furthest safe IAM implementation. No task definition, ECS service, ECR repository/image, log group, network, database principal, secret, or deployment is implied by this source-only work.
 
## Runtime endpoints

- `POST /challenge` — AWS_IAM required; body: `{"protocol":"happy-worker-identity-v1"}`.
- `POST /credential` — AWS_IAM required; body: protocol, challengeId, nonce.
- `GET /jwks` — public read-only signing-key metadata only.

The ECS task definition must set `AWS_EC2_METADATA_DISABLED=true`; the worker credential adapter rejects static keys, profiles, web identity, full-URI credentials, and IMDS fallback. The API Gateway REST API must be the only Lambda invoke path. Do not add a Lambda Function URL or grant direct invoke access to application users. The Lambda's execution role is separate from the ECS task role.

## Important boundaries / not included

- The broker template does not create an ECS cluster, task definition, service, VPC, subnets, security groups, ECR repository/image, CloudWatch alarms, or task execution role. The separate execution-role template creates only that IAM role; it does not create or deploy a worker task/service. Those remaining resources require actual AWS account, network, image, resource-sizing and deployment inputs; do not invent them.
- It does not create the PostgreSQL worker LOGIN, Supabase RPC, grants, migrations, tenant fixtures, or database secret.
- The task role's optional secret permission and its attached boundary statement are scoped to the one exact ARN. For a customer-managed Secrets Manager KMS key, add a separately reviewed exact-key `kms:Decrypt` grant to both the role policy and its boundary. The broker Lambda role also has its own attached boundary; neither role shares a union boundary.
- The Lambda execution role policy is limited to DynamoDB PutItem/DeleteItem, KMS Sign/GetPublicKey, `ecs:DescribeTasks` constrained to task ARNs in the exact cluster, and its own log-write permissions. KMS Sign is restricted to RS256 / RAW message mode. The ECS task role trust policy is account-scoped; the broker additionally verifies the exact cluster/service/task family.
- The RSA KMS key uses manual key rotation. A safe future rotation must publish old and new public keys concurrently, wait out the maximum token lifetime and verifier JWKS cache, then retire the old key. The current single-key adapter does not automate overlapping-key rotation.
- API Gateway IAM authentication and Lambda request-context principal values must be verified with a real staging task role before any worker dispatch is enabled.
- No AWS deployment, DB access, live broker exchange, or worker dispatch is implied by passing repository tests.
