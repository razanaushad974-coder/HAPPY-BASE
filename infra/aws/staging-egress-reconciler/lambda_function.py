"""Fail-closed DNS-to-security-group reconciler for HAPPY isolated staging."""
from __future__ import annotations
import ipaddress
import json
import socket
from typing import Any

REGION = "ap-southeast-2"
ACCOUNT_ID = "388439401318"
VPC_ID = "vpc-03cb6ee00972fe9b6"
SECURITY_GROUP_ID = "sg-020d8b5b34c74159c"
S3_PREFIX_LIST_ID = "pl-6ca54005"
S3_PREFIX_LIST_NAME = "com.amazonaws.ap-southeast-2.s3"
MANAGED_BY = "happy-staging-egress-reconciler"
RULE_DESCRIPTION = "happy-egress:v1:managed"
MAX_DNS_ADDRESSES_PER_HOST = 8
MAX_MANAGED_RULES = 45
MAX_SECURITY_GROUP_RULES = 60
TARGETS = (
    ("aws-0-ap-northeast-1.pooler.supabase.com", 5432),
    ("generativelanguage.googleapis.com", 443),
    ("sts.ap-southeast-2.amazonaws.com", 443),
    ("api.ecr.ap-southeast-2.amazonaws.com", 443),
    ("dkr.ecr.ap-southeast-2.amazonaws.com", 443),
    ("secretsmanager.ap-southeast-2.amazonaws.com", 443),
    ("logs.ap-southeast-2.amazonaws.com", 443),
)

class ReconcileError(RuntimeError):
    pass

def _resolve_public_ipv4(host: str, port: int, resolver=socket.getaddrinfo) -> set[str]:
    try:
        answers = resolver(host, port, type=socket.SOCK_STREAM)
    except Exception as exc:
        raise ReconcileError(f"DNS_LOOKUP_FAILED:{host}") from exc
    addresses: set[str] = set()
    for answer in answers:
        try:
            address = ipaddress.ip_address(answer[4][0])
        except (ValueError, IndexError, TypeError) as exc:
            raise ReconcileError(f"INVALID_DNS_ANSWER:{host}") from exc
        if address.version != 4:
            # IPv6 answers are ignored because the staging SG is IPv4-only.
            continue
        if not address.is_global:
            raise ReconcileError(f"NON_PUBLIC_DNS_ANSWER:{host}")
        addresses.add(str(address))
    if not addresses or len(addresses) > MAX_DNS_ADDRESSES_PER_HOST:
        raise ReconcileError(f"DNS_ANSWER_COUNT_INVALID:{host}")
    return addresses

def _rule_key(rule: dict[str, Any]):
    if not rule.get("IsEgress") or rule.get("IpProtocol") != "tcp":
        return None
    if rule.get("FromPort") != rule.get("ToPort"):
        return None
    port = rule.get("FromPort")
    if not isinstance(port, int):
        return None
    if rule.get("CidrIpv4"):
        return ("ipv4", port, port, rule["CidrIpv4"])
    if rule.get("PrefixListId"):
        return ("prefix-list", port, port, rule["PrefixListId"])
    return None

def _egress_rule_count(rules: list[dict[str, Any]]) -> int:
    return sum(1 for rule in rules if rule.get("IsEgress"))


def _is_managed(rule: dict[str, Any]) -> bool:
    tags = {tag.get("Key"): tag.get("Value") for tag in rule.get("Tags", [])}
    return tags.get("ManagedBy") == MANAGED_BY and rule.get("Description") == RULE_DESCRIPTION

def _permissions(key):
    kind, from_port, to_port, destination = key
    permission = {"IpProtocol": "tcp", "FromPort": from_port, "ToPort": to_port}
    if kind == "ipv4":
        permission["IpRanges"] = [{"CidrIp": destination, "Description": RULE_DESCRIPTION}]
    else:
        permission["PrefixListIds"] = [{"PrefixListId": destination, "Description": RULE_DESCRIPTION}]
    return permission

def _list_rules(ec2):
    paginator = ec2.get_paginator("describe_security_group_rules")
    rules = []
    for page in paginator.paginate(Filters=[{"Name": "group-id", "Values": [SECURITY_GROUP_ID]}]):
        rules.extend(page.get("SecurityGroupRules", []))
    return rules

def _revoke_managed(ec2, rules):
    managed = [rule["SecurityGroupRuleId"] for rule in rules if _is_managed(rule)]
    for rule_id in managed:
        ec2.revoke_security_group_egress(GroupId=SECURITY_GROUP_ID, SecurityGroupRuleIds=[rule_id])
    return len(managed)

def _validate_target_group(ec2):
    groups = ec2.describe_security_groups(GroupIds=[SECURITY_GROUP_ID]).get("SecurityGroups", [])
    if len(groups) != 1 or groups[0].get("GroupId") != SECURITY_GROUP_ID or groups[0].get("VpcId") != VPC_ID or groups[0].get("OwnerId") != ACCOUNT_ID:
        raise ReconcileError("WORKER_SECURITY_GROUP_IDENTITY_MISMATCH")
    prefix_lists = ec2.describe_prefix_lists(
        Filters=[{"Name": "prefix-list-id", "Values": [S3_PREFIX_LIST_ID]}]
    ).get("PrefixLists", [])
    if len(prefix_lists) != 1 or prefix_lists[0].get("PrefixListId") != S3_PREFIX_LIST_ID or prefix_lists[0].get("PrefixListName") != S3_PREFIX_LIST_NAME:
        raise ReconcileError("S3_PREFIX_LIST_IDENTITY_MISMATCH")

def _desired_rules(resolver=socket.getaddrinfo):
    desired = {("prefix-list", 443, 443, S3_PREFIX_LIST_ID)}
    for host, port in TARGETS:
        for address in _resolve_public_ipv4(host, port, resolver):
            desired.add(("ipv4", port, port, f"{address}/32"))
    if len(desired) > MAX_MANAGED_RULES:
        raise ReconcileError("MANAGED_RULE_LIMIT_EXCEEDED")
    return desired

def reconcile(ec2, resolver=socket.getaddrinfo):
    _validate_target_group(ec2)
    try:
        desired = _desired_rules(resolver)
    except ReconcileError:
        # DNS failure: remove only this reconciler's rules; never touch ingress or untagged rules.
        _revoke_managed(ec2, _list_rules(ec2))
        raise

    current = _list_rules(ec2)
    unmanaged = [rule for rule in current if rule.get("IsEgress") and not _is_managed(rule)]
    if unmanaged:
        raise ReconcileError("UNMANAGED_EGRESS_RULE_PRESENT")

    existing = {
        _rule_key(rule): rule for rule in current
        if _is_managed(rule) and _rule_key(rule) is not None
    }
    managed_ids = {rule["SecurityGroupRuleId"] for rule in current if _is_managed(rule)}
    missing = desired - set(existing)
    if _egress_rule_count(current) + len(missing) > MAX_SECURITY_GROUP_RULES:
        raise ReconcileError("SECURITY_GROUP_RULE_HEADROOM_EXHAUSTED")

    added = 0
    retained_ids = {
        rule["SecurityGroupRuleId"] for key, rule in existing.items() if key in desired
    }
    stale_ids = sorted(managed_ids - retained_ids)
    try:
        for key in sorted(missing):
            ec2.authorize_security_group_egress(
                GroupId=SECURITY_GROUP_ID,
                IpPermissions=[_permissions(key)],
                TagSpecifications=[{"ResourceType": "security-group-rule", "Tags": [
                    {"Key": "ManagedBy", "Value": MANAGED_BY},
                    {"Key": "Environment", "Value": "staging"},
                    {"Key": "Project", "Value": "HAPPY"},
                ]}],
            )
            added += 1

        for rule_id in stale_ids:
            ec2.revoke_security_group_egress(GroupId=SECURITY_GROUP_ID, SecurityGroupRuleIds=[rule_id])
    except Exception as exc:
        # Remove every rule owned by this reconciler after a partial mutation.
        try:
            _revoke_managed(ec2, _list_rules(ec2))
        except Exception as cleanup_exc:
            raise ReconcileError("EC2_MUTATION_FAILED_AND_CLEANUP_FAILED") from cleanup_exc
        raise ReconcileError("EC2_MUTATION_FAILED_CLEANED_UP") from exc

    return {"status": "reconciled", "desired_rule_count": len(desired),
            "added_rule_count": added, "removed_rule_count": len(stale_ids)}

def lambda_handler(event, context):
    import boto3  # Available in the AWS Lambda Python runtime; kept lazy for offline tests.
    if isinstance(event, dict) and event.get("detail") not in (None, {}):
        raise ReconcileError("CUSTOM_EVENT_DETAIL_NOT_ALLOWED")
    identity = boto3.client("sts", region_name=REGION).get_caller_identity()
    if identity.get("Account") != ACCOUNT_ID:
        raise ReconcileError("AWS_ACCOUNT_IDENTITY_MISMATCH")
    return reconcile(boto3.client("ec2", region_name=REGION))
