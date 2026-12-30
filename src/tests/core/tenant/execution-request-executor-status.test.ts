import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/execution/requests/[requestId]/route.ts", "utf8");
const board = readFileSync("src/app/workspace/workspace-mission-board.tsx", "utf8");
const grantRoute = readFileSync("src/app/api/execution/requests/[requestId]/file-grant/route.ts", "utf8");

assert.match(route, /supabase\.auth\.getUser\(\)/);
assert.match(route, /SupabaseDurableExecutionRequestStore/);
assert.match(route, /record\.executorUserId !== data\.user\.id/);
assert.match(route, /REQUEST_NOT_FOUND_OR_NOT_EXECUTOR/);
assert.match(route, /Cache-Control.*private, no-store/);
assert.doesNotMatch(route, /executionRequest\.input/);
assert.match(board, /refreshRequestStatus/);
assert.match(board, /\/api\/execution\/requests\/\$\{encodeURIComponent\(activeRequestId\)\}/);
assert.match(board, /activeRequestStatus\?\.approvalStatus === "APPROVED"/);
assert.match(board, /activeRequestStatus\?\.capability === "FILE"/);
assert.match(board, /createFileGrant/);
assert.match(board, /Create approved FILE grant/);
assert.match(board, /Dispatch: NOT_DISPATCHED/);
assert.match(grantRoute, /createOrGetGrant\(requestId, ttlSeconds\)/);
assert.match(grantRoute, /dispatch: "NOT_DISPATCHED"/);

console.log("Executor request status and FILE grant UI contract: PASS");
