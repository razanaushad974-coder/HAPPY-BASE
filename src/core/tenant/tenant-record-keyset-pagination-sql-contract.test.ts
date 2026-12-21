import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/drafts/20261218_tenant_record_keyset_pagination_candidate.sql",
), "utf8");

assert.match(sql, /STATUS: DESIGN ONLY\. NOT AN ORDERED MIGRATION/);
assert.match(sql, /CREATE OR REPLACE FUNCTION public\.happy_list_tenant_records_page\(/i);
assert.match(sql, /private\.happy_current_authenticated_user_id\(\)/);
assert.match(sql, /public\.happy_lock_active_tenant_scope\(p_organization_id, p_workspace_id\)/);
assert.match(sql, /r\.organization_id = p_organization_id/);
assert.match(sql, /r\.workspace_id = p_workspace_id/);
assert.match(sql, /r\.user_id = v_actor/);
assert.match(sql, /p_limit < 2 OR p_limit > 501/);
assert.match(sql, /p_cursor_entity_type IS NULL\) <> \(p_cursor_record_id IS NULL/);
assert.match(sql, /r\.entity_type COLLATE "C",[\s\S]*r\.record_id COLLATE "C"[\s\S]*>\s*\([\s\S]*p_cursor_entity_type COLLATE "C",[\s\S]*p_cursor_record_id COLLATE "C"/);
assert.match(sql, /ORDER BY r\.entity_type COLLATE "C" ASC, r\.record_id COLLATE "C" ASC/);
assert.match(sql, /ALTER FUNCTION public\.happy_list_tenant_records_page[\s\S]*OWNER TO happy_tenant_scope_rpc_owner/);
assert.match(sql, /REVOKE ALL ON FUNCTION public\.happy_list_tenant_records_page[\s\S]*FROM PUBLIC, anon, service_role/);
assert.match(sql, /GRANT EXECUTE ON FUNCTION public\.happy_list_tenant_records_page[\s\S]*TO authenticated/);
assert.match(sql, /FROM PUBLIC, anon, service_role/);

console.log("Tenant record keyset pagination SQL contract: PASS");
