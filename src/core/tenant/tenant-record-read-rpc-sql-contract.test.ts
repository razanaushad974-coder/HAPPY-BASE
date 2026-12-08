import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261208210000_0027_authenticated_tenant_record_reads.sql",
), "utf8");

for (const fn of [
  "happy_get_tenant_record",
  "happy_list_tenant_records",
]) {
  assert.match(sql, new RegExp(`CREATE OR REPLACE FUNCTION public\\.${fn}\\(`, "i"));
  assert.match(sql, new RegExp(`ALTER FUNCTION public\\.${fn}\\([` , "i"));
  assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.${fn}\\([` , "i"));
  assert.match(sql, new RegExp(`REVOKE ALL ON FUNCTION public\\.${fn}\\([` , "i"));
}

assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(p_organization_id, p_workspace_id\)/);
assert.match(sql, /r\.organization_id = p_organization_id/);
assert.match(sql, /r\.workspace_id = p_workspace_id/);
assert.match(sql, /r\.user_id = v_actor/);
assert.match(sql, /p_limit < 1 OR p_limit > 500/);
assert.match(sql, /TO authenticated/);
assert.match(sql, /FROM PUBLIC, anon, service_role/);
assert.match(sql, /has_table_privilege\('anon','public\.happy_tenant_records','SELECT'\)/);
assert.doesNotMatch(sql, /GRANT SELECT ON public\.happy_tenant_records TO authenticated/i);

console.log("Authenticated tenant record read RPC SQL contract: PASS");
