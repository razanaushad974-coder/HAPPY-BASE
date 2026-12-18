import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const inbox = readFileSync("src/app/api/execution/file-grants/route.ts", "utf8");
const create = readFileSync("src/app/api/execution/requests/[requestId]/file-grant/route.ts", "utf8");
const decide = readFileSync("src/app/api/execution/file-grants/[grantId]/decision/route.ts", "utf8");
const revoke = readFileSync("src/app/api/execution/file-grants/[grantId]/revoke/route.ts", "utf8");
const lifecycleSql = readFileSync("supabase/drafts/20261218_canonical_file_mutation_grant_lifecycle_candidate.sql", "utf8");

for (const route of [inbox, create, decide, revoke]) {
  assert.match(route, /createClient\(\)/);
  assert.match(route, /supabase\.auth\.getUser\(\)/);
  assert.match(route, /SupabaseAuthenticatedFileMutationGrantLifecycleStore/);
  assert.match(route, /SupabaseFileMutationGrantLifecycleRpcClient/);
  assert.match(route, /Cache-Control.*private, no-store/);
  assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);
}

assert.match(inbox, /export async function GET\(request: NextRequest\)/);
assert.match(inbox, /listPendingGrants\(organizationId, workspaceId, limit\)/);
assert.match(inbox, /UUID_PATTERN/);
assert.match(inbox, /limit > 100/);
assert.match(inbox, /FILE_GRANT_INBOX_NOT_YET_CONNECTED/);
assert.doesNotMatch(inbox, /\.from\(/);

assert.match(create, /export async function POST/);
assert.match(create, /readBoundedJsonRequest\(request, 8 \* 1024\)/);
assert.match(create, /ORIGIN_NOT_ALLOWED/);
assert.match(create, /INVALID_FILE_GRANT_TTL/);
assert.match(create, /createOrGetGrant\(requestId, ttlSeconds\)/);
assert.match(create, /dispatch: "NOT_DISPATCHED"/);
assert.doesNotMatch(create, /body\.(requester|executor|approver|userId)/i);

assert.match(decide, /readBoundedJsonRequest\(request, 8 \* 1024\)/);
assert.match(decide, /ORIGIN_NOT_ALLOWED/);
assert.match(decide, /INVALID_FILE_GRANT_DECISION/);
assert.match(decide, /decideGrant\(grantId, body\.decision, body\.reason\.trim\(\)\)/);
assert.match(decide, /dispatch: "NOT_DISPATCHED"/);
assert.doesNotMatch(decide, /body\.(approver|userId|role)/i);

assert.match(revoke, /readBoundedJsonRequest\(request, 8 \* 1024\)/);
assert.match(revoke, /ORIGIN_NOT_ALLOWED/);
assert.match(revoke, /INVALID_FILE_GRANT_REVOCATION/);
assert.match(revoke, /revokeGrant\(grantId, body\.reason\.trim\(\)\)/);
assert.match(revoke, /dispatch: "NOT_DISPATCHED"/);
assert.doesNotMatch(revoke, /body\.(actor|userId|role)/i);

for (const internalFunction of [
  "happy_file_mutation_operation_input",
  "happy_file_mutation_operation_digest_v2",
  "guard_file_mutation_grant_insert",
  "guard_file_mutation_grant_update",
  "reject_file_mutation_approval_event_mutation",
]) {
  const escaped = internalFunction;
  assert.match(
    lifecycleSql,
    new RegExp("REVOKE ALL ON FUNCTION private\\." + escaped + "\\([\\s\\S]*?FROM PUBLIC,anon,authenticated,service_role;", "i"),
    `Internal FILE lifecycle helper ${internalFunction} must not become an executable worker RPC.`,
  );
}
assert.match(lifecycleSql, /FOREACH v_role IN ARRAY ARRAY\[[\s\S]*?\x27happy_worker_dispatch\x27[\s\S]*?\x27happy_worker_scheduler_rpc_owner\x27[\s\S]*?\x27happy_worker_registry_owner\x27[\s\S]*?\]/);
assert.match(lifecycleSql, /REVOKE ALL ON FUNCTION %s FROM %I/);

console.log("Authenticated FILE grant route contracts: PASS");
