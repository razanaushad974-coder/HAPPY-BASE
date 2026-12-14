import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const candidate = readFileSync(
  "supabase/drafts/20261203_worker_tenant_persistence_rpc_candidate.sql",
  "utf8",
);
const tenantSchema = readFileSync(
  "supabase/migrations/20261124122944_0008_async_tenant_persistence.sql",
  "utf8",
);
const workerRegistry = readFileSync(
  "supabase/migrations/20261124122957_0015_worker_principal_registry.sql",
  "utf8",
);
const persistGrants = readFileSync(
  "supabase/drafts/20261208_worker_persistence_rpc_grant_candidate.sql",
  "utf8",
);
const persistMigration = readFileSync(
  "supabase/migrations/20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql",
  "utf8",
);
const workerPrivileges = readFileSync(
  "supabase/migrations/20261124122959_0016_worker_registry_owner_privileges.sql",
  "utf8",
);

// Pin the candidate to the real schema and helper signature, not an invented
// hand-written approximation.
assert.match(tenantSchema, /create table public\.happy_tenant_records/i);
assert.match(tenantSchema, /constraint happy_tenant_records_pk primary key/i);
assert.match(tenantSchema, /jsonb_typeof\(data\) = 'object'/i);
assert.match(workerRegistry, /session_user::text/i);
assert.match(persistGrants, /p\.capabilities @> ARRAY\['PERSIST'\]::text\[\]/i);
assert.equal((persistGrants.match(/GRANT EXECUTE ON FUNCTION private\.happy_worker_(?:get|list|create|update|delete)_tenant_record/gi) ?? []).length, 5);
assert.doesNotMatch(persistGrants, /GRANT (?:SELECT|INSERT|UPDATE|DELETE) ON public\.happy_tenant_records/i);
assert.match(persistMigration, /p_capabilities <@ array\[[^\]]*'PERSIST'/i);
assert.match(persistMigration, /p_required_capability not in \([^)]*'PERSIST'/i);
assert.match(workerPrivileges, /create or replace function private\.happy_worker_tenant_scope_policy\([\s\S]*?p_required_capability text\s*\)/i);
assert.match(
  workerPrivileges,
  /happy_require_worker_tenant_scope\([\s\S]*?p_organization_id,[\s\S]*?p_workspace_id,[\s\S]*?p_user_id,[\s\S]*?p_required_capability/i,
);

assert.match(
  candidate,
  /grant execute on function private\.happy_worker_tenant_scope_policy\(uuid,uuid,uuid,text\)[\s\S]*?to happy_worker_tenant_persistence_rpc_owner/i,
);

assert.equal(
  (candidate.match(/grant execute on function private\.happy_worker_tenant_scope_policy\(uuid,uuid,uuid,text\)/gi) ?? []).length,
  1,
);

// All five fixed RPCs must independently authorize the exact scope and keep
// the SQL operation bounded to the full tenant key.
const rpcNames = [
  "get_tenant_record",
  "list_tenant_records",
  "create_tenant_record",
  "update_tenant_record",
  "delete_tenant_record",
];
for (const name of rpcNames) {
  const fn = `happy_worker_${name}`;
  assert.match(candidate, new RegExp(`create or replace function private\\.${fn}`, "i"));
  assert.match(candidate, new RegExp(`private\\.happy_worker_tenant_scope_policy\\([\\s\\S]*?'PERSIST'\\s*\\)\\s*then`, "i"));
}
assert.match(candidate, /p_limit < 1 or p_limit > 500/i);
assert.match(candidate, /version = 1/i);
assert.match(candidate, /r\.version = p_expected_version/i);
assert.match(candidate, /jsonb_typeof\(p_data\) <> 'object'/i);
assert.match(candidate, /order by r\.updated_at desc, r\.record_id asc/i);
assert.match(candidate, /'VERIFICATION','VERIFICATION_REQUEST','EVIDENCE'/i);

// SECURITY DEFINER owner is non-login and non-bypass; it receives narrowly
// scoped table access and RLS policies. Worker LOGIN activation stays separate.
assert.match(candidate, /create role happy_worker_tenant_persistence_rpc_owner[\s\S]*?nologin noinherit nosuperuser[\s\S]*?nobypassrls/i);
assert.match(candidate, /create policy happy_worker_tenant_persistence_select[\s\S]*?for select to happy_worker_tenant_persistence_rpc_owner/i);
assert.match(candidate, /grant select on public\.happy_tenant_records[\s\S]*?to happy_worker_tenant_persistence_rpc_owner/i);
assert.match(candidate, /grant insert \([\s\S]*?\) on public\.happy_tenant_records/i);
assert.match(candidate, /grant update \(data, version, updated_at\)[\s\S]*?on public\.happy_tenant_records/i);
assert.match(candidate, /grant delete on public\.happy_tenant_records/i);
assert.match(candidate, /if exists \([\s\S]*?where rolname = 'happy_worker_dispatch'[\s\S]*?into v_worker_has_direct_table_access/i);
assert.doesNotMatch(candidate, /create role happy_worker_dispatch/i);
assert.doesNotMatch(candidate, /grant execute on function private\.happy_worker_(?:get|list|create|update|delete)_tenant_record/i);
assert.doesNotMatch(candidate, /grant execute on all functions/i);

console.log("Worker tenant-persistence SQL candidate contract: PASS");