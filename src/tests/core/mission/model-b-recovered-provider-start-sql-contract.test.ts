import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261216_model_b_recovered_provider_start_rpc.sql",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(sql, /private\.happy_require_worker_principal\('CONTROL'\)/i);
assert.match(sql, /extensions\.digest\(convert_to\(p_recovery_capability,'UTF8'\),'sha256'\)/i);
assert.match(sql, /v_cap\.recovered_attempt_id is distinct from v_head\.attempt_id/i);
assert.match(sql, /v_cap\.recovered_epoch is distinct from v_head\.epoch/i);
assert.match(sql, /v_head\.owner_id is distinct from session_user::text/i);
assert.match(sql, /v_head\.provider_started_at is not null[\s\S]*'ALREADY_COMMITTED'/i);
assert.match(sql, /v_cap\.expires_at <= clock_timestamp\(\)[\s\S]*'EXPIRED'/i);
assert.match(sql, /select \* into v_cap[\s\S]*for update/i);
assert.match(sql, /set provider_started_at=clock_timestamp\(\)/i);
assert.match(sql, /set consumed_at=clock_timestamp\(\)/i);
assert.match(sql, /return query select 'COMMITTED'/i);
assert.match(sql, /only response that permits a provider[\\s\\S]*call/i);
assert.doesNotMatch(sql, /update public\.happy_mission_task_leases|update public\.happy_execution_dispatch_outbox/i);
assert.doesNotMatch(sql, /auth\.uid\(\)|current_setting\(/i);
assert.match(sql, /v_count <> 25/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);

console.log("Model B recovered provider-start SQL contract: PASS");
