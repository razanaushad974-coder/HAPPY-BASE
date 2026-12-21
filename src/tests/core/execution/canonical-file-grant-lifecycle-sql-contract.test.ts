import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(
  "supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql",
  "utf8",
);
const runtime = readFileSync(
  "src/core/execution/file-execution-adapter.ts",
  "utf8",
);
const composition = readFileSync(
  "src/core/execution/supabase-file-execution-composition.ts",
  "utf8",
);

// Guard the design-only SQL contract without treating it as a deployed migration.
assert.match(sql, /DESIGN-ONLY canonical FILE mutation grant lifecycle candidate/i);
assert.match(sql, /DO NOT add to supabase\/migrations or apply to hosted\/shared\/production Supabase/i);
assert.match(sql, /happy_file_grant_lifecycle_rpc_owner[\s\S]*NOLOGIN NOINHERIT NOSUPERUSER/i);
assert.match(sql, /NOBYPASSRLS/i);
assert.match(sql, /create table private\.file_mutation_approval_grants/i);
assert.match(sql, /create table private\.file_mutation_approval_events/i);
assert.match(sql, /references private\.execution_requests\(request_id\) on delete restrict/i);
assert.match(sql, /happy_file_grant_requester_executor_self_v1/i);
assert.match(sql, /happy_file_grant_no_self_approval/i);
assert.match(sql, /required_role text not null default 'FOUNDER' check \(required_role='FOUNDER'\)/i);
assert.match(sql, /status in \('PENDING','APPROVED','REJECTED','REVOKED','CONSUMED'\)/i);

const normalizedSql = sql.toLowerCase();
const parserStart = normalizedSql.indexOf("create or replace function private.happy_file_mutation_operation_input(");
const parserEnd = normalizedSql.indexOf("create or replace function private.happy_file_mutation_operation_digest_v2(", parserStart);
assert.ok(parserStart >= 0 && parserEnd > parserStart, "persisted operation parser boundaries must exist");
const parser = sql.slice(parserStart, parserEnd);
assert.match(parser, /jsonb_object_keys\(p_input\)/i);
assert.match(parser, /jsonb_array_length\(v_operation\)<>1/i);
assert.match(parser, /'CREATE','MODIFY','COPY','MOVE','RENAME','DELETE'/i);
assert.doesNotMatch(parser, /'READ'/i);
assert.match(parser, /\[\[:cntrl:\]\]/i);
assert.match(parser, /left\(v_operation->>'path',1\)/i);
assert.match(parser, /\^\[A-Za-z\]:/i);
assert.match(parser, /replace\(v_operation->>'path'/i);
assert.match(parser, /replace\(v_operation->>'destinationPath'/i);
assert.match(parser, /~ '\(\^\|\/\)\\\.\\\.\(\/\|\$\)'/i, "normalized path traversal segments must be rejected");

const digestStart = normalizedSql.indexOf("create or replace function private.happy_file_mutation_operation_digest_v2(");
const digestEnd = normalizedSql.indexOf("do $identity_policies$", digestStart);
assert.ok(digestStart >= 0 && digestEnd > digestStart, "V2 digest function boundaries must exist");
const digest = sql.slice(digestStart, digestEnd);
assert.match(digest, /HAPPY_FILE_MUTATION_OPERATION_V2/);
assert.match(digest, /octet_length\(convert_to\(/i);
assert.match(digest, /extensions\.digest\([\s\S]*'sha256'/i);

for (const rpc of [
  "create_authenticated_file_mutation_approval_grant",
  "decide_authenticated_file_mutation_approval_grant",
  "revoke_authenticated_file_mutation_approval_grant",
  "resolve_authenticated_file_mutation_approval_grant",
  "resolve_authenticated_file_mutation_approver_membership",
  "consume_file_mutation_approval_grant",
  "list_authenticated_pending_file_mutation_approval_grants",
]) {
  assert.ok(normalizedSql.includes(`function public.${rpc}(`), `missing FILE lifecycle RPC: ${rpc}`);
}
assert.match(sql, /v_request\.status<>'READY'[\s\S]*v_request\.approval_status<>'APPROVED'/i);
assert.match(sql, /v_request\.capability<>'FILE'/i);
assert.match(sql, /v_request\.requester_user_id<>v_executor/i);
assert.match(sql, /om\.status='ACTIVE' AND om\.role='FOUNDER'/i);
assert.match(sql, /IF NOT FOUND OR v_hint\.executor_user_id=v_actor OR v_hint\.requester_user_id=v_actor THEN RETURN false/i);
assert.match(sql, /g\.executor_user_id=private\.happy_current_authenticated_user_id\(\)/i);
assert.match(sql, /g\.operation_digest=private\.happy_file_mutation_operation_digest_v2/i);
assert.match(sql, /status='CONSUMED',consumed_at=v_now/i);
assert.match(sql, /status='APPROVED' AND consumed_at IS NULL/i);
assert.match(sql, /before update or delete on private\.file_mutation_approval_events/i);

assert.match(sql, /revoke all on function public\.consume_file_mutation_approval_grant[\s\S]*from public,anon,service_role/i);
assert.match(sql, /grant execute on function public\.consume_file_mutation_approval_grant[\s\S]*to authenticated/i);
assert.match(sql, /revoke all on function private\.happy_file_mutation_operation_input[\s\S]*from public,anon,authenticated,service_role/i);
assert.doesNotMatch(sql, /grant execute on function public\.[^;]*\bto service_role/i);
assert.doesNotMatch(sql, /grant execute on function public\.[^;]*\bto anon/i);

assert.match(runtime, /extractOperation\(/);
assert.match(runtime, /expectedPreviousContentHash/);
assert.match(composition, /FILE READ is not connected/);

console.log("Canonical FILE grant lifecycle SQL candidate contract: PASS");
