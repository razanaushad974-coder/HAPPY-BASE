import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/workspace/missions/route.ts", "utf8");

// Contract-level checks complement the TypeScript build. The route must bind
// every read/write to the request JWT and independently verified membership.
assert.match(route, /resolveSupabaseRequestTenantContext/);
assert.match(route, /createClient\(\)/);
assert.match(route, /tenant\.context\.actor\.userId/);
assert.match(route, /SupabaseTenantPersistenceAdapter/);
assert.match(route, /const MAX_TASKS = 500/);
assert.match(route, /new MissionOrchestrator\(\)\.createDurable/);
assert.match(route, /readBoundedJsonRequest/);
assert.match(route, /MAX_CREATE_BODY_BYTES/);
assert.match(route, /ORIGIN_NOT_ALLOWED/);
assert.match(route, /UNSUPPORTED_MEDIA_TYPE/);
assert.match(route, /INVALID_EXECUTION_PLAN/);
assert.match(route, /APPROVAL_REQUIRED_ACTIONS/);
assert.match(route, /plan\.risk !== "LOW"/);
assert.match(route, /status: requiresApproval \? "WAITING_APPROVAL" : plan\.status/);
assert.match(route, /MISSION_CREATED_WAITING_APPROVAL/);
assert.match(route, /NOT_YET_CONNECTED_FAIL_CLOSED/);
assert.match(route, /ATOMIC_MISSION_PERSISTENCE_NOT_DEPLOYED/);
assert.doesNotMatch(route, /SUPABASE_SERVICE_ROLE_KEY|service_role/i);
assert.doesNotMatch(route, /\.from\(["']happy_tenant_records/);

console.log("Authenticated workspace mission route contract: PASS");
