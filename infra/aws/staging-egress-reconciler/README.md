# HAPPY staging egress DNS reconciler

Status: source-only; not deployed. This package is limited to the isolated staging worker security group. It never changes production, the company website, or ingress.

## Fixed scope

- AWS account 388439401318, region ap-southeast-2
- VPC vpc-03cb6ee00972fe9b6, worker SG sg-020d8b5b34c74159c
- S3 gateway prefix list pl-6ca54005
- Supabase pooler aws-0-ap-northeast-1.pooler.supabase.com:5432
- Gemini, regional STS, ECR API/DKR, Secrets Manager, and CloudWatch Logs on TCP 443

The Lambda accepts no event-supplied hosts, ports, CIDRs, or resource IDs. It resolves all fixed destinations before mutation, accepts only globally routable IPv4 answers, caps answer counts, verifies the target SG/account/VPC and S3 prefix-list identity, tags rules it owns, adds desired rules before removing stale rules, and removes only its own tagged rules on DNS failure. If an EC2 add/revoke operation partially fails, it attempts to remove all managed rules and raises a distinct error if cleanup also fails. An unmanaged egress rule causes a hard stop. No ingress API is called.

## Offline tests

Run from this directory:

    python -m unittest -v test_lambda_function.py

Tests use only the Python standard library. The Lambda runtime supplies boto3.

## IAM review required before deployment

The role needs DescribeSecurityGroups, DescribeSecurityGroupRules, and DescribePrefixLists with Resource '*', because EC2 describe APIs do not support useful resource scoping. AuthorizeSecurityGroupEgress must be scoped to the exact security-group ARN and security-group-rule/*, with ec2:Vpc constrained to the staging VPC and aws:RequestTag/ManagedBy constrained to this reconciler. RevokeSecurityGroupEgress must be scoped to the exact security-group ARN. CloudWatch Logs write access must be scoped to the reconciler log group.

The EC2 Service Authorization Reference says security-group-rule resource-level permission for AuthorizeSecurityGroupEgress is enforced only when TagSpecifications are included. This code includes them. The exact policy must be tested with IAM simulation and a disposable security group before attachment. Do not grant ec2:*, ingress permissions, VPC mutation, IAM mutation, or broad network permissions.

## Deployment gates

1. Verify the regional S3 prefix-list ID/name and validate exact IAM permissions, including both resource types for tagged rule creation.
2. Run the 16 offline unit/mock tests and disposable-SG integration tests for DNS rotation, empty/private/IPv6/oversized answers, throttling, rule quota exhaustion, stale-rule removal, and retry after partial additive failure.
3. Use a dedicated Lambda role, 30-second timeout, 128 MB memory, and EventBridge schedule no more frequent than every five minutes. Restrict invocation to the schedule; never log secrets.
4. Verify recurring cost stays within the approved ₹1,000/month staging cap.
5. Only then deploy and prove changes affect only the dedicated staging SG. This source package does not authorize ECS task activation.
6. Separately prove Fargate public-IP routing, S3 image-layer access, TLS hostname validation, Supabase session_user/current_user identity, tenant grants, approval gates, lease fencing, crash recovery, idempotency, and provider smoke tests before worker activation.

No AWS resource is created or modified by these source files.
