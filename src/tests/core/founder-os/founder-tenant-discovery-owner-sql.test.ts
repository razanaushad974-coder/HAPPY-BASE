import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261208180000_0024_authenticated_tenant_bootstrap.sql",
), "utf8");

assert(/create role happy_founder_tenant_discovery_owner[\s\S]*?nologin noinherit nosuperuser nocreatedb nocreaterole[\s\S]*?nobypassrls/i.test(sql),
  "The founder discovery owner must be NOLOGIN, NOINHERIT, non-superuser and non-BYPASSRLS.");
assert(/rolcanlogin[\s\S]*rolbypassrls[\s\S]*rolsuper[\s\S]*rolcreatedb[\s\S]*rolcreaterole[\s\S]*rolreplication[\s\S]*rolinherit/i.test(sql),
  "Existing discovery-owner role attributes must be checked before grants.");
assert(/grant usage on schema private, public to happy_founder_tenant_discovery_owner/i.test(sql),
  "The read-only owner receives only required schema usage.");
assert(/grant select on[\s\S]*private\.organizations[\s\S]*private\.workspaces[\s\S]*private\.organization_memberships[\s\S]*private\.workspace_memberships[\s\S]*to happy_founder_tenant_discovery_owner/i.test(sql),
  "SELECT is restricted to the four canonical tenant identity tables.");
assert(/grant execute on function private\.happy_current_authenticated_user_id\(\)[\s\S]*to happy_founder_tenant_discovery_owner/i.test(sql),
  "The owner receives only the canonical auth.uid-bound identity helper.");
assert(/create policy happy_founder_tenant_discovery_owner_select[\s\S]*for select to happy_founder_tenant_discovery_owner/i.test(sql),
  "RLS grants the discovery owner SELECT only.");
assert(/owner to happy_founder_tenant_discovery_owner/i.test(sql),
  "The discovery SECURITY DEFINER function uses the dedicated read-only owner.");
assert(!/grant\s+.*service_role/i.test(sql),
  "No service_role grants are allowed.");

console.log("Founder discovery owner privilege contract: PASS");
