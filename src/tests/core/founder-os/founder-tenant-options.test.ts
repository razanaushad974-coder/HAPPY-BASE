import assert from "node:assert/strict";

import { parseFounderTenantOptions } from "../../../core/founder-os/founder-tenant-options";

const organizationId = "11111111-1111-4111-8111-111111111111";
const workspaceId = "22222222-2222-4222-8222-222222222222";

assert.deepEqual(
  parseFounderTenantOptions([{
    organization_id: organizationId.toUpperCase(),
    workspace_id: workspaceId,
    organization_role: " founder ",
    workspace_role: "OWNER",
  }]),
  [{
    organizationId,
    workspaceId,
    organizationRole: "FOUNDER",
    workspaceRole: "OWNER",
  }],
  "normalizes UUIDs and accepts exact normalized FOUNDER role",
);

assert.deepEqual(
  parseFounderTenantOptions([{
    organization_id: organizationId,
    workspace_id: workspaceId,
    organization_role: "FOUNDER",
    workspace_role: "OWNER",
    organization_name: "HAPPY PERSON PRIVATE LIMITED",
    workspace_name: "Founder Workspace",
  }]),
  [{
    organizationId,
    workspaceId,
    organizationRole: "FOUNDER",
    workspaceRole: "OWNER",
    organizationName: "HAPPY PERSON PRIVATE LIMITED",
    workspaceName: "Founder Workspace",
  }],
  "preserves validated tenant display names for the founder selector",
);
assert.equal(
  parseFounderTenantOptions([{
    organization_id: organizationId,
    workspace_id: workspaceId,
    organization_role: "FOUNDER",
    workspace_role: "OWNER",
    organization_name: "x".repeat(121),
  }]),
  null,
  "rejects oversized display names",
);

assert.deepEqual(parseFounderTenantOptions([]), [], "accepts an empty founder scope list");
assert.equal(
  parseFounderTenantOptions([{ organization_id: organizationId, workspace_id: workspaceId, organization_role: "ADMIN", workspace_role: "OWNER" }]),
  null,
  "rejects non-founder organization roles",
);
assert.equal(
  parseFounderTenantOptions([{ organization_id: organizationId, workspace_id: "not-a-uuid", organization_role: "FOUNDER", workspace_role: "OWNER" }]),
  null,
  "rejects malformed tenant identifiers",
);
assert.equal(
  parseFounderTenantOptions([
    { organization_id: organizationId, workspace_id: workspaceId, organization_role: "FOUNDER", workspace_role: "OWNER" },
    { organization_id: organizationId, workspace_id: workspaceId, organization_role: "FOUNDER", workspace_role: "OWNER" },
  ]),
  null,
  "rejects duplicate scopes rather than silently collapsing ambiguous RPC output",
);
assert.equal(
  parseFounderTenantOptions(Array.from({ length: 101 }, (_, index) => ({
    organization_id: organizationId,
    workspace_id: `22222222-2222-4222-8222-${String(index + 1).padStart(12, "0")}`,
    organization_role: "FOUNDER",
    workspace_role: "OWNER",
  }))),
  null,
  "rejects responses above the bounded discovery limit",
);

console.log("Founder tenant discovery contracts passed.");
