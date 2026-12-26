import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const dashboard = readFileSync("src/app/founder/founder-dashboard-client.tsx", "utf8");

assert.match(dashboard, /const fileGrantInboxRequestRef = useRef\(0\)/);
assert.match(dashboard, /const approvalInboxRequestRef = useRef\(0\)/);
assert.match(dashboard, /const invalidateApprovalInbox = useCallback\(\(\) => \{\s*approvalInboxRequestRef\.current \+= 1;\s*setApprovalInbox\(null\);\s*setApprovalReasons\(\{\}\);\s*setApprovalBusyId\(""\)/);
assert.match(dashboard, /const requestVersion = \+\+approvalInboxRequestRef\.current/);
assert.match(dashboard, /if \(requestVersion !== approvalInboxRequestRef\.current\) return;\s*if \(!response\.ok/);
assert.match(dashboard, /if \(requestVersion !== approvalInboxRequestRef\.current\) return;\s*setApprovalInbox\(null\);\s*setApprovalError\(true\)/);
assert.match(dashboard, /const tenantRequestVersion = approvalInboxRequestRef\.current/);
assert.match(dashboard, /if \(tenantRequestVersion !== approvalInboxRequestRef\.current\) return;/);
assert.match(dashboard, /finally \{\s*if \(tenantRequestVersion === approvalInboxRequestRef\.current\) \{\s*setApprovalBusyId\(""\)/);

assert.match(dashboard, /const invalidateFileGrantInbox = useCallback\(\(\) => \{\s*fileGrantInboxRequestRef\.current \+= 1;\s*setFileGrantInbox\(null\);\s*setFileGrantReasons\(\{\}\);\s*setFileGrantBusyId\(""\)/);
assert.match(dashboard, /const requestVersion = \+\+fileGrantInboxRequestRef\.current/);
assert.match(dashboard, /if \(requestVersion !== fileGrantInboxRequestRef\.current\) return;\s*if \(!response\.ok/);
assert.match(dashboard, /if \(requestVersion !== fileGrantInboxRequestRef\.current\) return;\s*setFileGrantInbox\(null\);\s*setFileGrantInboxMessage\("Could not reach the authenticated FILE grant inbox\."\)/);

const tenantSelection = dashboard.slice(
  dashboard.indexOf("setSelectedTenant(event.target.value)"),
  dashboard.indexOf("</select>", dashboard.indexOf("setSelectedTenant(event.target.value)")),
);
assert.match(tenantSelection, /invalidateApprovalInbox\(\)/);
assert.match(tenantSelection, /invalidateFileGrantInbox\(\)/);
assert.match(dashboard, /setWorkspaceId\(event\.target\.value\); setSnapshot\(null\); invalidateApprovalInbox\(\); invalidateFileGrantInbox\(\)/);

const verify = dashboard.slice(
  dashboard.indexOf("async function verify("),
  dashboard.indexOf("async function ", dashboard.indexOf("async function verify(") + 20),
);
assert.match(verify, /invalidateApprovalInbox\(\)/);
assert.match(verify, /invalidateFileGrantInbox\(\)/);
assert.match(dashboard, /const tenantRequestVersion = fileGrantInboxRequestRef\.current/);
assert.match(dashboard, /if \(tenantRequestVersion !== fileGrantInboxRequestRef\.current\) return;/);

const decision = dashboard.slice(
  dashboard.indexOf("function decideFileGrant("),
  dashboard.indexOf("async function revokeFileGrant"),
);

const revoke = dashboard.slice(
  dashboard.indexOf("async function revokeFileGrant("),
  dashboard.indexOf("async function loadMissionRecovery", dashboard.indexOf("async function revokeFileGrant(")),
);
assert.match(revoke, /\/api\/execution\/file-grants\/\$\{encodeURIComponent\(grant\.grantId\)\}\/revoke/);
assert.match(revoke, /method: "POST"/);
assert.match(revoke, /body: JSON\.stringify\(\{ reason \}\)/);
assert.match(revoke, /payload\.status !== "REVOKED"/);
assert.match(revoke, /tenantRequestVersion !== fileGrantInboxRequestRef\.current/);
assert.match(revoke, /finally \{\s*if \(tenantRequestVersion === fileGrantInboxRequestRef\.current\) \{\s*setFileGrantBusyId\(""\)/);
assert.match(decision, /finally \{\s*if \(tenantRequestVersion === fileGrantInboxRequestRef\.current\) \{\s*setFileGrantBusyId\(""\)/);
assert.match(dashboard, /onClick=\{\(\) => void revokeFileGrant\(grant\)\}/);
assert.match(dashboard, />Revoke FILE grant<\/button>/);


console.log("Founder mission approval and FILE inbox stale-response isolation: PASS");
