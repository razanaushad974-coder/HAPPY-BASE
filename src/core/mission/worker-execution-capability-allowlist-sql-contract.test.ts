import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const candidate = readFileSync(
  "supabase/drafts/20261208_worker_execution_capability_allowlist_candidate.sql",
  "utf8",
);
const persistMigration = readFileSync(
  "supabase/migrations/20261208170000_0023_worker_persist_and_tenant_scope_discovery.sql",
  "utf8",
);
const registry = readFileSync(
  "supabase/migrations/20261124122957_0015_worker_principal_registry.sql",
  "utf8",
);
const ownerPrivileges = readFileSync(
  "supabase/migrations/20261124123003_0018_worker_scheduler_owner_privileges.sql",
  "utf8",
);
const taskClaim = candidate.slice(
  candidate.indexOf("create or replace function private.happy_worker_claim_mission_task"),
  candidate.indexOf("create or replace function private.happy_worker_claim_next_dispatch_outbox"),
);
const outboxClaim = candidate.slice(
  candidate.indexOf("create or replace function private.happy_worker_claim_next_dispatch_outbox"),
);

assert.match(registry, /create table if not exists private\.happy_worker_principal_registry[\s\S]*?capabilities text\[\] not null/i);
assert.match(registry, /create table if not exists private\.happy_worker_tenant_grants[\s\S]*?capabilities text\[\] not null/i);
assert.match(ownerPrivileges, /happy_worker_scheduler_rpc_owner/);
assert.match(persistMigration, /happy_worker_list_authorized_tenant_scopes\(\)/i);
const capabilityHelper = candidate.slice(candidate.indexOf("create or replace function private.happy_worker_execution_capability_allowed"), candidate.indexOf("create or replace function private.happy_worker_claim_mission_task"));
assert.doesNotMatch(capabilityHelper, /PERSIST/i, "PERSIST must not be an executable task capability");
assert.match(candidate, /p\.db_login_role\s*=\s*session_user::text/i);
assert.match(candidate, /p\.capabilities\s*@>\s*array\[p_execution_capability\]/i);
assert.match(
  capabilityHelper,
  /p_execution_capability\s*=\s*'AI'/i,
  "the current staging worker SQL gate must be AI-only",
);
assert.doesNotMatch(
  capabilityHelper,
  /p_execution_capability\s*=\s*any\(array\[[^\]]*(?:'CODE'|'FILE'|'BROWSER'|'SHELL'|'DATABASE'|'DEPLOYMENT'|'PUBLISH'|'AUTOMATION')/i,
  "non-AI execution capabilities must not be claimable by the AI-only worker",
);
assert.match(candidate, /g\.capabilities\s*@>\s*array\[p_execution_capability\]/i);
assert.match(candidate, /owner to happy_worker_registry_owner/i);
assert.match(candidate, /to happy_worker_scheduler_rpc_owner/i);

assert.match(taskClaim, /happy_worker_execution_capability_allowed\([\s\S]*?v_request\.capability/i);
assert.match(taskClaim, /WORKER_EXECUTION_CAPABILITY_DENIED/);
assert.match(outboxClaim, /happy_worker_execution_capability_allowed\([\s\S]*?o\.capability/i);
assert.match(outboxClaim, /happy_worker_execution_capability_allowed\([\s\S]*?v_outbox\.capability/i);
assert.match(outboxClaim, /WORKER_EXECUTION_CAPABILITY_DENIED/);
assert.match(outboxClaim, /o\.status\s*=\s*'PENDING'[\s\S]*?happy_worker_execution_capability_allowed/i);

// The worker can execute only the fixed SECURITY DEFINER scheduler RPCs.
// The capability predicate is not executable by API roles or worker LOGINs.
assert.match(candidate, /revoke all on function private\.happy_worker_execution_capability_allowed\(uuid,\s*uuid,\s*uuid,\s*uuid,\s*text\)[\s\S]*?from public,\s*anon,\s*authenticated,\s*service_role/i);
assert.doesNotMatch(candidate, /grant execute on function private\.happy_worker_execution_capability_allowed[\s\S]*?to happy_worker_dispatch/i);

console.log("Worker execution capability allowlist SQL contract: PASS");
