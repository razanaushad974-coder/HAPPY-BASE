import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const candidate = readFileSync(
  "supabase/drafts/20261207_execution_invocation_ledger_candidate.sql",
  "utf8",
);
const adapter = readFileSync(
  "src/core/mission/postgres-execution-invocation-ledger.ts",
  "utf8",
);

assert.match(candidate, /DESIGN-ONLY PostgreSQL execution invocation ledger/i);
assert.match(candidate, /primary key \(organization_id, workspace_id, user_id, idempotency_key\)/i);
assert.match(candidate, /unique \(organization_id, workspace_id, user_id, outbox_id\)/i);
assert.match(candidate, /references public\.happy_execution_dispatch_outbox/i);
assert.match(candidate, /status text not null check \(status in \('IN_PROGRESS','COMPLETED'\)\)/i);
assert.match(candidate, /EXECUTION_INVOCATION_APPEND_ONLY/i);
assert.match(candidate, /EXECUTION_INVOCATION_IMMUTABLE_BINDING/i);
assert.match(candidate, /EXECUTION_INVOCATION_ILLEGAL_TRANSITION/i);
assert.match(candidate, /before truncate on private\.happy_execution_invocations/i);
assert.match(candidate, /EXECUTION_INVOCATION_APPEND_ONLY'[\s\S]*?before truncate/i);
assert.match(candidate, /private\.happy_require_worker_tenant_scope\([\s\S]*'CONTROL'/i);
assert.match(candidate, /private\.happy_require_worker_tenant_scope\([\s\S]*'VERIFY'/i);
assert.match(candidate, /v_outbox\.status <> 'DISPATCHED'/i);
assert.match(candidate, /v_existing\.provider_request_id <> p_provider_request_id/i);
assert.match(candidate, /length\(btrim\(coalesce\(p_observation->>'provider',''\)\)\) = 0/i);
assert.match(candidate, /length\(btrim\(coalesce\(p_observation->>'providerRequestId',''\)\)\) = 0/i);
assert.match(candidate, /i\.provider_request_id = p_observation->>'providerRequestId'/i);
assert.match(candidate, /p_observation->'response'->>'requestId' is distinct from v_execution_request_id/i);
assert.match(candidate, /jsonb_typeof\(p_observation->'response'->'evidenceIds'\) is distinct from 'array'/i);
assert.match(candidate, /count\(distinct evidence_id\)/i);
assert.match(candidate, /pg_input_is_valid\(p_observation->'response'->>'completedAt', 'timestamptz'\)/i);
assert.match(candidate, /INVALID_EXECUTION_INVOCATION_ACKNOWLEDGEMENT/i);
assert.match(candidate, /INVALID_EXECUTION_INVOCATION_EVIDENCE_IDS/i);
assert.match(candidate, /INVALID_EXECUTION_INVOCATION_FAILURE/i);
const completionFunction = candidate.match(
  /create or replace function private\.happy_worker_complete_execution_invocation\([\s\S]*?as \$complete_invocation\$([\s\S]*?)\$complete_invocation\$;/i,
);
assert.ok(completionFunction, "completion function must have a complete, balanced dollar-quoted body");
assert.match(
  completionFunction[1],
  /p_payload_digest is null or p_payload_digest !~ '\^sha256:\[a-f0-9\]\{64\}\

assert.match(candidate, /revoke all on function private\.happy_worker_claim_execution_invocation/i);
assert.match(candidate, /revoke all on function private\.happy_worker_complete_execution_invocation/i);
assert.match(candidate, /revoke all on function private\.happy_worker_lookup_execution_invocation/i);
assert.match(candidate, /from public, anon, authenticated, service_role/i);
assert.doesNotMatch(candidate, /grant execute on function/i);
assert.doesNotMatch(candidate, /auth\.uid\(\)|current_setting\(/i);

assert.match(adapter, /completedObservation/);
assert.match(adapter, /typeof row\.providerRequestId === "string" && row\.providerRequestId\.trim\(\)/);
assert.match(adapter, /EXECUTION_LEDGER_INVALID_OBSERVATION/);
assert.match(adapter, /EXECUTION_LEDGER_PROVIDER_REQUEST_ID_MISMATCH/);
assert.equal(
  (adapter.match(/completedObservation\(row\.provider_request_id, row\.observation\)/g) ?? []).length,
  2,
  "claim replay and lookup must both bind observations to the stored provider request id",
);

console.log("Execution invocation ledger SQL candidate contract: PASS");
/,
  "completion function must preserve the full SHA-256 digest constraint",
);


assert.match(candidate, /revoke all on function private\.happy_worker_claim_execution_invocation/i);
assert.match(candidate, /revoke all on function private\.happy_worker_complete_execution_invocation/i);
assert.match(candidate, /revoke all on function private\.happy_worker_lookup_execution_invocation/i);
assert.match(candidate, /from public, anon, authenticated, service_role/i);
assert.doesNotMatch(candidate, /grant execute on function/i);
assert.doesNotMatch(candidate, /auth\.uid\(\)|current_setting\(/i);

assert.match(adapter, /completedObservation/);
assert.match(adapter, /typeof row\.providerRequestId === "string" && row\.providerRequestId\.trim\(\)/);
assert.match(adapter, /EXECUTION_LEDGER_INVALID_OBSERVATION/);
assert.match(adapter, /EXECUTION_LEDGER_PROVIDER_REQUEST_ID_MISMATCH/);
assert.equal(
  (adapter.match(/completedObservation\(row\.provider_request_id, row\.observation\)/g) ?? []).length,
  2,
  "claim replay and lookup must both bind observations to the stored provider request id",
);

console.log("Execution invocation ledger SQL candidate contract: PASS");
