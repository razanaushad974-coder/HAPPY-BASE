import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261208190000_0025_worker_dispatch_rpc_grants.sql",
  "utf8",
);

assert.match(migration, /CREATE ROLE happy_worker_dispatch[\s\S]*?NOLOGIN NOINHERIT NOSUPERUSER NOCREATEDB NOCREATEROLE[\s\S]*?NOBYPASSRLS CONNECTION LIMIT 4/i);
assert.match(migration, /ALTER ROLE happy_worker_dispatch CONNECTION LIMIT 4/i);
assert.match(migration, /statement_timeout = '30s'/i);
assert.match(migration, /idle_in_transaction_session_timeout = '30s'/i);
assert.match(migration, /lock_timeout = '5s'/i);
assert.match(migration, /search_path = pg_catalog, private/i);
assert.match(migration, /GRANT USAGE ON SCHEMA private TO happy_worker_dispatch/i);
assert.doesNotMatch(migration, /GRANT USAGE ON SCHEMA private,\s*public TO happy_worker_dispatch/i);
assert.match(migration, /REVOKE ALL PRIVILEGES ON ALL TABLES IN SCHEMA private, public[\s\S]*FROM happy_worker_dispatch/i);
assert.match(migration, /REVOKE ALL PRIVILEGES ON ALL FUNCTIONS IN SCHEMA private[\s\S]*FROM happy_worker_dispatch/i);

const workerGrants = [...migration.matchAll(/GRANT EXECUTE ON FUNCTION private\.[^\n]+\n\s+TO happy_worker_dispatch;/gi)];
const allowlistedProcedures = [...migration.matchAll(/'private\.[^']+'::regprocedure/g)];
assert.equal(workerGrants.length, 18, "Worker receives exactly 18 RPC grants.");
assert.equal(allowlistedProcedures.length, 18, "Runtime ACL assertion enumerates the same 18 RPCs.");

for (const rpc of [
  "happy_worker_get_tenant_record",
  "happy_worker_list_tenant_records",
  "happy_worker_create_tenant_record",
  "happy_worker_update_tenant_record",
  "happy_worker_delete_tenant_record",
]) {
  assert.match(migration, new RegExp("GRANT EXECUTE ON FUNCTION private\\." + rpc + "\\(", "i"));
}
assert.match(migration, /PERSIST is not a task capability/i);
assert.match(migration, /happy_worker_execution_capability_allowed/);
assert.match(migration, /Worker capability validation helper is not owner-only/i);
assert.match(migration, /REVOKE EXECUTE ON FUNCTION private\.happy_worker_capabilities_valid\(text\[\]\) FROM PUBLIC/i);
assert.match(migration, /TO happy_worker_registry_owner/i);
assert.match(migration, /callable RPC surface is not the exact CONTROL\/VERIFY\/PERSIST allowlist/i);
assert.match(migration, /must not have direct table privileges/i);
assert.match(migration, /must not execute public SECURITY DEFINER functions/i);
assert.doesNotMatch(migration, /CREATE ROLE happy_worker_dispatch\s+LOGIN/i);
assert.doesNotMatch(migration, /ALTER ROLE happy_worker_dispatch\s+LOGIN/i);
assert.doesNotMatch(migration, /\bPASSWORD\s*(?:=|')/i);
assert.doesNotMatch(migration, /GRANT .* TO service_role/i);

console.log("Worker dispatch RPC grant SQL contract: PASS");
