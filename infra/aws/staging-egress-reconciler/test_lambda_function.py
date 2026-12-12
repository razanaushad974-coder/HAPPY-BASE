import unittest
import lambda_function as target

def answer(ip):
    return [(None, None, None, None, (ip, 443))]

class ResolverTests(unittest.TestCase):
    def test_public_ipv4_allowed(self):
        self.assertEqual(target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: answer("8.8.8.8")), {"8.8.8.8"})
    def test_private_ipv4_rejected(self):
        with self.assertRaisesRegex(target.ReconcileError, "NON_PUBLIC"):
            target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: answer("10.0.0.1"))
    def test_ipv6_only_answer_rejected_as_no_ipv4(self):
        with self.assertRaisesRegex(target.ReconcileError, "ANSWER_COUNT"):
            target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: answer("2606:4700:4700::1111"))
    def test_dual_stack_keeps_public_ipv4_and_ignores_ipv6(self):
        values = answer("8.8.8.8") + answer("2606:4700:4700::1111")
        self.assertEqual(target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: values), {"8.8.8.8"})
    def test_empty_answers_rejected(self):
        with self.assertRaisesRegex(target.ReconcileError, "ANSWER_COUNT"):
            target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: [])
    def test_too_many_answers_rejected(self):
        values = [answer(f"8.8.8.{n}")[0] for n in range(1, 10)]
        with self.assertRaisesRegex(target.ReconcileError, "ANSWER_COUNT"):
            target._resolve_public_ipv4("x.test", 443, lambda *_a, **_k: values)
    def test_dns_failure_rejected(self):
        def fail(*_a, **_k):
            raise OSError("resolver down")
        with self.assertRaisesRegex(target.ReconcileError, "DNS_LOOKUP_FAILED"):
            target._resolve_public_ipv4("x.test", 443, fail)

class RuleTests(unittest.TestCase):
    def test_rule_requires_tag_and_description(self):
        rule = {"Description": target.RULE_DESCRIPTION, "Tags": [{"Key": "ManagedBy", "Value": target.MANAGED_BY}]}
        self.assertTrue(target._is_managed(rule))
        rule["Tags"] = []
        self.assertFalse(target._is_managed(rule))
    def test_ipv4_rule_key(self):
        rule = {"IsEgress": True, "IpProtocol": "tcp", "FromPort": 443, "ToPort": 443, "CidrIpv4": "8.8.8.8/32"}
        self.assertEqual(target._rule_key(rule), ("ipv4", 443, 443, "8.8.8.8/32"))
    def test_ingress_rules_do_not_consume_egress_quota(self):
        rules = [{"IsEgress": False}, {"IsEgress": True}, {"IsEgress": True}]
        self.assertEqual(target._egress_rule_count(rules), 2)
    def test_ingress_and_all_protocol_rules_ignored(self):
        self.assertIsNone(target._rule_key({"IsEgress": False, "IpProtocol": "tcp"}))
        self.assertIsNone(target._rule_key({"IsEgress": True, "IpProtocol": "-1"}))


class FakePaginator:
    def __init__(self, client):
        self.client = client
    def paginate(self, **_kwargs):
        yield {"SecurityGroupRules": list(self.client.rules)}

class FakeEc2:
    def __init__(self, rules=None):
        self.rules = list(rules or [])
        self.operations = []
        self.next_id = 1
    def describe_security_groups(self, **_kwargs):
        return {"SecurityGroups": [{
            "GroupId": target.SECURITY_GROUP_ID,
            "VpcId": target.VPC_ID,
            "OwnerId": target.ACCOUNT_ID,
        }]}
    def describe_prefix_lists(self, **_kwargs):
        return {"PrefixLists": [{
            "PrefixListId": target.S3_PREFIX_LIST_ID,
            "PrefixListName": target.S3_PREFIX_LIST_NAME,
        }]}
    def get_paginator(self, _name):
        return FakePaginator(self)
    def authorize_security_group_egress(self, **kwargs):
        self.operations.append(("authorize", kwargs))
        tags = kwargs["TagSpecifications"][0]["Tags"]
        for permission in kwargs["IpPermissions"]:
            destinations = permission.get("IpRanges") or permission.get("PrefixListIds") or []
            for destination in destinations:
                rule = {
                    "SecurityGroupRuleId": f"sgr-test-{self.next_id}",
                    "IsEgress": True,
                    "IpProtocol": permission["IpProtocol"],
                    "FromPort": permission["FromPort"],
                    "ToPort": permission["ToPort"],
                    "Description": target.RULE_DESCRIPTION,
                    "Tags": tags,
                }
                if "CidrIp" in destination:
                    rule["CidrIpv4"] = destination["CidrIp"]
                else:
                    rule["PrefixListId"] = destination["PrefixListId"]
                self.rules.append(rule)
                self.next_id += 1
    def revoke_security_group_egress(self, **kwargs):
        self.operations.append(("revoke", kwargs))
        ids = set(kwargs["SecurityGroupRuleIds"])
        self.rules = [rule for rule in self.rules if rule.get("SecurityGroupRuleId") not in ids]

def public_resolver(host, port, **_kwargs):
    ip = "8.8.8.8" if port == 443 else "1.1.1.1"
    return [(None, None, None, None, (ip, port))]


class FailingAuthorizeFakeEc2(FakeEc2):
    def __init__(self):
        super().__init__()
        self.authorize_calls = 0
    def authorize_security_group_egress(self, **kwargs):
        self.authorize_calls += 1
        if self.authorize_calls == 2:
            self.operations.append(("authorize_failed", kwargs))
            raise RuntimeError("simulated EC2 throttling")
        return super().authorize_security_group_egress(**kwargs)

class ReconcileTests(unittest.TestCase):
    def test_adds_only_tagged_egress_rules(self):
        ec2 = FakeEc2()
        result = target.reconcile(ec2, public_resolver)
        self.assertEqual(result["status"], "reconciled")
        self.assertEqual(result["added_rule_count"], 3)
        self.assertTrue(all(op[0] == "authorize" for op in ec2.operations))
        self.assertTrue(all(op[1]["TagSpecifications"][0]["ResourceType"] == "security-group-rule" for op in ec2.operations))
        self.assertEqual(len([r for r in ec2.rules if r.get("IsEgress")]), 3)

    def test_unmanaged_egress_aborts_without_mutation(self):
        ec2 = FakeEc2([{
            "SecurityGroupRuleId": "sgr-unmanaged",
            "IsEgress": True, "IpProtocol": "-1",
        }])
        with self.assertRaisesRegex(target.ReconcileError, "UNMANAGED_EGRESS_RULE_PRESENT"):
            target.reconcile(ec2, public_resolver)
        self.assertEqual(ec2.operations, [])

    def test_dns_failure_revokes_managed_rules_only(self):
        managed = {
            "SecurityGroupRuleId": "sgr-managed",
            "IsEgress": True, "IpProtocol": "tcp",
            "FromPort": 443, "ToPort": 443, "CidrIpv4": "8.8.8.8/32",
            "Description": target.RULE_DESCRIPTION,
            "Tags": [{"Key": "ManagedBy", "Value": target.MANAGED_BY}],
        }
        ingress = {
            "SecurityGroupRuleId": "sgr-ingress",
            "IsEgress": False, "IpProtocol": "tcp",
            "FromPort": 443, "ToPort": 443,
        }
        ec2 = FakeEc2([managed, ingress])
        def fail(*_args, **_kwargs):
            raise OSError("DNS unavailable")
        with self.assertRaisesRegex(target.ReconcileError, "DNS_LOOKUP_FAILED"):
            target.reconcile(ec2, fail)
        self.assertEqual([r["SecurityGroupRuleId"] for r in ec2.rules], ["sgr-ingress"])
        self.assertEqual([op[0] for op in ec2.operations], ["revoke"])


    def test_partial_ec2_mutation_failure_cleans_up_managed_rules(self):
        ec2 = FailingAuthorizeFakeEc2()
        with self.assertRaisesRegex(target.ReconcileError, "EC2_MUTATION_FAILED_CLEANED_UP"):
            target.reconcile(ec2, public_resolver)
        self.assertFalse(any(target._is_managed(rule) for rule in ec2.rules))
        self.assertEqual(ec2.operations[-1][0], "revoke")

    def test_dns_rotation_adds_before_removing_stale_rule(self):
        stale = {
            "SecurityGroupRuleId": "sgr-stale",
            "IsEgress": True, "IpProtocol": "tcp",
            "FromPort": 443, "ToPort": 443, "CidrIpv4": "9.9.9.9/32",
            "Description": target.RULE_DESCRIPTION,
            "Tags": [{"Key": "ManagedBy", "Value": target.MANAGED_BY}],
        }
        ec2 = FakeEc2([stale])
        target.reconcile(ec2, public_resolver)
        names = [op[0] for op in ec2.operations]
        self.assertIn("authorize", names)
        self.assertEqual(names[-1], "revoke")
        self.assertTrue(any(rule.get("CidrIpv4") == "8.8.8.8/32" for rule in ec2.rules))


if __name__ == "__main__":
    unittest.main()
