import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261214_model_b_recovery_discovery_rpc.sql",
  "utf8",
);
const broker = readFileSync(
  "src/core/mission/postgres-worker-database-broker.ts",
  "utf8",
);

assert.match(sql, /DESIGN CANDIDATE ONLY/i);
assert.match(sql, /happy_require_worker_tenant_scope\\([\\s\\S]*'CONTROL'/i);
assert.match(sql, /p_limit < 1 or p_limit > 50/i);
assert.match(sql, /o\\.status = 'DISPATCHED'/i);
assert.match(sql, /left join private\\.happy_dispatch_attempts/i);
assert.match(sql, /when a\\.outbox_id is null then 'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /a\\.provider_started_at is not null or a\\.outcome_status is not null[\\s\\S]*'RECONCILIATION_REQUIRED'/i);
assert.match(sql, /a\\.expires_at <= clock_timestamp\\(\\)[\\s\\S]*'RECOVERY_CANDIDATE'/i);
assert.match(sql, /r\\.approval_status = 'APPROVED'/i);
assert.match(sql, /r\\.required_approval_role = 'FOUNDER'/i);
const discoveryWhere = sql.slice(sql.indexOf("  where o.organization_id"), sql.indexOf("  order by o.updated_at"));
assert.ok(discoveryWhere.length > 0, "recovery discovery WHERE clause must exist");
assert.doesNotMatch(
  discoveryWhere,
  /and\\s*\\(\\s*a\\.outbox_id is null[\\s\\S]*a\\.expires_at <= clock_timestamp\\(\\)\\s*\\)/i,
  "discovery must not filter out live attempt rows before classifying them as BUSY",
);
assert.match(sql, /else 'BUSY'/i, "live unstarted recovery attempts must be surfaced as BUSY");
assert.match(sql, /order by o\\.updated_at asc, o\\.outbox_id asc[\\s\\S]*limit p_limit/i);
assert.match(sql, /o\\.lease_id,[\\s\\S]*o\\.fencing_token/i);
assert.match(sql, /then o\\.idempotency_key end,[\\s\\S]*then o\\.payload_digest end,[\\s\\S]*then o\\.payload end/i);
assert.match(sql, /security definer[\\s\\S]*set search_path = pg_catalog/i);
assert.match(sql, /owner to happy_worker_scheduler_rpc_owner/i);
assert.match(sql, /grant execute on function private\\.happy_worker_list_dispatch_recovery_candidates/i);
assert.doesNotMatch(sql, /select\\s+(?:o\\.)?payload\\b|capability_digest|capability_token|auth\\.uid\\(\\)|current_setting\\(/i);
assert.match(sql, /v_count <> 22/i);
assert.match(sql, /must not grant worker direct table reads/i);

// Keep the SQL RETURNS TABLE contract, SELECT projection, and TypeScript row
// mapper aligned. A positional RETURNS TABLE drift can silently corrupt rows
// even when the RPC name and individual field names still exist.
const returnsTable = sql.match(/returns table \\(([\\s\\S]*?)\\)\\nlanguage plpgsql/i)?.[1];
assert.ok(returnsTable, "recovery discovery SQL must declare its result row contract");
const sqlColumns = [...returnsTable.matchAll(/^\\s*([a-z_]+)\\s+(?:text|uuid|bigint|integer|timestamptz|jsonb)\\s*,?\\s*$/gim)]
  .map((match) => match[1]);
assert.deepEqual(sqlColumns, [
  "candidate_status", "outbox_id", "mission_id", "task_id",
  "execution_request_id", "capability", "action", "lease_id",
  "fencing_token", "attempt", "attempt_epoch", "attempt_expires_at",
  "idempotency_key", "payload_digest", "payload",
], "SQL result columns must remain in the exact broker row order");

const brokerMethod = broker.slice(
  broker.indexOf("async listRecoverableDispatches("),
  broker.indexOf("async recoverDispatchAttempt(", broker.indexOf("async listRecoverableDispatches(")),
);
assert.ok(brokerMethod.length > 0, "broker recovery discovery mapper must exist");
for (const column of sqlColumns) {
  assert.match(
    brokerMethod,
    new RegExp("\\b" + column + "\\s*:", "i"),
    `broker row type must declare SQL result column ${column}`,
  );
}
for (const binding of [
  /nonEmpty\\(row\\.mission_id/,
  /nonEmpty\\(row\\.task_id/,
  /nonEmpty\\(row\\.execution_request_id/,
  /row\\.capability/,
  /row\\.action/,
  /integer\\(row\\.attempt/,
  /row\\.attempt_epoch/,
  /row\\.attempt_expires_at/,
  /row\\.idempotency_key/,
  /row\\.payload_digest/,
  /row\\.payload/,
]) {
  assert.match(brokerMethod, binding, "broker must consume every recovery discovery field by its explicit name");
}
assert.match(sql, /o\\.capability,[\\s\\S]*o\\.action,[\\s\\S]*o\\.lease_id,[\\s\\S]*o\\.fencing_token,[\\s\\S]*o\\.attempt,/i);
assert.match(sql, /o\\.user_id = v_actor/i);
assert.match(sql, /r\\.requester_user_id = v_actor[\\s\\S]*r\\.executor_user_id = v_actor/i);

console.log("Model B bounded recovery discovery RPC contract: PASS");
