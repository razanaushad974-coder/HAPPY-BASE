import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261217_model_b_recovered_heartbeat_rpc.sql",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(sql, /private\.happy_require_worker_principal\('CONTROL'\)/i);
assert.match(sql, /extensions\.digest\(convert_to\(p_recovery_capability,'UTF8'\),'sha256'\)/i);
assert.match(sql, /v_cap\.recovered_attempt_id is distinct from v_head\.attempt_id/i);
assert.match(sql, /v_cap\.recovered_epoch is distinct from v_head\.epoch/i);
assert.match(sql, /v_head\.owner_id is distinct from session_user::text/i);
assert.match(sql, /v_cap\.consumed_at is null[\s\S]*v_head\.provider_started_at is not null/i);
assert.match(sql, /least\([\s\S]*v_cap\.expires_at/i);
assert.match(sql, /if v_cap\.consumed_at is null[\s\S]*else[\s\S]*v_head\.provider_started_at is null/i);
assert.match(sql, /set expires_at=v_expiry/i);
assert.doesNotMatch(sql, /update public\.happy_mission_task_leases|update public\.happy_execution_dispatch_outbox/i);
assert.doesNotMatch(sql, /auth\.uid\(\)|current_setting\(/i);
assert.match(sql, /v_count <> 26/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);

console.log("Model B recovered heartbeat SQL contract: PASS");
