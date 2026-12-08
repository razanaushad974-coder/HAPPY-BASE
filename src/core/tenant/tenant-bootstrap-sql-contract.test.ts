import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261208180000_0024_authenticated_tenant_bootstrap.sql",
  "utf8",
);

assert.match(migration, /create role happy_tenant_bootstrap_owner[\s\S]*?nologin[\s\S]*?nobypassrls/i);
assert.match(migration, /grant select, insert on[\s\S]*?private\.organizations[\s\S]*?private\.workspace_memberships[\s\S]*?to happy_tenant_bootstrap_owner/i);
assert.match(migration, /create policy happy_tenant_bootstrap_owner_insert[\s\S]*?for insert to happy_tenant_bootstrap_owner/i);
assert.match(migration, /create or replace function public\.happy_bootstrap_first_tenant\(\s*p_organization_name text,\s*p_workspace_name text\s*\)/i);
assert.match(migration, /private\.happy_current_authenticated_user_id\(\)/i);
assert.match(migration, /pg_advisory_xact_lock/i);
assert.match(migration, /TENANT_BOOTSTRAP_NOT_ALLOWED/i);
assert.match(migration, /'FOUNDER'/i);
assert.match(migration, /'OWNER'/i);
assert.doesNotMatch(
  migration.slice(migration.indexOf("CREATE OR REPLACE FUNCTION public.happy_bootstrap_first_tenant"), migration.indexOf("CREATE OR REPLACE FUNCTION public.list_authenticated_founder_tenants")),
  /p_user_id|p_organization_id|p_workspace_id/i,
  "Bootstrap must not accept caller-supplied identity or tenant IDs.",
);
assert.match(migration, /REVOKE ALL ON FUNCTION public\.happy_bootstrap_first_tenant\(text,text\)\s+FROM PUBLIC, anon, service_role/i);
assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.happy_bootstrap_first_tenant\(text,text\)\s+TO authenticated/i);
assert.match(migration, /CREATE OR REPLACE FUNCTION public\.list_authenticated_founder_tenants\(\)/i);
assert.match(migration, /OWNER TO happy_founder_tenant_discovery_owner/i);
assert.match(migration, /LIMIT 101/i);
assert.match(migration, /private\.happy_current_authenticated_user_id\(\)/i);
assert.match(migration, /om\.role='FOUNDER'/i);
assert.match(migration, /om\.status='ACTIVE'[\s\S]*?o\.status='ACTIVE'[\s\S]*?wm\.status='ACTIVE'[\s\S]*?w\.status='ACTIVE'/i);
assert.match(migration, /REVOKE ALL ON FUNCTION public\.list_authenticated_founder_tenants\(\)\s+FROM PUBLIC, anon, service_role/i);
assert.match(migration, /GRANT EXECUTE ON FUNCTION public\.list_authenticated_founder_tenants\(\)\s+TO authenticated/i);
assert.doesNotMatch(migration, /GRANT (?:UPDATE|DELETE) ON[\s\S]*?TO happy_tenant_bootstrap_owner/i);
assert.match(migration, /happy_tenant_bootstrap_owner has mutation privileges beyond INSERT/i);

console.log("Authenticated tenant bootstrap SQL contract: PASS");
