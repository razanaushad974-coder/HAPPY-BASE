import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261218_model_b_recovered_outcome_rpc.sql",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /create or replace function private\.happy_worker_record_recovered_dispatch_outcome/i);
assert.match(sql, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(sql, /private\.happy_require_worker_principal\('CONTROL'\)/i);
assert.match(sql, /extensions\.digest\(convert_to\(p_recovery_capability,'UTF8'\),'sha256'\)/i);
assert.match(sql, /v_attempt\.owner_id is distinct from session_user::text/i);
assert.match(sql, /v_attempt\.provider_started_at is null/i);
assert.match(sql, /v_cap\.consumed_at is null/i);
assert.match(sql, /v_cap\.revoked_at is not null/i);
assert.match(sql, /v_attempt\.attempt_id[\s\S]*v_attempt\.epoch[\s\S]*v_attempt\.claim_token/i);
assert.match(sql, /happy_dispatch_attempt_epochs[\s\S]*original_lease_id[\s\S]*original_fencing_token/i);
assert.match(sql, /grant update \(outcome_status, outcome, updated_at\)[\s\S]*happy_worker_scheduler_rpc_owner/i);
assert.match(sql, /set outcome_status=p_status,[\s\S]*outcome=p_outcome/i);
assert.match(sql, /outcome_status is null/i);
assert.match(sql, /update public\.happy_execution_dispatch_outbox/i);
assert.match(sql, /MISSION_NOT_EXECUTABLE/i);
assert.match(sql, /v_request\.requires_approval is distinct from true/i);
assert.match(sql, /v_request\.risk is distinct from 'HIGH'/i);
assert.match(sql, /v_request\.idempotency_key is distinct from v_outbox\.idempotency_key/i);
assert.match(sql, /TASK_VERSION_CONFLICT/i);
assert.match(sql, /EXECUTION_REQUEST_STATE_CONFLICT/i);
assert.match(sql, /MISSION_VERSION_CONFLICT/i);
assert.doesNotMatch(sql, /happy_worker_record_dispatch_outcome\(/i);
assert.doesNotMatch(sql, /p_owner_id|p_lease_id|p_fencing_token/i);
assert.doesNotMatch(sql, /auth\.uid\(\)|current_setting\(/i);
assert.match(sql, /v_count <> 27/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);

console.log("Model B recovered outcome SQL contract: PASS");
