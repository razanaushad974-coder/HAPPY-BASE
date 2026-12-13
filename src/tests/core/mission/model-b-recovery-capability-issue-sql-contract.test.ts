import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261215_model_b_recovery_capability_issue_rpc.sql",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /recovered_attempt_id uuid not null/i);
assert.match(sql, /recovered_epoch bigint not null/i);
assert.match(sql, /happy_dispatch_recovery_target_epoch_fk/i);
assert.match(sql, /references private\.happy_dispatch_attempt_epochs/i);
assert.match(sql, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(sql, /private\.happy_require_worker_principal\('CONTROL'\)/i);
assert.match(sql, /mission -> task -> original lease -> outbox[\s\S]*approved request -> mutable attempt head/i);
assert.match(sql, /v_head\.expires_at > clock_timestamp\(\)[\s\S]*'BUSY'/i);
assert.match(sql, /v_head\.provider_started_at is not null or v_head\.outcome_status is not null[\s\S]*'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /if not found then[\s\S]*'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /update private\.happy_dispatch_recovery_capabilities[\s\S]*revoked_at = v_now/i);
assert.match(sql, /v_token := replace\(gen_random_uuid\(\)::text, '-',\s*''\)/i);
assert.match(sql, /extensions\.digest\(convert_to\(v_token, 'UTF8'\), 'sha256'\)/i);
assert.match(sql, /owner_id = session_user::text/i);
assert.match(sql, /epoch = a\.epoch \+ 1/i);
assert.match(sql, /capability_expires_at timestamptz/i);
assert.match(sql, /return query select 'RECOVERED'[\s\S]*v_expiry, v_token/i);
assert.doesNotMatch(sql, /update public\.happy_mission_task_leases|update public\.happy_execution_dispatch_outbox/i);
assert.doesNotMatch(sql, /auth\.uid\(\)|current_setting\(/i);
assert.match(sql, /v_count <> 24/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);

console.log("Model B recovery capability issuance SQL contract: PASS");
