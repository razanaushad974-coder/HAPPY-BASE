import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261209120000_0028_execution_request_membership_recheck.sql",
), "utf8");

assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.happy_lock_active_tenant_scope\(uuid,uuid\)\s+TO happy_execution_request_create_rpc_owner/i);
assert.match(sql, /CREATE OR REPLACE FUNCTION public\.resolve_authenticated_execution_request\(/i);
assert.match(sql, /r\.executor_user_id = private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(r\.organization_id, r\.workspace_id\)/i);
assert.match(sql, /SET search_path = pg_catalog/i);
assert.match(sql, /has_function_privilege\('anon'/i);
assert.match(sql, /has_function_privilege\('service_role'/i);

console.log("Execution request active-membership recheck SQL contract: PASS");
