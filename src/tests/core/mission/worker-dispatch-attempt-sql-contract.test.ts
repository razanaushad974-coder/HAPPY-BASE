import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261223_worker_dispatch_attempt_rpc_candidate.sql",
  "utf8",
);

for (const rpc of [
  "happy_worker_claim_dispatch_attempt",
  "happy_worker_mark_dispatch_provider_start_intent",
  "happy_worker_heartbeat_dispatch_attempt",
  "happy_worker_record_dispatch_attempt_outcome",
]) {
  assert.match(sql, new RegExp("create or replace function private\\." + rpc + "\\(", "i"),
    "Candidate must define " + rpc + ".");
  assert.match(sql, new RegExp("revoke all on function private\\." + rpc + "\\(", "i"),
    "Candidate must withhold direct EXECUTE grants for " + rpc + ".");
}

assert.match(sql, /create table if not exists private\.happy_dispatch_attempts/i);
assert.match(sql, /enable row level security/i);
assert.match(sql, /revoke all on private\.happy_dispatch_attempts from public, anon, authenticated, service_role/i);
assert.match(sql, /state in \('CLAIMED','START_COMMITTED','RECORDED','RECONCILIATION_ONLY'\)/i);
assert.match(sql, /v_attempt\.state in \('START_COMMITTED','RECORDED','RECONCILIATION_ONLY'\)[\s\S]*?return query select 'RECONCILIATION_ONLY'/i,
  "A provider-started attempt must never be reclaimed for replay.");
assert.match(sql, /if v_attempt\.lease_until > clock_timestamp\(\) then[\s\S]*?return query select 'BUSY'/i,
  "A live renewable attempt lease must prevent a second claim.");
assert.match(sql, /epoch\s*=\s*a\.epoch\s*\+\s*1/i,
  "Expired pre-start takeover must advance the fencing epoch.");
assert.match(sql, /v_attempt\.outcome_status=p_status[\s\S]*?v_outbox\.status IS NOT DISTINCT FROM p_status[\s\S]*?v_outbox\.outcome=p_outcome/i,
  "Outcome retry must require exact status and JSONB payload equality, including NULL-safe status comparison.");
assert.match(sql, /raise exception 'DISPATCH_ATTEMPT_OUTCOME_CONFLICT'/i);
assert.match(sql, /if v_attempt\.state='RECORDED' then[\s\S]*?return v_outbox;[\s\S]*?raise exception 'DISPATCH_ATTEMPT_OUTCOME_CONFLICT'/i,
  "Exact committed outcome readback must precede renewable-lease expiry rejection.");
assert.match(sql, /if v_outbox\.status IS DISTINCT FROM 'DISPATCHED' then return 'TERMINAL'; end if;/i,
  "Heartbeat must stop renewing an attempt after its outbox becomes terminal, including a NULL status.");
assert.match(sql, /if v_outbox\.status IS DISTINCT FROM 'DISPATCHED' then/i,
  "Claim and provider-start intent must fail closed for a NULL or non-dispatched outbox.");

assert.match(sql, /if p_status is null\s+or p_status not in \('ACKNOWLEDGED','AMBIGUOUS','FAILED','RECONCILIATION_REQUIRED'\)/i,
  "Attempt outcome RPC must reject SQL NULL status explicitly.");
assert.match(sql, /v_attempt\.attempt_id IS DISTINCT FROM p_attempt_id[\s\S]*?v_attempt\.epoch IS DISTINCT FROM p_epoch[\s\S]*?v_attempt\.claim_token IS DISTINCT FROM p_claim_token/i,
  "Dispatch attempt fences must use NULL-safe comparisons so missing fence fields cannot bypass validation.");
assert.match(sql, /v_lease\.lease_id IS DISTINCT FROM p_lease_id[\s\S]*?v_lease\.owner_id IS DISTINCT FROM p_owner_id[\s\S]*?v_lease\.fencing_token IS DISTINCT FROM p_fencing_token/i,
  "Task lease fences must reject NULL lease identifiers, owners and fencing tokens.");
assert.match(sql, /v_lease\.fencing_token IS DISTINCT FROM v_outbox\.fencing_token[\s\S]*?v_lease\.owner_id IS DISTINCT FROM p_owner_id/i,
  "Heartbeat must reject NULL task lease owners before extending an attempt lease.");
assert.match(sql, /v_lease\.owner_id IS DISTINCT FROM p_owner_id[\s\S]*?if v_outbox\.status IS DISTINCT FROM 'DISPATCHED' then/i,
  "Outcome recording must reject NULL task lease owners and NULL outbox status.");

assert.match(sql, /private\.happy_require_worker_tenant_scope\([\s\S]*?'CONTROL'/i,
  "Every worker RPC must validate its authenticated tenant scope.");
assert.doesNotMatch(sql, /grant execute on function private\.happy_worker_(?:claim|mark|heartbeat|record)_dispatch_attempt/i,
  "The draft candidate must not enable RPC execution grants.");
assert.match(sql, /design draft only: do not apply to hosted supabase or production/i);

console.log("Worker dispatch-attempt SQL contract: PASS");




// Every RPC is SECURITY DEFINER with a closed search_path. Tenant authorization
// must happen before any tenant-owned row is read, and all mutating paths use
// the same lease -> outbox -> attempt lock order.
function rpcBody(name: string): string {
  const start = sql.search(new RegExp("create or replace function private\\." + name + "\\(", "i"));
  assert.notEqual(start, -1, "Missing RPC definition: " + name);
  const nextFunction = sql.indexOf("\ncreate or replace function ", start + 1);
  const nextRevoke = sql.indexOf("\nrevoke all on function ", start + 1);
  const ends = [nextFunction, nextRevoke].filter((index) => index >= 0);
  const end = ends.length ? Math.min(...ends) : sql.length;
  return sql.slice(start, end);
}

for (const rpc of [
  "happy_worker_claim_dispatch_attempt",
  "happy_worker_mark_dispatch_provider_start_intent",
  "happy_worker_heartbeat_dispatch_attempt",
  "happy_worker_record_dispatch_attempt_outcome",
]) {
  const body = rpcBody(rpc);
  assert.match(body, /security definer\s+set search_path = pg_catalog/i,
    rpc + " must execute with SECURITY DEFINER and a closed search_path.");
  assert.match(body, /private\.happy_require_worker_tenant_scope\([\s\S]*?'CONTROL'/i,
    rpc + " must authenticate the worker tenant scope.");
  const authorization = body.indexOf("private.happy_require_worker_tenant_scope");
  const firstTenantRead = body.search(/\bselect\s+\*\s+into\s+v_(?:outbox|lease|attempt)/i);
  assert.ok(authorization >= 0 && firstTenantRead > authorization,
    rpc + " must authorize before reading tenant-owned rows.");
  assert.doesNotMatch(body, /\bexecute\s+/i,
    rpc + " must not construct or execute dynamic SQL.");
}

for (const rpc of [
  "happy_worker_claim_dispatch_attempt",
  "happy_worker_mark_dispatch_provider_start_intent",
  "happy_worker_heartbeat_dispatch_attempt",
  "happy_worker_record_dispatch_attempt_outcome",
]) {
  const body = rpcBody(rpc);
  const leaseLock = body.search(/select\s+\*\s+into\s+v_lease[\s\S]*?for update/i);
  const outboxLock = body.search(/select\s+\*\s+into\s+v_outbox\s+from public\.happy_execution_dispatch_outbox[^;]*?for update/i);
  const attemptLock = body.search(/select\s+\*\s+into\s+v_attempt[\s\S]*?for update/i);
  assert.ok(leaseLock >= 0 && outboxLock > leaseLock && attemptLock > outboxLock,
    rpc + " must preserve lease -> outbox -> attempt row-lock ordering.");
}

assert.match(sql, /primary key \(organization_id, workspace_id, user_id, outbox_id\)/i,
  "Attempt state must be uniquely scoped to one tenant outbox.");
assert.match(sql, /unique \(organization_id, workspace_id, user_id, attempt_id\)/i,
  "Attempt identifiers must be unique within their tenant scope.");
assert.match(sql, /on delete restrict/i,
  "Dispatch attempt history must not cascade-delete with its outbox.");

// Attempt fence expiry is immutable for the lifetime of one attempt. Heartbeats
// may renew only lease_until; they must never rewrite the claim fence.
const claimBody = rpcBody("happy_worker_claim_dispatch_attempt");
const startBody = rpcBody("happy_worker_mark_dispatch_provider_start_intent");
const heartbeatBody = rpcBody("happy_worker_heartbeat_dispatch_attempt");
const outcomeBody = rpcBody("happy_worker_record_dispatch_attempt_outcome");

assert.match(claimBody, /expires_at=clock_timestamp\(\)\+make_interval/i,
  "A newly acquired or taken-over attempt must receive a database-generated immutable expiry fence.");
assert.match(claimBody, /epoch=a\.epoch\+1[\s\S]*?claim_token=gen_random_uuid\(\)/i,
  "An expired pre-start takeover must rotate both epoch and claim token.");
assert.match(startBody, /set state='START_COMMITTED',provider_id=p_provider_id,updated_at=clock_timestamp\(\)/i,
  "Provider-start intent must durably bind the provider ID before dispatch.");
assert.doesNotMatch(heartbeatBody, /set[\s\S]{0,300}?expires_at\s*=/i,
  "Attempt heartbeat must not mutate the immutable claim expiry fence.");
assert.match(heartbeatBody, /set lease_until=clock_timestamp\(\)\+make_interval/i,
  "Attempt heartbeat must renew only the renewable lease_until value.");
assert.match(outcomeBody, /set state='RECORDED',outcome_status=p_status,updated_at=clock_timestamp\(\)/i,
  "Outcome persistence must atomically mark the attempt recorded with its terminal status.");

for (const rpc of [
  "happy_worker_claim_dispatch_attempt",
  "happy_worker_mark_dispatch_provider_start_intent",
  "happy_worker_heartbeat_dispatch_attempt",
  "happy_worker_record_dispatch_attempt_outcome",
]) {
  const revoke = new RegExp(
    "revoke all on function private\\." + rpc +
    "\\([\\s\\S]*?\\)\\s+from public,\\s*anon,\\s*authenticated,\\s*service_role",
    "i",
  );
  assert.match(sql, revoke,
    rpc + " must explicitly revoke execution from public, anon, authenticated and service_role.");
}

