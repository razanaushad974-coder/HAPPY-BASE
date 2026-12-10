import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const createSql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261210100000_0029_restrict_generic_system_record_creation.sql",
), "utf8");
const mutationSql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261210110000_0030_protect_system_records_from_generic_mutation.sql",
), "utf8");

assert.match(createSql, /CREATE OR REPLACE FUNCTION public\\.happy_create_tenant_record\\(/i);
assert.match(createSql, /private\\.happy_current_authenticated_user_id\\(\\)/);
assert.match(createSql, /public\\.happy_lock_active_tenant_scope\\(p_organization_id, p_workspace_id\\)/);
const reservedTypes = [
  "VERIFICATION",
  "VERIFICATION_REQUEST",
  "EVIDENCE",
  "APPROVAL",
  "AUDIT_EVENT",
];
for (const reservedType of reservedTypes) {
  assert.match(createSql, new RegExp(`'${reservedType}'`));
  assert.equal(mutationSql.match(new RegExp(`'${reservedType}'`, "g"))?.length, 2);
}
assert.match(createSql, /SYSTEM_RECORD_WRITE_REQUIRES_TRUSTED_WORKFLOW/);
assert.match(mutationSql, /CREATE OR REPLACE FUNCTION public\\.happy_update_tenant_record\\(/i);
assert.match(mutationSql, /CREATE OR REPLACE FUNCTION public\\.happy_delete_tenant_record\\(/i);
assert.equal(
  mutationSql.match(/SYSTEM_RECORD_MUTATION_REQUIRES_TRUSTED_WORKFLOW/g)?.length,
  2,
);
assert.match(mutationSql, /REVOKE ALL ON FUNCTION public\\.happy_update_tenant_record\\([\\s\\S]*FROM PUBLIC, anon, service_role/i);
assert.match(mutationSql, /GRANT EXECUTE ON FUNCTION public\\.happy_update_tenant_record\\([\\s\\S]*TO authenticated/i);
assert.match(mutationSql, /REVOKE ALL ON FUNCTION public\\.happy_delete_tenant_record\\([\\s\\S]*FROM PUBLIC, anon, service_role/i);
assert.match(mutationSql, /GRANT EXECUTE ON FUNCTION public\\.happy_delete_tenant_record\\([\\s\\S]*TO authenticated/i);
assert.doesNotMatch(createSql + mutationSql, /GRANT EXECUTE[\\s\\S]*TO anon/i);

console.log("Generic system-record CRUD SQL contract: PASS");
