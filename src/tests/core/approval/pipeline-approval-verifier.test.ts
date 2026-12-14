import {
  PersistedPipelineApprovalVerifier,
  PipelineApprovalDecisionService,
  type AuthenticatedApprovalActor,
  type PersistedPipelineApproval,
} from "../../../core/approval/pipeline-approval-verifier";
import type { PipelineApprovalVerificationContext } from "../../../core/orchestration/types";

const now = new Date("2026-11-07T12:00:00.000Z");
const context: PipelineApprovalVerificationContext = {
  requestId: "request-1",
  planId: "plan-1",
  organizationId: "org-1",
  workspaceId: "workspace-1",
  requesterUserId: "requester-1",
  authenticatedActorUserId: "founder-1",
};
const actor: AuthenticatedApprovalActor = {
  userId: "founder-1",
  organizationIds: ["org-1"],
  workspaceIds: ["workspace-1"],
};
const approval: PersistedPipelineApproval = {
  requestId: "request-1",
  planId: "plan-1",
  organizationId: "org-1",
  workspaceId: "workspace-1",
  requesterUserId: "requester-1",
  approverUserId: "founder-1",
  requiredRole: "FOUNDER",
  status: "APPROVED",
  expiresAt: "2026-11-08T12:00:00.000Z",
  decidedAt: "2026-11-07T11:00:00.000Z",
};

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

async function main(): Promise<void> {
  let stored: PersistedPipelineApproval | null = approval;
  let session: AuthenticatedApprovalActor | null = actor;
  let roleAllowed = true;
  let roleThrows = false;
  let storeThrows = false;

  const verifier = new PersistedPipelineApprovalVerifier(
    { async getAuthenticatedActor() { return session; } },
    {
      async getByRequestId(scope, requestId) {
        if (storeThrows) throw new Error("approval store unavailable");
        assert(scope.organizationId === context.organizationId, "Approval lookup lost organization scope.");
        assert(scope.workspaceId === context.workspaceId, "Approval lookup lost workspace scope.");
        assert(requestId === context.requestId, "Approval lookup used the wrong request ID.");
        return stored;
      },
      async approveIfPending(_scope, _requestId, decision) {
        if (!stored || stored.status !== "PENDING") return false;
        stored = { ...stored, status: "APPROVED", approverUserId: decision.approverUserId, decidedAt: decision.decidedAt };
        return true;
      },
    },
    {
      async hasRequiredRole() {
        if (roleThrows) throw new Error("role provider unavailable");
        return roleAllowed;
      },
    },
    () => now,
  );

  assert(await verifier.verifyPersistedApproval(context), "Valid persisted founder approval was rejected.");

  stored = { ...approval, planId: "different-plan" };
  assert(!(await verifier.verifyPersistedApproval(context)), "Mismatched plan approval was accepted.");

  stored = { ...approval, expiresAt: "2026-11-07T11:59:59.000Z" };
  assert(!(await verifier.verifyPersistedApproval(context)), "Expired approval was accepted.");

  stored = { ...approval, approverUserId: "someone-else" };
  assert(!(await verifier.verifyPersistedApproval(context)), "Approval from a different actor was accepted.");

  stored = { ...approval, decidedAt: "" };
  assert(!(await verifier.verifyPersistedApproval(context)), "Approval without a decision timestamp was accepted.");

  stored = { ...approval, decidedAt: "2026-11-07T12:00:01.000Z" };
  assert(!(await verifier.verifyPersistedApproval(context)), "Approval with a future decision timestamp was accepted.");

  stored = approval;
  roleAllowed = false;
  assert(!(await verifier.verifyPersistedApproval(context)), "Actor without required role was accepted.");

  roleAllowed = true;
  roleThrows = true;
  assert(!(await verifier.verifyPersistedApproval(context)), "Role provider failure was not rejected.");
  roleThrows = false;

  storeThrows = true;
  assert(!(await verifier.verifyPersistedApproval(context)), "Approval store failure was not rejected.");
  storeThrows = false;

  session = { ...actor, organizationIds: ["other-org"] };
  assert(!(await verifier.verifyPersistedApproval(context)), "Actor outside organization scope was accepted.");

  session = null;
  assert(!(await verifier.verifyPersistedApproval(context)), "Missing authenticated session was accepted.");

  session = { ...actor, workspaceIds: ["other-workspace"] };
  assert(!(await verifier.verifyPersistedApproval(context)), "Actor outside workspace scope was accepted.");

  session = actor;
  stored = { ...approval, status: "PENDING", approverUserId: "", decidedAt: "" };
  let forceDecisionRace = true;
  const decisions = new PipelineApprovalDecisionService(
    { async getAuthenticatedActor() { return session; } },
    {
      async getByRequestId() { return stored; },
      async approveIfPending(_scope, _requestId, decision) {
        if (forceDecisionRace || !stored || stored.status !== "PENDING") return false;
        stored = { ...stored, status: "APPROVED", approverUserId: decision.approverUserId, decidedAt: decision.decidedAt };
        return true;
      },
    },
    {
      async hasRequiredRole() {
        if (roleThrows) throw new Error("role provider unavailable");
        return roleAllowed;
      },
    },
    () => now,
  );
  const decisionCommand = {
    requestId: context.requestId,
    planId: context.planId,
    organizationId: context.organizationId,
    workspaceId: context.workspaceId,
    requesterUserId: context.requesterUserId,
  };

  assert(!(await decisions.approve(decisionCommand)), "Concurrent approval decision race was accepted.");
  forceDecisionRace = false;
  roleAllowed = false;
  assert(!(await decisions.approve(decisionCommand)), "Actor without required role could approve.");
  roleAllowed = true;
  assert(await decisions.approve(decisionCommand), "Authenticated approval decision was not persisted.");
  assert(
    stored?.status === "APPROVED" && stored.approverUserId === actor.userId,
    "Persisted approval decision lost authenticated approver identity.",
  );

  console.log("Persisted pipeline approval verifier contract: PASS");
}

main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
