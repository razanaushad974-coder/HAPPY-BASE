import { readFileSync } from "node:fs";
import { resolve } from "node:path";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const sql = readFileSync(resolve(
  process.cwd(),
  "supabase/migrations/20261208180000_0024_authenticated_tenant_bootstrap.sql",
), "utf8");

assert(/function public\.list_authenticated_founder_tenants\(\)/i.test(sql),
  "Discovery must expose a zero-argument RPC; callers cannot supply a principal.");
assert(/private\.happy_current_authenticated_user_id\(\)/i.test(sql),
  "The authenticated Supabase JWT must be the sole principal source through the canonical helper.");
assert(/organization_name text[\s\S]*workspace_name text/i.test(sql),
  "Founder discovery returns organization/workspace display names.");
assert(/o\.display_name, w\.display_name/i.test(sql),
  "The returned display names come from canonical tenant records.");
assert(/om\.role='FOUNDER'/i.test(sql),
  "Only the exact normalized FOUNDER organization role may be discovered.");
assert(/om\.status\s*=\s*'ACTIVE'/i.test(sql) && /wm\.status\s*=\s*'ACTIVE'/i.test(sql),
  "Both active organization and workspace memberships are required.");
assert(/o\.status\s*=\s*'ACTIVE'/i.test(sql) && /w\.status\s*=\s*'ACTIVE'/i.test(sql),
  "Inactive organizations and workspaces must not be returned.");
assert(/security definer[\s\S]*set search_path = pg_catalog/i.test(sql),
  "The function must use a fixed search_path.");
assert(/limit 101/i.test(sql),
  "The RPC must return at most 101 rows so the API can fail closed above its 100-scope limit.");
assert(/grant create on schema public to happy_founder_tenant_discovery_owner[\s\S]*owner to happy_founder_tenant_discovery_owner[\s\S]*revoke create on schema public from happy_founder_tenant_discovery_owner/i.test(sql),
  "The restricted owner may receive schema CREATE only temporarily while ownership is transferred.");
assert(/owner to happy_founder_tenant_discovery_owner/i.test(sql),
  "The SECURITY DEFINER function must be owned by a dedicated restricted NOLOGIN role.");
assert(/revoke all on function public\.list_authenticated_founder_tenants\(\)[\s\S]*from public, anon, service_role/i.test(sql),
  "Public, anonymous and service roles must not receive this RPC grant.");
assert(/grant execute on function public\.list_authenticated_founder_tenants\(\)[\s\S]*to authenticated/i.test(sql),
  "Only authenticated callers may execute the discovery RPC.");
assert(!/p_user_id|p_actor_id|p_user_uuid/i.test(sql),
  "The RPC must never accept a caller-supplied user identity.");

console.log("Founder tenant discovery SQL contract: PASS");
