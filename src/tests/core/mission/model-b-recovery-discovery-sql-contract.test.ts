import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261214_model_b_recovery_discovery_rpc.sql",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(sql, /p_limit < 1 or p_limit > 50/i);
assert.match(sql, /o\.status = 'DISPATCHED'/i);
assert.match(sql, /left join private\.happy_dispatch_attempts/i);
assert.match(sql, /when a\.outbox_id is null then 'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /a\.provider_started_at is not null or a\.outcome_status is not null[\s\S]*'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /a\.expires_at <= clock_timestamp\(\)[\s\S]*'RECOVERY_CANDIDATE'/i);
assert.match(sql, /r\.approval_status = 'APPROVED'/i);
assert.match(sql, /r\.required_approval_role = 'FOUNDER'/i);
assert.match(sql, /order by o\.updated_at asc, o\.outbox_id asc[\s\S]*limit p_limit/i);
assert.match(sql, /o\.lease_id,[\s\S]*o\.fencing_token/i);
assert.match(sql, /then o\.idempotency_key end,[\s\S]*then o\.payload_digest end,[\s\S]*then o\.payload end/i);
assert.match(sql, /security definer[\s\S]*set search_path = pg_catalog/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);
assert.match(sql, /grant execute on function private\.happy_worker_list_dispatch_recovery_candidates/i);
assert.doesNotMatch(sql, /select\s+(?:o\.)?payload\b|capability_digest|capability_token|auth\.uid\(\)|current_setting\(/i);
assert.match(sql, /v_count <> 23/i);
assert.match(sql, /must not grant worker direct table reads/i);

console.log("Model B bounded recovery discovery RPC contract: PASS");
