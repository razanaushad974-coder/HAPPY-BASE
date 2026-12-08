import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/drafts/20261204_worker_tenant_scope_list_candidate.sql",
), "utf8");
const activationMigration = readFileSync(
  resolve(process.cwd(), "supabase/migrations/20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql"),
  "utf8",
);
const grants = readFileSync(resolve(
  process.cwd(),
  "supabase/drafts/20261204_worker_tenant_scope_list_grant_candidate.sql",
), "utf8");

assert(/create or replace function private\\.happy_worker_list_authorized_tenant_scopes\\(\\)/i.test(activationMigration),
  "Ordered activation migration must include tenant-scope discovery.");
assert(/returns table\s*\([\s\S]*worker_principal_id uuid[\s\S]*organization_id uuid[\s\S]*workspace_id uuid[\s\S]*user_id uuid/i.test(sql),
  "Tenant scope discovery must return only the worker and tenant selectors.");
assert(/private\.happy_require_worker_principal\('CONTROL'\)/i.test(sql),
  "Scope discovery must derive and authorize the worker from PostgreSQL session_user.");
assert(/g\.worker_principal_id = v_principal_id[\s\S]*g\.enabled = true[\s\S]*g\.capabilities @> array\['CONTROL'\]/i.test(sql),
  "Only enabled CONTROL grants for the authenticated worker may be listed.");
assert(/join private\.organizations[\s\S]*o\.status = 'ACTIVE'[\s\S]*join private\.workspaces[\s\S]*w\.status = 'ACTIVE'/i.test(sql),
  "Inactive organizations and workspaces must not be returned.");
assert(/join private\.organization_memberships[\s\S]*om\.status = 'ACTIVE'[\s\S]*join private\.workspace_memberships[\s\S]*wm\.status = 'ACTIVE'/i.test(sql),
  "Both active organization and workspace memberships must be required.");
assert(/for share of g, o, w, om, wm/i.test(sql),
  "Scope listing must lock grants and canonical tenant membership rows while reading.");
assert(/security definer[\s\S]*set search_path = pg_catalog/i.test(sql),
  "The RPC must use a fixed search_path.");
assert(/owner to happy_worker_registry_owner/i.test(sql),
  "The SECURITY DEFINER function must be owned by the restricted NOLOGIN registry helper role.");
assert(/revoke all on function private\.happy_worker_list_authorized_tenant_scopes\(\)[\s\S]*from public, anon, authenticated, service_role/i.test(sql),
  "The RPC must not be executable by public or API roles.");
assert(/p\.capabilities @> array\['CONTROL'\]/i.test(grants) &&
  /grant execute on function private\.happy_worker_list_authorized_tenant_scopes\(\)/i.test(grants),
  "Only active CONTROL worker login roles may receive the scope-list RPC grant.");
assert(!/grant execute on function private\.happy_worker_list_authorized_tenant_scopes\(\)[^;]*to (?:public|anon|authenticated|service_role)/i.test(grants),
  "No API or service role may receive the scope-list RPC.");
assert(/each later scheduler RPC independently revalidates the tenant scope/i.test(sql + grants),
  "Tenant scope discovery must remain a scheduling hint, not authorization.");

console.log("Worker tenant scope discovery SQL contract: PASS");
