import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261226100000_0034_execution_request_task_binding.sql",
  "utf8",
);

assert.match(migration, /create or replace function public\.happy_guard_execution_request_task_binding\(\)/i);
assert.match(migration, /security definer[\s\S]*set search_path = pg_catalog/i);
assert.match(migration, /if new\.capability is null then[\s\S]*return new/i);
assert.match(migration, /record\.entity_type = 'MISSION'[\s\S]*record\.record_id = new\.mission_id/i);
assert.match(migration, /v_mission->'taskIds'[\s\S]*new\.task_id/i);
assert.match(migration, /v_mission->>'status'[\s\S]*'READY','RUNNING','VERIFYING'/i);
assert.match(migration, /record\.entity_type = 'TASK'[\s\S]*record\.record_id = new\.task_id/i);
assert.match(migration, /record\.data->>'missionId' = new\.mission_id/i);
assert.match(migration, /v_task->>'action' is distinct from new\.action/i);
assert.match(migration, /EXECUTION_REQUEST_TASK_ACTION_MISMATCH/i);
assert.match(migration, /v_task->'targetReference'[\s\S]*is distinct from new\.target_reference/i);
assert.match(migration, /EXECUTION_REQUEST_TASK_TARGET_MISMATCH/i);
assert.match(migration, /before insert on private\.execution_requests/i);
assert.match(migration, /owner to happy_execution_request_create_rpc_owner/i);
assert.match(migration, /revoke create on schema public from happy_execution_request_create_rpc_owner/i);
assert.match(migration, /revoke all on function public\.happy_guard_execution_request_task_binding\(\)[\s\S]*from public, anon, authenticated, service_role/i);
assert.match(migration, /has_table_privilege\('happy_execution_request_create_rpc_owner'[\s\S]*'public\.happy_tenant_records','SELECT'/i);
assert.match(migration, /has_function_privilege\('authenticated'[\s\S]*'EXECUTE'/i);


const integration = readFileSync(
  "scripts/security/postgres-execution-request-approval-integration.sh",
  "utf8",
);
assert.ok(integration.includes("20261226100000_0034_execution_request_task_binding.sql"));
assert.match(integration, /req-action-mismatch/);
assert.match(integration, /req-target-mismatch/);
assert.match(integration, /execution request action differed from the persisted mission task/);
assert.match(integration, /execution request target differed from the persisted mission task/);

console.log("Execution request mission/task binding SQL contract: PASS");
