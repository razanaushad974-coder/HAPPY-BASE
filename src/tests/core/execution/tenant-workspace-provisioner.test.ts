import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  NotConnectedTenantWorkspaceProvisioner,
  resolveTenantWorkspaceExecutor,
  type TenantWorkspaceProvisioner,
} from "../../../core/execution/tenant-workspace-provisioner";
import {
  WorkspaceCodeExecutor,
  type WorkspaceFileExecutor,
} from "../../../core/execution/workspace-code-executor";
import type { CanonicalTenantContext } from "../../../core/tenant/canonical-tenant-context";

function assert(condition: boolean, message: string): asserts condition {
  if (!condition) throw new Error(message);
}

const context: CanonicalTenantContext = {
  actor: { userId: "user-1", organizationIds: ["org-1"], workspaceIds: ["workspace-1"] },
  organizationId: "org-1",
  workspaceId: "workspace-1",
  organizationRole: "FOUNDER",
  workspaceRole: "OWNER",
};

async function main(): Promise<void> {
  const disconnected = await resolveTenantWorkspaceExecutor(
    context,
    new NotConnectedTenantWorkspaceProvisioner(),
  );
  assert(disconnected.status === "NOT_YET_CONNECTED", "Unconfigured workspace storage must remain disconnected.");

  let provisionCalls = 0;
  let mismatchReleaseCalls = 0;
  const invalidContext = await resolveTenantWorkspaceExecutor(
    { ...context, workspaceId: " " },
    {
      async provision() {
        provisionCalls += 1;
        return { status: "NOT_YET_CONNECTED", reason: "unexpected" };
      },
      async release() {},
    },
  );
  assert(invalidContext.status === "NOT_YET_CONNECTED", "Incomplete tenant context must not provision a workspace.");
  assert(provisionCalls === 0, "Provisioner was called before canonical tenant context validation.");

  const actorScopeMismatch = await resolveTenantWorkspaceExecutor(
    {
      ...context,
      actor: { ...context.actor, workspaceIds: ["workspace-other"] },
    },
    {
      async provision() {
        provisionCalls += 1;
        return { status: "NOT_YET_CONNECTED", reason: "unexpected" };
      },
      async release() {},
    },
  );
  assert(actorScopeMismatch.status === "NOT_YET_CONNECTED", "Actor membership arrays must match the canonical workspace.");
  assert(provisionCalls === 0, "Provisioner was called with an actor whose workspace membership did not match.");

  const actorOrganizationMismatch = await resolveTenantWorkspaceExecutor(
    {
      ...context,
      actor: { ...context.actor, organizationIds: ["org-other"] },
    },
    {
      async provision() {
        provisionCalls += 1;
        return { status: "NOT_YET_CONNECTED", reason: "unexpected" };
      },
      async release() {},
    },
  );
  assert(actorOrganizationMismatch.status === "NOT_YET_CONNECTED", "Actor membership arrays must match the canonical organization.");
  assert(provisionCalls === 0, "Provisioner was called with an actor whose organization membership did not match.");

  let failedReleaseCalls = 0;
  const unavailableAfterAllocation = await resolveTenantWorkspaceExecutor(context, {
    async provision() { return { status: "NOT_YET_CONNECTED", reason: "mount unavailable" }; },
    async release() { failedReleaseCalls += 1; },
  });
  assert(unavailableAfterAllocation.status === "NOT_YET_CONNECTED", "A provider without an executor must remain disconnected.");
  assert(failedReleaseCalls === 1, "A partial temporary lease must be released when provisioning returns NOT_YET_CONNECTED.");

  const throwingProvider = await resolveTenantWorkspaceExecutor(context, {
    async provision() { throw new Error("mount failed after allocation"); },
    async release() { failedReleaseCalls += 1; },
  });
  assert(throwingProvider.status === "NOT_YET_CONNECTED", "A throwing provider must fail closed.");
  assert(String(failedReleaseCalls) === "2", "A possibly partial temporary lease must be released when provisioning throws.");

  const root = mkdtempSync(join(tmpdir(), "happy-tenant-workspace-"));
  try {
    const executor = new WorkspaceCodeExecutor(root);
    const crossTenant: TenantWorkspaceProvisioner = {
      async provision() {
        return {
          status: "PROVISIONED",
          binding: { userId: "user-2", organizationId: "org-1", workspaceId: "workspace-1" },
          executor,
          storage: "ISOLATED_PERSISTENT_VOLUME",
        };
      },
      async release() { mismatchReleaseCalls += 1; },
    };
    const mismatch = await resolveTenantWorkspaceExecutor(context, crossTenant);
    assert(mismatch.status === "NOT_YET_CONNECTED", "A provider binding for another user must be rejected.");
    assert(mismatchReleaseCalls === 1, "A provisioned cross-tenant resource lease must be released.");

    const valid: TenantWorkspaceProvisioner = {
      async provision(received) {
        assert(received === context, "Provisioner must receive the verified canonical context.");
        return {
          status: "PROVISIONED",
          binding: { userId: "user-1", organizationId: "org-1", workspaceId: "workspace-1" },
          executor,
          storage: "ISOLATED_PERSISTENT_VOLUME",
        };
      },
      async release() {},
    };
    const available = await resolveTenantWorkspaceExecutor(context, valid);
    assert(available.status === "AVAILABLE", "An exact tenant-bound provisioned executor was rejected.");
    if (available.status === "AVAILABLE") {
      assert(available.executor === executor, "Resolved executor differs from the provider's tenant-bound executor.");
    }

    const remoteExecutor: WorkspaceFileExecutor = {
      async executeOperation(operation) {
        return {
          action: operation.action,
          status: "COMPLETED",
          path: operation.path,
          content: "remote-worker-result",
          changedFiles: [],
          errors: [],
        };
      },
    };
    const remoteProvider: TenantWorkspaceProvisioner = {
      async provision() {
        return {
          status: "PROVISIONED",
          binding: { userId: "user-1", organizationId: "org-1", workspaceId: "workspace-1" },
          executor: remoteExecutor,
          storage: "ISOLATED_PERSISTENT_VOLUME",
        };
      },
      async release() {},
    };
    const remoteAvailable = await resolveTenantWorkspaceExecutor(context, remoteProvider);
    assert(remoteAvailable.status === "AVAILABLE" && remoteAvailable.executor === remoteExecutor,
      "A trusted remote persistent-worker executor implementing the operation contract must be accepted.");

    const failed = await resolveTenantWorkspaceExecutor(context, {
      async provision() { throw new Error("storage unavailable"); },
      async release() {},
    });
    assert(failed.status === "NOT_YET_CONNECTED", "Provider errors must fail closed.");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  console.log("Tenant workspace provisioner contract: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
