import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261226100000_0034_execution_request_task_binding.sql",
  "utf8",
);
const taskContractMigration = readFileSync(
  "supabase/migrations/20261226120000_0036_execution_request_task_contract.sql",
  "utf8",
);
const envelope = readFileSync(
  "supabase/drafts/20261121_authenticated_execution_envelope_candidate.sql",
  "utf8",
);
const workerIntegration = readFileSync(
  "scripts/security/supabase-local-worker-tenant-persistence-integration.sh",
  "utf8",
);
const integration = readFileSync(
  "scripts/security/postgres-execution-request-approval-integration.sh",
  "utf8",
);

assert.ok(migration.includes("create or replace function public.happy_guard_execution_request_task_binding()"));
assert.match(migration, /security definer[\s\S]*set search_path = pg_catalog/i);
assert.ok(migration.includes("if new.capability is null then"));
assert.ok(migration.includes("snapshot.entity_type = 'MISSION'"));
assert.ok(migration.includes("snapshot.record_id = new.mission_id"));
assert.ok(migration.includes("v_mission->'taskIds'"));
assert.ok(migration.includes("snapshot.entity_type = 'TASK'"));
assert.ok(migration.includes("snapshot.record_id = new.task_id"));
assert.ok(migration.includes("snapshot.data->>'missionId' = new.mission_id"));
assert.ok(migration.includes("v_task->>'action' is distinct from new.action"));
assert.ok(migration.includes("EXECUTION_REQUEST_TASK_ACTION_MISMATCH"));
assert.ok(migration.includes("v_task->'targetReference'"));
assert.ok(migration.includes("is distinct from new.target_reference"));
assert.ok(migration.includes("EXECUTION_REQUEST_TASK_TARGET_MISMATCH"));
assert.match(migration, /before insert on private\.execution_requests/i);
assert.ok(migration.includes("owner to happy_execution_request_create_rpc_owner"));
assert.ok(migration.includes("v_role.rolcanlogin or v_role.rolbypassrls or v_role.rolsuper"));
assert.ok(migration.includes("happy_tenant_records_execution_create_select"));
assert.ok(migration.includes("user_id = (select auth.uid())"));
assert.ok(integration.includes("user_id = (select auth.uid())"));
assert.ok(migration.includes("grant execute on function public.happy_has_active_tenant_scope(uuid,uuid)"));
assert.ok(migration.includes("revoke create on schema public from happy_execution_request_create_rpc_owner"));
assert.match(migration, /revoke all on function public\.happy_guard_execution_request_task_binding\(\)[\s\S]*from public, anon, authenticated, service_role/i);
assert.ok(migration.includes("'public.happy_tenant_records','data','SELECT'"));
assert.ok(migration.includes("has_function_privilege('authenticated'"));

assert.ok(taskContractMigration.includes("v_task->>'executionCapability'"));
assert.ok(taskContractMigration.includes("new.capability"));
assert.ok(taskContractMigration.includes("EXECUTION_REQUEST_TASK_CAPABILITY_MISMATCH"));
assert.ok(taskContractMigration.includes("v_task->'executionInput'"));
assert.ok(taskContractMigration.includes("new.input"));
assert.ok(taskContractMigration.includes("EXECUTION_REQUEST_TASK_INPUT_MISMATCH"));
assert.ok(taskContractMigration.includes("happy_execution_request_create_rpc_owner"));

assert.ok(envelope.includes("create role happy_execution_request_create_rpc_owner nologin noinherit nobypassrls"));
assert.ok(envelope.includes("happy_execution_create_org_select"));
assert.ok(envelope.includes("happy_execution_create_workspace_select"));
assert.ok(envelope.includes("happy_execution_create_org_member_select"));
assert.ok(envelope.includes("happy_execution_create_workspace_member_select"));

assert.ok(workerIntegration.includes("set_config('request.jwt.claim.sub', :'user_id', false)"));
assert.equal((workerIntegration.match(/'action','test\.ai'/g) || []).length, 2);

assert.ok(integration.includes("ALTER ROLE happy_execution_request_create_rpc_owner NOINHERIT NOBYPASSRLS"));
assert.ok(integration.includes("happy_tenant_records_execution_create_select"));
assert.ok(integration.includes("20261226100000_0034_execution_request_task_binding.sql"));
assert.ok(integration.includes("20261226120000_0036_execution_request_task_contract.sql"));
assert.ok(integration.includes("req-action-mismatch"));
assert.ok(integration.includes("req-target-mismatch"));
assert.ok(integration.includes("execution request action differed from the persisted mission task"));
assert.ok(integration.includes("execution request target differed from the persisted mission task"));

console.log("Execution request mission/task binding SQL contract: PASS");
