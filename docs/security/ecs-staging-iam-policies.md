# HAPPY staging IAM policy set and architecture gate

**Status: policy drafts for review only. No IAM roles, policies, boundaries, or AWS resources have been created.**

This document defines the minimum permissions for the three distinct staging roles. Replace every `<...>` placeholder with a reviewed, exact ARN before a future change set. Never use production ARNs or credentials in staging.

## 1. Role separation

| Role | Used by | Responsibility | Must not do |
|---|---|---|---|
| `happy-staging-worker-task` | HAPPY Node.js container | Invoke only the broker's challenge/credential routes; read one exact staging DB secret | Pull images, write logs, access DynamoDB/KMS directly, administer IAM |
| `happy-staging-worker-execution` | ECS/Fargate agent | Pull one ECR image and write the worker's CloudWatch log stream | Read the DB secret or call application APIs |
| `happy-staging-worker-broker-lambda` | Lambda service | Atomically write/consume challenge items, attest tasks, sign RS256 tokens, write its logs | Read DB secrets, administer IAM, access tenant data |

The ECS task role and task execution role are not interchangeable. The application receives task-role credentials; the ECS/Fargate agent uses the execution role. See [AWS ECS IAM role guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/ecs-iam-role-overview.html) and [task execution role guidance](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/task_execution_IAM_role.html).

## 2. Trust policies

### ECS task role and ECS task execution role

Use this trust policy for each of the two ECS roles. ECS does not support narrowing `aws:SourceArn` to one cluster for this trust relationship; the broker independently attests the exact cluster, service, Fargate launch type, and task-definition family.

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "EcsTasksOnlyFromThisAccount",
    "Effect": "Allow",
    "Principal": { "Service": "ecs-tasks.amazonaws.com" },
    "Action": "sts:AssumeRole",
    "Condition": {
      "StringEquals": { "aws:SourceAccount": "<AWS_ACCOUNT_ID>" },
      "ArnLike": {
        "aws:SourceArn": "arn:aws:ecs:<AWS_REGION>:<AWS_ACCOUNT_ID>:*"
      }
    }
  }]
}
```

### Broker Lambda execution role

```json
{
  "Version": "2012-10-17",
  "Statement": [{
    "Sid": "LambdaServiceForThisAccount",
    "Effect": "Allow",
    "Principal": { "Service": "lambda.amazonaws.com" },
    "Action": "sts:AssumeRole",
    "Condition": {
      "StringEquals": { "aws:SourceAccount": "<AWS_ACCOUNT_ID>" },
      "ArnLike": {
        "aws:SourceArn": "arn:aws:lambda:<AWS_REGION>:<AWS_ACCOUNT_ID>:function:happy-staging-worker-identity-broker"
      }
    }
  }]
}
```

## 3. ECS task role identity policy

The worker calls only the two IAM-authenticated API Gateway routes. The optional secret statement must be omitted until the dedicated staging PostgreSQL LOGIN is independently approved and the exact secret exists.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "InvokeOnlyTheStagingIdentityBroker",
      "Effect": "Allow",
      "Action": "execute-api:Invoke",
      "Resource": [
        "arn:aws:execute-api:<AWS_REGION>:<AWS_ACCOUNT_ID>:<API_ID>/staging/POST/challenge",
        "arn:aws:execute-api:<AWS_REGION>:<AWS_ACCOUNT_ID>:<API_ID>/staging/POST/credential"
      ]
    }
  ]
}
```

Only after the dedicated staging PostgreSQL LOGIN and exact secret are independently approved, add this separate statement to the task role policy:

```json
{
  "Sid": "ReadOnlyTheExactStagingDatabaseSecret",
  "Effect": "Allow",
  "Action": "secretsmanager:GetSecretValue",
  "Resource": "<EXACT_STAGING_DATABASE_SECRET_ARN>"
}
```

If—and only if—the secret uses a customer-managed KMS key, also add the following separate statement to the task role and update the KMS key policy. Do not add it for the AWS-managed Secrets Manager key.

```json
{
  "Sid": "DecryptOnlyThisSecretThroughSecretsManager",
  "Effect": "Allow",
  "Action": "kms:Decrypt",
  "Resource": "<EXACT_SECRETS_MANAGER_KMS_KEY_ARN>",
  "Condition": {
    "StringEquals": {
      "kms:ViaService": "secretsmanager.<AWS_REGION>.amazonaws.com",
      "kms:EncryptionContext:SecretARN": "<EXACT_STAGING_DATABASE_SECRET_ARN>"
    }
  }
}
```

No `aws:PrincipalTag/TaskId` condition is used. ECS task resource tags are not automatically IAM principal session tags. Task-specific identity is enforced by the broker's authenticated task-role principal plus live `ecs:DescribeTasks` attestation; DynamoDB one-time use is enforced by conditional `PutItem` and conditional `DeleteItem` expressions in the broker code.

## 4. ECS task execution role identity policy

This policy is for the ECS/Fargate agent, not the application container. The ECR actions are limited to one repository; the authorization-token action requires `Resource: "*"`. The log group is pre-created by infrastructure, so `logs:CreateLogGroup` is not granted.

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "GetEcrAuthorizationToken",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "PullOnlyTheHappystagingWorkerImage",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage"
      ],
      "Resource": "<EXACT_STAGING_ECR_REPOSITORY_ARN>"
    },
    {
      "Sid": "WriteOnlyTheWorkerLogStreams",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "<EXACT_WORKER_LOG_STREAM_ARN_PATTERN>"
    }
  ]
}
```

Do not attach `AmazonECSTaskExecutionRolePolicy` blindly if a narrower inline policy is used. Do not grant this role `secretsmanager:GetSecretValue`; the application retrieves its DB secret through the task role at runtime.

## 5. Broker Lambda execution role identity policy

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "CreateAndAtomicallyConsumeOnlyBrokerChallenges",
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:DeleteItem"
      ],
      "Resource": "<EXACT_CHALLENGE_TABLE_ARN>"
    },
    {
      "Sid": "DescribeTasksOnlyInTheExpectedCluster",
      "Effect": "Allow",
      "Action": "ecs:DescribeTasks",
      "Resource": "arn:aws:ecs:<AWS_REGION>:<AWS_ACCOUNT_ID>:task/*/*",
      "Condition": {
        "ArnEquals": {
          "ecs:cluster": "<EXACT_STAGING_CLUSTER_ARN>"
        }
      }
    },
    {
      "Sid": "SignOnlyWithTheBrokerRs256Key",
      "Effect": "Allow",
      "Action": "kms:Sign",
      "Resource": "<EXACT_BROKER_KMS_KEY_ARN>",
      "Condition": {
        "StringEquals": {
          "kms:SigningAlgorithm": "RSASSA_PKCS1_V1_5_SHA_256",
          "kms:MessageType": "RAW"
        }
      }
    },
    {
      "Sid": "ReadOnlyTheBrokerPublicKey",
      "Effect": "Allow",
      "Action": "kms:GetPublicKey",
      "Resource": "<EXACT_BROKER_KMS_KEY_ARN>"
    },
    {
      "Sid": "WriteOnlyBrokerLambdaLogStreams",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "<EXACT_BROKER_LOG_STREAM_ARN_PATTERN>"
    }
  ]
}
```

The ECS service authorization reference supports task resource ARNs and the `ecs:cluster` condition for `DescribeTasks`; retain both restrictions. KMS signing is restricted to the exact key, RS256-compatible signing algorithm, and raw message mode. See [ECS IAM examples](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/security_iam_id-based-policy-examples.html), [ECS service authorization](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonelasticcontainerservice.html), and [KMS signing condition keys](https://docs.aws.amazon.com/kms/latest/developerguide/conditions-kms.html).

## 6. Role-specific permissions boundaries

A permissions boundary is a maximum-permission ceiling, not a grant. Use **three separate boundaries**, one per role. Do not attach a shared boundary that allows the union of all three roles' permissions. Each boundary below mirrors only the corresponding role's intended permission surface.

The boundary must be attached when the role is created. Exact resource placeholders must be replaced before use. The task-role database-secret statement and its matching boundary statement are conditional: include both only after the dedicated PostgreSQL LOGIN and exact secret are independently approved. If the secret uses a customer-managed KMS key, add the narrowly scoped `kms:Decrypt` statement to both the task role policy and task-role boundary; do not add it for the AWS-managed Secrets Manager key.

### 6.1 ECS task role boundary

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BoundaryInvokeOnlyStagingBroker",
      "Effect": "Allow",
      "Action": "execute-api:Invoke",
      "Resource": [
        "arn:aws:execute-api:<AWS_REGION>:<AWS_ACCOUNT_ID>:<API_ID>/staging/POST/challenge",
        "arn:aws:execute-api:<AWS_REGION>:<AWS_ACCOUNT_ID>:<API_ID>/staging/POST/credential"
      ]
    },
    {
      "Sid": "BoundaryReadOnlyExactStagingDatabaseSecret",
      "Effect": "Allow",
      "Action": "secretsmanager:GetSecretValue",
      "Resource": "<EXACT_STAGING_DATABASE_SECRET_ARN>"
    }
  ]
}
```

Optional customer-managed Secrets Manager KMS key statement (include only under the condition described above):

```json
{
  "Sid": "BoundaryDecryptOnlyDatabaseSecretThroughSecretsManager",
  "Effect": "Allow",
  "Action": "kms:Decrypt",
  "Resource": "<EXACT_SECRETS_MANAGER_KMS_KEY_ARN>",
  "Condition": {
    "StringEquals": {
      "kms:ViaService": "secretsmanager.<AWS_REGION>.amazonaws.com",
      "kms:EncryptionContext:SecretARN": "<EXACT_STAGING_DATABASE_SECRET_ARN>"
    }
  }
}
```

### 6.2 ECS task execution role boundary

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BoundaryGetEcrAuthorizationToken",
      "Effect": "Allow",
      "Action": "ecr:GetAuthorizationToken",
      "Resource": "*"
    },
    {
      "Sid": "BoundaryPullOnlyStagingWorkerImage",
      "Effect": "Allow",
      "Action": [
        "ecr:BatchCheckLayerAvailability",
        "ecr:GetDownloadUrlForLayer",
        "ecr:BatchGetImage"
      ],
      "Resource": "<EXACT_STAGING_ECR_REPOSITORY_ARN>"
    },
    {
      "Sid": "BoundaryWriteOnlyWorkerLogStreams",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "<EXACT_WORKER_LOG_STREAM_ARN_PATTERN>"
    }
  ]
}
```

### 6.3 Broker Lambda execution role boundary

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BoundaryCreateAndConsumeBrokerChallenges",
      "Effect": "Allow",
      "Action": [
        "dynamodb:PutItem",
        "dynamodb:DeleteItem"
      ],
      "Resource": "<EXACT_CHALLENGE_TABLE_ARN>"
    },
    {
      "Sid": "BoundaryDescribeTasksOnlyInExpectedCluster",
      "Effect": "Allow",
      "Action": "ecs:DescribeTasks",
      "Resource": "arn:aws:ecs:<AWS_REGION>:<AWS_ACCOUNT_ID>:task/*/*",
      "Condition": {
        "ArnEquals": {
          "ecs:cluster": "<EXACT_STAGING_CLUSTER_ARN>"
        }
      }
    },
    {
      "Sid": "BoundarySignOnlyWithBrokerRs256Key",
      "Effect": "Allow",
      "Action": "kms:Sign",
      "Resource": "<EXACT_BROKER_KMS_KEY_ARN>",
      "Condition": {
        "StringEquals": {
          "kms:SigningAlgorithm": "RSASSA_PKCS1_V1_5_SHA_256",
          "kms:MessageType": "RAW"
        }
      }
    },
    {
      "Sid": "BoundaryReadOnlyBrokerPublicKey",
      "Effect": "Allow",
      "Action": "kms:GetPublicKey",
      "Resource": "<EXACT_BROKER_KMS_KEY_ARN>"
    },
    {
      "Sid": "BoundaryWriteOnlyBrokerLambdaLogStreams",
      "Effect": "Allow",
      "Action": [
        "logs:CreateLogStream",
        "logs:PutLogEvents"
      ],
      "Resource": "<EXACT_BROKER_LOG_STREAM_ARN_PATTERN>"
    }
  ]
}
```

None of the three boundaries grants IAM administration, `iam:PassRole`, `sts:AssumeRole`, database administration, DynamoDB query/scan, or cross-role permissions. The ECR authorization-token action is the only `Resource: "*"` exception in these boundaries because that API does not support repository-level resource scoping. The deployment principal must separately be restricted to these exact role names, these exact boundary ARNs, and service-specific `iam:PassRole`; that deployment-principal policy is outside these runtime-role boundaries.

Do not add a broad `aws:RequestedRegion` explicit deny: global or partition-level operations can omit that condition key. A permissions boundary does not protect roles to which it is not attached. Access Analyzer validation and IAM policy simulation are currently unavailable under the reported organization SCP; these are source-reviewed policy drafts, not AWS-validated policies.

### 6.4 Template attachment status

The staging broker template now creates two distinct managed permissions boundaries and attaches them directly through each role's `PermissionsBoundary` property:

- `EcsWorkerTaskPermissionsBoundary` is attached to `EcsWorkerTaskRole`. It permits only the two exact IAM-authenticated broker routes and, conditionally, `secretsmanager:GetSecretValue` for the exact `DatabaseSecretArn` parameter. The conditional secret statement is present in both the task role's identity policy and its boundary only when the parameter is supplied.
- `BrokerLambdaExecutionPermissionsBoundary` is attached to `BrokerLambdaExecutionRole`. It mirrors the Lambda's scoped DynamoDB challenge operations, cluster-constrained ECS task description, exact-key RS256 KMS signing/public-key read, and own log-stream writes.

The broker template now creates a third, separate ECS task execution-role boundary. It permits ECR authorization-token retrieval and conditionally permits image-layer pulls only from the exact `WorkerEcrRepositoryArn` and log writes only to the exact `WorkerLogStreamArnPattern`. Both parameters default to empty; the corresponding resource-scoped statements are omitted until exact existing ARNs are supplied. The template deliberately does not create or attach an execution role. The future worker-host infrastructure stack must attach `EcsWorkerTaskExecutionPermissionsBoundary` to that role at creation time. Do not treat the execution role as covered until the attachment is implemented and verified. The broker template also remains unprovisioned; this is a source change, not proof of live IAM attachment or AWS policy validation.

## 7. Network and region decision

**Preferred candidate for database-heavy staging: `ap-northeast-1` (Tokyo), pending a measured probe.** Supabase staging is in Tokyo. Keeping the worker in the same region should reduce the database network path, but this is not yet measured and the Supabase endpoint is still a third-party public endpoint. Do not state a measured RTT until a probe has been run from the actual Fargate network path.

The AWS assistant's report estimated approximately USD 138.31/month for Sydney and USD 147.82/month for Tokyo for its proposed hybrid design. Treat those as estimates from that report, not a verified bill or quote; the approximately USD 9.51/month difference is not enough by itself to decide the region if sequential database round trips dominate worker latency. Before selecting a region, run a small approved network-only probe from a disposable task in each candidate region and compare DNS, TCP connect, TLS handshake, and PostgreSQL `SELECT 1` latency through the exact Supabase pooler endpoint.

**Network shape (after approval only):**
- Worker tasks in private subnets across at least two AZs; no public IP.
- One NAT Gateway is a lower-cost staging option but creates an AZ dependency and can incur cross-AZ transfer. For HA, use one NAT Gateway per AZ and route each private subnet to its same-AZ NAT.
- Keep the broker Lambda outside the VPC unless it needs private resources; it calls regional AWS APIs and does not need worker-subnet egress.
- Consider ECR API + ECR Docker interface endpoints, an S3 gateway endpoint for image layers, CloudWatch Logs and Secrets Manager interface endpoints. DynamoDB gateway endpoint is only needed for VPC callers; the current worker does not call DynamoDB directly.
- Do not add KMS, DynamoDB, or STS interface endpoints merely because the broker Lambda uses those services: the Lambda is not in the worker VPC. Add endpoints only if a VPC-attached workload actually calls that service.
- The current regional API Gateway endpoint is public. The worker needs controlled HTTPS egress to it and to the approved Supabase pooler; a private subnet without NAT or another approved egress path cannot reach either public endpoint.

The earlier idea of five interface endpoints including KMS and STS is therefore not the default for this topology. Recalculate actual per-AZ endpoint and NAT charges against the chosen region and AZ count before approval.

## 8. Deployment blockers and verification gates

1. Confirm the AWS region with a measured Tokyo-vs-Sydney network probe; do not provision in the console's currently selected region by accident.
2. Create the worker ECR repository and immutable image; scan the image and run as non-root.
3. Create a separate ECS task execution role and task definition; the current broker SAM template does not create the execution role, ECS cluster, worker service, VPC, or subnets.
4. Validate the broker CloudFormation/SAM template with `sam validate --lint` and a reviewed change set. The template must not be deployed as-is until its intrinsic substitutions and build context are validated.
5. Verify API Gateway IAM request-context principal with a real staging task role; do not infer it from a unit test.
6. Verify broker challenge creation and conditional consumption against a real DynamoDB table; verify KMS RS256 signature and JWKS retrieval live.
7. Provision the dedicated staging PostgreSQL LOGIN only through a reviewed DBA procedure. Verify `session_user` and `current_user` read-only before enabling dispatch.
8. Supply and review the tenant persistence adapter and idempotent provider adapter.
9. Run the approved one-batch smoke test and tenant isolation / lease fencing / crash recovery tests before any bounded polling.
10. Keep all changes staging-only. Production requires separate explicit approval.

**Current status remains NO-GO for deployment.** This policy document is design material; it does not authorize AWS or Supabase changes.

## 9. Source-code-backed permission verification (read-only review)

Reviewed on 2026-12-03 against the current branch source:

- `src/core/mission/aws-ecs-identity-broker-adapters.ts`: challenge creation sends DynamoDB `PutItemCommand` with `attribute_not_exists(challengeId)`; challenge consumption sends `DeleteItemCommand` keyed by `challengeId` with a conditional principal/nonce/expiry expression. The adapter contains no `QueryCommand`, `GetItemCommand`, scan, or GSI access.
- `src/core/mission/ecs-worker-identity-broker.ts`: the broker exposes `GET /jwks`; it also calls `getPublicJwk()` when constructing the JWT header's `kid` for credential issuance.
- `src/core/mission/aws-ecs-identity-broker-adapters.ts`: `KmsEcsBrokerSigningKey.getPublicJwk()` sends `GetPublicKeyCommand`; `signRs256()` sends `SignCommand`.
- `src/core/mission/ecs-worker-identity-broker-lambda.ts`: these adapters are composed inside the Lambda handler. The ECS worker does not instantiate these DynamoDB/KMS adapters.

**Resulting Lambda identity-policy actions supported by the inspected code:** `dynamodb:PutItem`, `dynamodb:DeleteItem`, `ecs:DescribeTasks`, `kms:Sign`, and `kms:GetPublicKey`, plus its scoped log-write actions. No `dynamodb:Query`, GSI ARN, `GetItem`, or `Scan` permission is justified by this implementation.

**JWKS decision:** Lambda Broker is the JWKS endpoint. Keep `kms:GetPublicKey` in the Lambda execution role identity policy; do not grant it in the ECS task role or ECS task execution role identity policies. The Lambda-specific permissions boundary allows the public-key action only for the Lambda role; neither ECS role boundary includes it.

This is a source review, not a live AWS permission test. IAM Access Analyzer policy validation and IAM policy simulation remain unavailable under the reported organization SCP. No AWS account changes were performed by this review.
