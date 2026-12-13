import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const candidate = readFileSync(
  "supabase/drafts/20261213_model_b_recovery_capability_foundation.sql",
  "utf8",
);

assert.match(candidate, /DESIGN CANDIDATE ONLY/i);
assert.match(candidate, /capability_digest bytea not null unique/i);
assert.match(candidate, /octet_length\(capability_digest\) = 32/i);
assert.doesNotMatch(candidate, /capability_token\s+text|raw_token\s+text|token_value\s+text/i);
assert.match(candidate, /references private\.happy_dispatch_attempt_epochs[\s\S]*attempt_id, epoch, claim_token, owner_id[\s\S]*original_lease_id, original_fencing_token/i);
assert.match(candidate, /mission_id, task_id, execution_request_id[\s\S]*references private\.happy_dispatch_attempt_epochs/i);
assert.match(candidate, /references public\.happy_execution_dispatch_outbox[\s\S]*on delete restrict/i);
assert.match(candidate, /foreign key \(execution_request_id\)[\s\S]*references private\.execution_requests\(request_id\)[\s\S]*on delete restrict/i);
assert.match(candidate, /attempt_id uuid not null[\s\S]*epoch bigint not null[\s\S]*claim_token uuid not null/i);
assert.match(candidate, /original_lease_id uuid not null[\s\S]*original_fencing_token bigint not null check \(original_fencing_token >= 1\)/i);
assert.match(candidate, /new\.original_lease_id is distinct from old\.original_lease_id[\s\S]*new\.original_fencing_token is distinct from old\.original_fencing_token/i);
assert.match(candidate, /expires_at <= issued_at \+ interval '5 minutes'/i);
assert.match(candidate, /where consumed_at is null and revoked_at is null/i);
assert.match(candidate, /DISPATCH_RECOVERY_CAPABILITY_APPEND_ONLY/i);
assert.match(candidate, /DISPATCH_RECOVERY_CAPABILITY_BINDING_IMMUTABLE/i);
assert.match(candidate, /ACTIVE -> CONSUMED[\s\S]*ACTIVE -> REVOKED/i);
assert.match(candidate, /enable row level security/i);
assert.match(candidate, /for select to happy_worker_scheduler_rpc_owner/i);
assert.match(candidate, /for insert to happy_worker_scheduler_rpc_owner/i);
assert.match(candidate, /for update to happy_worker_scheduler_rpc_owner/i);
assert.match(candidate, /create policy happy_worker_recovery_capability_update[\s\S]*for update to happy_worker_scheduler_rpc_owner[\s\S]*using \(\s*private\.happy_worker_tenant_scope_policy/i);
const recoveryUpdatePolicy = candidate.match(
  /create policy happy_worker_recovery_capability_update[\s\S]*?using \(([\s\S]*?)\)\s*with check/i,
)?.[1];
assert.ok(recoveryUpdatePolicy, "Recovery capability UPDATE policy must be present");
assert.doesNotMatch(recoveryUpdatePolicy, /consumed_at\s+is\s+null/i);
assert.match(candidate, /grant update \(consumed_at, revoked_at, updated_at\)/i);
assert.match(candidate, /from public, anon, authenticated, service_role, happy_worker_dispatch/i);
assert.match(candidate, /must remain inaccessible outside its RPC owner/i);

console.log("Model B recovery capability storage contract: PASS");