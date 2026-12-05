import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/drafts/20261204_founder_tenant_discovery_owner_grant_candidate.sql",
), "utf8");

assert(/create role happy_founder_tenant_discovery_owner[\s\S]*nologin nosuperuser nocreatedb nocreaterole noinherit nobypassrls/i.test(sql),
  "The discovery function owner must be a non-login, non-privileged, non-BYPASSRLS role.");
assert(/rolcanlogin[\s\S]*rolsuper[\s\S]*rolcreatedb[\s\S]*rolcreaterole[\s\S]*rolinherit[\s\S]*rolbypassrls/i.test(sql),
  "Existing role attributes must be checked before grants.");
assert(/grant usage on schema private, auth to happy_founder_tenant_discovery_owner/i.test(sql),
  "The function owner receives only required schema usage.");
assert(/grant select on table[\s\S]*private\.organizations[\s\S]*private\.workspaces[\s\S]*private\.organization_memberships[\s\S]*private\.workspace_memberships[\s\S]*to happy_founder_tenant_discovery_owner/i.test(sql),
  "SELECT is restricted to the four canonical tenant identity tables.");
assert(/grant execute on function auth\.uid\(\) to happy_founder_tenant_discovery_owner/i.test(sql),
  "The function owner receives only the auth.uid() helper execution grant.");
assert(!/alter\s+role\s+happy_founder_tenant_discovery_owner\s+bypassrls/i.test(sql) &&
  !/grant\s+.*service_role/i.test(sql),
  "The grant candidate must not elevate RLS bypass or use service_role.");

console.log("Founder discovery owner privilege contract: PASS");
