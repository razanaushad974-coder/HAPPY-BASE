import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dashboard = readFileSync(
  "src/app/founder/founder-dashboard-client.tsx",
  "utf8",
);

// The founder inbox is populated from the authenticated database read RPC;
// decisions carry the observed mission version and an explicit reason.
assert.match(dashboard, /FOUNDER APPROVAL INBOX/);
assert.match(dashboard, /view: "approvals"/);
assert.match(dashboard, /\/api\/workspace\/missions/);
assert.match(dashboard, /method: "PATCH"/);
assert.match(dashboard, /expectedMissionVersion: item\.version/);
assert.match(dashboard, /decision,/);
assert.match(dashboard, /reason,/);
assert.match(dashboard, /Approve mission/);
assert.match(dashboard, /Reject mission/);
assert.match(dashboard, /MISSION_APPROVAL_VERSION_CONFLICT/);
assert.match(dashboard, /MISSION_APPROVAL_NOT_DEPLOYED/);
assert.match(dashboard, /snapshot\?\.identity/);
assert.match(dashboard, /refreshApprovalInbox\(payload\.identity\.organizationId, payload\.identity\.workspaceId\)/);
const approvalRequest = dashboard.match(
  /method: "PATCH"[\s\S]*?body: JSON\.stringify\(\{([\s\S]*?)\}\),/,
);
assert.ok(approvalRequest, "Founder approval PATCH request must exist.");
assert.doesNotMatch(approvalRequest[1], /\b(?:role|userId|approverId)\s*:/i);
assert.doesNotMatch(dashboard, /setApprovalInbox\(\{[\s\S]*status:\s*["']READY["']/i);

console.log("Founder mission approval inbox UI contract: PASS");
