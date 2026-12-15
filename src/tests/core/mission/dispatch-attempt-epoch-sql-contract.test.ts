import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const candidate = readFileSync(
  "supabase/drafts/20261212_worker_dispatch_attempt_epoch_candidate.sql",
  "utf8",
);

assert.match(candidate, /DESIGN CANDIDATE ONLY/i);
assert.match(candidate, /references public\.happy_execution_dispatch_outbox[\s\S]*on delete restrict/i);
assert.match(candidate, /primary key \(organization_id, workspace_id, user_id, outbox_id\)/i);
assert.match(candidate, /provider_started_at timestamptz/i);
assert.match(candidate, /epoch bigint not null check \(epoch >= 1\)/i);
assert.match(candidate, /create table if not exists private\.happy_dispatch_attempt_epochs/i);
assert.match(candidate, /primary key \(organization_id, workspace_id, user_id, outbox_id, epoch\)/i);
assert.match(candidate, /DISPATCH_ATTEMPT_EPOCH_LEDGER_APPEND_ONLY/i);
assert.match(candidate, /for select to happy_worker_scheduler_rpc_owner/i);
assert.match(candidate, /happy_worker_tenant_scope_policy\([\s\S]*organization_id, workspace_id, user_id, 'CONTROL'/i);
assert.match(candidate, /grant select on private\.happy_dispatch_attempt_epochs[\s\S]*to happy_worker_scheduler_rpc_owner/i);
assert.match(candidate, /after insert on private\.happy_dispatch_attempts[\s\S]*happy_record_dispatch_attempt_epoch/i);
assert.match(candidate, /after update of attempt_id, epoch, claim_token, owner_id[\s\S]*happy_record_dispatch_attempt_epoch/i);
assert.match(candidate, /old\.provider_started_at is not null[\s\S]*DISPATCH_ATTEMPT_STARTED_FENCE_IMMUTABLE/i);
assert.match(candidate, /old\.expires_at > clock_timestamp\(\)[\s\S]*DISPATCH_ATTEMPT_TAKEOVER_NOT_AUTHORIZED/i);
assert.match(candidate, /v_outbox\.status is distinct from 'DISPATCHED'/i);
assert.match(candidate, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.doesNotMatch(candidate, /auth\.uid\(\)|current_setting\(/i);
assert.match(candidate, /private\.happy_worker_record_dispatch_outcome\([\s\S]*\)[\s\S]*select \* into v_attempt/i);

const grants = [...candidate.matchAll(/grant execute on function private\.happy_worker_[^\n]+\n\s+to happy_worker_dispatch;/gi)];
const allowlist = [...candidate.matchAll(/'private\.happy_worker_[^']+'::regprocedure/g)];
assert.equal(grants.length, 4, "Exactly four new worker RPC grants are expected.");
assert.equal(allowlist.length, 21, "The exact worker RPC allowlist must contain 17 existing plus four new RPCs; trusted-principal verifier is owner-only.");
assert.match(candidate, /v_execute_count <> cardinality\(v_allowed\)/i);
assert.match(candidate, /v_execute_count <> cardinality\(v_allowed\)/i);
assert.match(candidate, /must not have direct dispatch attempt table privileges/i);
assert.match(candidate, /from public, anon, authenticated, service_role/i);
assert.doesNotMatch(candidate, /grant .* on table .*happy_dispatch_attempts/i);

for (const rpc of [
  "happy_worker_claim_dispatch_attempt",
  "happy_worker_mark_dispatch_provider_start_intent",
  "happy_worker_heartbeat_dispatch_attempt",
  "happy_worker_record_dispatch_attempt_outcome",
]) {
  assert.match(candidate, new RegExp("create or replace function private\\." + rpc + "\\(", "i"));
}

console.log("Dispatch attempt epoch SQL candidate contract: PASS");
