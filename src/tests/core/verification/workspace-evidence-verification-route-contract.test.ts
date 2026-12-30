import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const evidenceRoute = readFileSync("src/app/api/workspace/evidence/route.ts", "utf8");
const verificationRoute = readFileSync("src/app/api/workspace/verifications/route.ts", "utf8");
const verificationRequestRoute = readFileSync("src/app/api/workspace/verifications/requests/route.ts", "utf8");
const evidenceService = readFileSync("src/core/evidence/async-service.ts", "utf8");
const verificationService = readFileSync("src/core/verification/async-service.ts", "utf8");

for (const route of [evidenceRoute, verificationRoute, verificationRequestRoute]) {
  assert.match(route, /resolveSupabaseRequestTenantContext/);
  assert.match(route, /createClient\(\)/);
  assert.match(route, /tenant\.context\.actor\.userId/);
  assert.match(route, /SupabaseTenantPersistenceAdapter/);
  assert.match(route, /readBoundedJsonRequest/);
  assert.match(route, /ORIGIN_NOT_ALLOWED/);
  assert.match(route, /UNSUPPORTED_MEDIA_TYPE/);
  assert.match(route, /TENANT_ACCESS_DENIED/);
  assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);
  assert.doesNotMatch(route, /body\.userId|body\.role|body\.approved|body\.status/);
}
assert.match(evidenceRoute, /new AsyncEvidenceService\(state\)\.capture/);
assert.match(evidenceRoute, /EVIDENCE_BINDING_REJECTED/);
// Browser callers may submit human evidence only. Automated evidence must be
// captured by trusted server-side adapters and cannot be self-attested by HTTP.
assert.match(evidenceRoute, /body\.source !== "HUMAN"/);
assert.match(evidenceRoute, /source: "HUMAN"/);
assert.doesNotMatch(evidenceRoute, /EVIDENCE_SOURCES/);
assert.match(evidenceService, /verificationRequestId/);
assert.match(evidenceService, /executionRequestId/);
assert.match(evidenceService, /transactionState\.evidence<Evidence>\(\)\.create/);
assert.match(verificationRequestRoute, /new AsyncVerificationService\(state\)\.registerRequest/);
assert.match(verificationRequestRoute, /VERIFICATION_BINDING_REJECTED/);
assert.match(verificationRequestRoute, /criteria\.some\(\(criterion\) => criterion\.required\)/);
assert.match(verificationRoute, /new AsyncVerificationService\(state\)\.verify/);
assert.match(verificationRoute, /const completionAuthorized = result\.status === "PASSED" && result\.confidence === "HIGH";/);
assert.match(verificationRoute, /VERIFICATION_REQUEST_NOT_FOUND/);
assert.match(verificationService, /SEMANTIC_VERIFIER_NOT_CONNECTED/);
assert.match(verificationService, /transactionState\.verification<VerificationResult>\(\)\.create/);
assert.match(verificationService, /this\.matchesRequest\(item\.data, request\)/);

console.log("Authenticated evidence and verification route contracts: PASS");
