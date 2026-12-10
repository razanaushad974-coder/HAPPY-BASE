import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261210100000_0029_restrict_generic_system_record_creation.sql",
), "utf8");

assert.match(sql, /CREATE OR REPLACE FUNCTION public\.happy_create_tenant_record\(/i);
assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(p_organization_id, p_workspace_id\)/);
for (const reservedType of [
  "VERIFICATION",
  "VERIFICATION_REQUEST",
  "EVIDENCE",
  "APPROVAL",
  "AUDIT_EVENT",
]) {
  assert.match(sql, new RegExp(`'${reservedType}'`));
}
assert.match(sql, /SYSTEM_RECORD_WRITE_REQUIRES_TRUSTED_WORKFLOW/);
assert.match(sql, /REVOKE ALL ON FUNCTION public\.happy_create_tenant_record\([\s\S]*FROM PUBLIC, anon, service_role/i);
assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.happy_create_tenant_record\([\s\S]*TO authenticated/i);
assert.doesNotMatch(sql, /GRANT EXECUTE[\s\S]*TO anon/i);

console.log("Generic system-record creation SQL contract: PASS");
