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

if __name__ == "__main__":
    unittest.main()
