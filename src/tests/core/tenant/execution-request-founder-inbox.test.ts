import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const migration = readFileSync(
  "supabase/migrations/20261226110000_0035_execution_request_founder_inbox.sql",
  "utf8",
);
const route = readFileSync("src/app/api/execution/requests/pending/route.ts", "utf8");
const dashboard = readFileSync("src/app/founder/founder-dashboard-client.tsx", "utf8");
const decisionRoute = readFileSync("src/app/api/execution/requests/[requestId]/route.ts", "utf8");
const decisionStore = readFileSync("src/core/tenant/supabase-named-executor-context-provider.ts", "utf8");

assert.match(migration, /list_authenticated_pending_execution_requests/);
assert.match(migration, /happy_execution_request_decision_rpc_owner/);
assert.match(migration, /happy_is_active_founder_approval_scope/);
assert.match(migration, /requester_user_id <> private\.happy_current_authenticated_user_id\(\)/);
assert.match(migration, /status = 'WAITING_APPROVAL'/);
assert.match(migration, /approval_status = 'PENDING'/);
assert.match(migration, /limit greatest\(1, least\(coalesce\(p_limit,25\),50\)\)/);
assert.match(migration, /from public, anon, service_role/);

assert.match(route, /resolveSupabaseRequestTenantContext/);
assert.match(route, /hasFounderDashboardAccess/);
assert.match(route, /list_authenticated_pending_execution_requests/);
assert.match(route, /Cache-Control.*private, no-store/);
assert.doesNotMatch(route, /service_role/);

assert.match(dashboard, /EXECUTION REQUEST APPROVALS/);
assert.match(dashboard, /\/api\/execution\/requests\/pending/);
assert.match(dashboard, /decideExecutionRequest\(item, "APPROVED"\)/);
assert.match(dashboard, /decideExecutionRequest\(item, "REJECTED"\)/);
assert.match(dashboard, /dispatch was not performed/i);
assert.match(dashboard, /\/api\/execution\/requests\/\$\{encodeURIComponent\(item\.requestId\)\}/);
assert.doesNotMatch(dashboard, /\/api\/execution\/requests\/\$\{encodeURIComponent\(item\.requestId\)\}\/decision/);
assert.match(decisionRoute, /export async function POST/);
assert.match(decisionRoute, /SupabaseExecutionRequestApprovalDecisionStore/);
assert.match(decisionStore, /decide_authenticated_execution_request/);
assert.match(decisionRoute, /APPROVAL_DENIED_OR_REQUEST_NOT_PENDING/);
assert.match(decisionRoute, /dispatch: "NOT_DISPATCHED"/);
assert.match(decisionRoute, /ORIGIN_NOT_ALLOWED/);
assert.match(decisionRoute, /readBoundedJsonRequest/);
assert.match(decisionRoute, /supabase\.auth\.getUser\(\)/);
assert.doesNotMatch(decisionRoute, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);

console.log("Founder execution-request inbox contract: PASS");
