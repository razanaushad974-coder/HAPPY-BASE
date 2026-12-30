"use client";

import Link from "next/link";
import { useCallback, useEffect, useRef, useState, type FormEvent } from "react";

type FounderTenantOption = { organizationId: string; workspaceId: string; organizationRole: string; workspaceRole: string; organizationName?: string; workspaceName?: string };

type FounderSnapshot = {
  status?: string;
  identity?: {
    organizationId: string;
    workspaceId: string;
    organizationRole: string;
    workspaceRole: string;
  };
  runtime?: Record<string, string>;
  metricsStatus?: string;
  metrics?: {
    missionCount: number;
    missionsByStatus: Record<string, number>;
    taskCount: number;
    tasksByStatus: Record<string, number>;
    executionCount: number;
    verificationCount: number;
    evidenceCount: number;
    approvalRecordCount: number;
    recentMissions: Array<{ id: string; goal: string; status: string; progressPercent: number; updatedAt: string }>;
    source: string;
  };
};

type MissionApprovalTask = { id: string; title: string; action: string; status: string };
type MissionApprovalItem = {
  mission: { id: string; goal: string; status: string };
  missionId: string;
  requesterUserId: string;
  version: number;
  updatedAt: string;
  tasks: MissionApprovalTask[];
};
type MissionApprovalInbox = {
  missions: MissionApprovalItem[];
  count: number;
  limit: number;
  hasMore: boolean;
};

type PendingExecutionRequest = {
  requestId: string; taskId: string; missionId: string; requesterUserId: string;
  capability: string; action: string; risk: string;
  targetReference: Record<string, unknown> | null; createdAt: string;
};

type PendingFileGrant = {
  grantId: string;
  requestId: string;
  taskId: string;
  missionId: string;
  requesterUserId: string;
  executorUserId: string;
  targetEntityId: string;
  operation: "CREATE" | "MODIFY" | "COPY" | "MOVE" | "RENAME" | "DELETE";
  sourcePath: string;
  destinationPath: string | null;
  operationDigest: string;
  expiresAt: string;
  createdAt: string;
};

type MissionRecoverySnapshot = {
  missionId: string;
  assessments: Array<{
    missionId: string;
    taskId: string;
    disposition: string;
    reason: string;
    executionId?: string;
  }>;
  evidenceByTask: Record<string, Array<{
    evidenceId: string;
    observationStatus: string;
    observedAt: string;
    providerId: string;
  }>>;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function FounderDashboardClient({ userId }: { userId: string }) {
  const [organizationId, setOrganizationId] = useState("");
  const [tenantOptions, setTenantOptions] = useState<FounderTenantOption[]>([]);
  const [tenantDiscovery, setTenantDiscovery] = useState("Checking your active founder workspaces…");
  const [selectedTenant, setSelectedTenant] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [snapshot, setSnapshot] = useState<FounderSnapshot | null>(null);
  const [message, setMessage] = useState("Founder membership has not been verified for a workspace.");
  const [error, setError] = useState(false);
  const [loading, setLoading] = useState(false);
  const [bootstrapLoading, setBootstrapLoading] = useState(false);
  const [organizationName, setOrganizationName] = useState("HAPPY PERSON PRIVATE LIMITED");
  const [workspaceName, setWorkspaceName] = useState("Founder Workspace");
  const [approvalInbox, setApprovalInbox] = useState<MissionApprovalInbox | null>(null);
  const [approvalInboxMessage, setApprovalInboxMessage] = useState("Verify founder access to load pending mission approvals.");
  const [fileGrantInbox, setFileGrantInbox] = useState<PendingFileGrant[] | null>(null);
  const [executionRequestInbox, setExecutionRequestInbox] = useState<PendingExecutionRequest[] | null>(null);
  const [executionRequestInboxMessage, setExecutionRequestInboxMessage] = useState("Verify founder access to load pending execution requests.");
  const [executionRequestReasons, setExecutionRequestReasons] = useState<Record<string, string>>({});
  const [executionRequestBusyId, setExecutionRequestBusyId] = useState("");
  const executionRequestInboxRequestRef = useRef(0);
  const [fileGrantInboxMessage, setFileGrantInboxMessage] = useState("Verify founder access to load pending FILE grants.");
  const [fileGrantReasons, setFileGrantReasons] = useState<Record<string, string>>({});
  const [fileGrantBusyId, setFileGrantBusyId] = useState("");
  const fileGrantInboxRequestRef = useRef(0);
  const invalidateFileGrantInbox = useCallback(() => {
    fileGrantInboxRequestRef.current += 1;
    setFileGrantInbox(null);
    setFileGrantReasons({});
    setFileGrantBusyId("");
  }, []);
  const [approvalReasons, setApprovalReasons] = useState<Record<string, string>>({});
  const [approvalBusyId, setApprovalBusyId] = useState("");
  const approvalInboxRequestRef = useRef(0);
  const invalidateApprovalInbox = useCallback(() => {
    approvalInboxRequestRef.current += 1;
    setApprovalInbox(null);
    setApprovalReasons({});
    setApprovalBusyId("");
  }, []);
  const [approvalError, setApprovalError] = useState(false);
  const [recoveryByMission, setRecoveryByMission] = useState<Record<string, MissionRecoverySnapshot>>({});
  const [recoveryLoadingId, setRecoveryLoadingId] = useState("");
  const [recoveryMessage, setRecoveryMessage] = useState("Recovery status is read-only and is assessed only when requested.");

  async function bootstrapTenant(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBootstrapLoading(true);
    setError(false);
    setMessage("Creating or verifying your first organization and workspace using your signed-in founder session…");
    try {
      const response = await fetch("/api/workspace/tenant-bootstrap", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationName, workspaceName }),
      });
      const payload = await response.json() as {
        status?: string;
        tenant?: { organizationId?: string; workspaceId?: string };
      };
      if (!response.ok || !payload.tenant?.organizationId || !payload.tenant.workspaceId) {
        const messages: Record<string, string> = {
          UNAUTHENTICATED: "Your founder session is not active. Sign in again and retry.",
          TENANT_BOOTSTRAP_NOT_ALLOWED: "This account already has an incomplete or restricted tenant state. No new tenant was created; contact the project owner for review.",
          TENANT_BOOTSTRAP_NAME_INVALID: "Enter valid organization and workspace names (2–120 characters).",
          TENANT_BOOTSTRAP_NOT_YET_CONNECTED: "The authenticated tenant bootstrap service is not available yet.",
        };
        setError(true);
        setMessage(messages[payload.status ?? ""] ?? "First-workspace setup could not be verified. No dashboard access was granted.");
        return;
      }
      setOrganizationId(payload.tenant.organizationId);
      setWorkspaceId(payload.tenant.workspaceId);
      setMessage(payload.status === "TENANT_BOOTSTRAPPED" ? "Founder organization and workspace created securely. Refreshing access discovery…" : "Existing founder workspace verified. Refreshing access discovery…");
      window.location.reload();
    } catch {
      setError(true);
      setMessage("Could not reach the authenticated tenant setup service. No dashboard access was granted.");
    } finally {
      setBootstrapLoading(false);
    }
  }

  useEffect(() => {
    let active = true;
    void fetch("/api/founder/tenants", { credentials: "same-origin", cache: "no-store" })
      .then(async (response) => ({ ok: response.ok, payload: await response.json() as { status?: string; tenants?: FounderTenantOption[] } }))
      .then(({ ok, payload }) => {
        if (!active) return;
        if (!ok || payload.status !== "FOUNDER_TENANTS_DISCOVERED" || !Array.isArray(payload.tenants)) {
          setTenantDiscovery("Automatic tenant discovery is not connected yet. Enter your verified IDs below.");
          return;
        }
        setTenantOptions(payload.tenants);
        setTenantDiscovery(payload.tenants.length ? "Active founder workspaces discovered from your signed-in account." : "No active FOUNDER workspace membership was returned.");
        if (payload.tenants.length === 1) {
          const option = payload.tenants[0];
          setSelectedTenant("0");
          setOrganizationId(option.organizationId);
          setWorkspaceId(option.workspaceId);
        }
      })
      .catch(() => { if (active) setTenantDiscovery("Automatic tenant discovery is unavailable. Enter your verified IDs below."); });
    return () => { active = false; };
  }, []);

  const refreshExecutionRequestInbox = useCallback(async (organization: string, workspace: string) => {
    const requestVersion = ++executionRequestInboxRequestRef.current;
    try {
      const query = new URLSearchParams({ organizationId: organization, workspaceId: workspace });
      const response = await fetch(`/api/execution/requests/pending?${query.toString()}`, { credentials: "same-origin", cache: "no-store" });
      const payload = await response.json() as { status?: string; requests?: PendingExecutionRequest[] };
      if (requestVersion !== executionRequestInboxRequestRef.current) return;
      if (!response.ok || payload.status !== "READY" || !Array.isArray(payload.requests)) {
        setExecutionRequestInbox(null);
        setExecutionRequestInboxMessage(payload.status === "EXECUTION_REQUEST_INBOX_NOT_DEPLOYED"
          ? "Founder execution-request inbox migration is not deployed. Approval remains fail-closed."
          : "Pending execution requests could not be loaded from the authenticated database inbox.");
        return;
      }
      setExecutionRequestInbox(payload.requests);
      setExecutionRequestInboxMessage(`${payload.requests.length} pending execution request(s) in this founder workspace.`);
    } catch {
      if (requestVersion !== executionRequestInboxRequestRef.current) return;
      setExecutionRequestInbox(null);
      setExecutionRequestInboxMessage("Could not reach the authenticated execution-request inbox.");
    }
  }, []);

  // Keep the founder's pending execution-request inbox current using read-only polling.
  // The verified tenant identity is the only polling scope; no approval is issued here.
  useEffect(() => {
    const identity = snapshot?.identity;
    if (!identity || !executionRequestInbox || executionRequestInbox.length === 0) return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        await refreshExecutionRequestInbox(identity.organizationId, identity.workspaceId);
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [snapshot?.identity?.organizationId, snapshot?.identity?.workspaceId, executionRequestInbox?.length, refreshExecutionRequestInbox]);

  async function decideExecutionRequest(item: PendingExecutionRequest, decision: "APPROVED" | "REJECTED") {
    const reason = (executionRequestReasons[item.requestId] ?? "").trim();
    if (!reason || reason.length > 1000) {
      setExecutionRequestInboxMessage("Enter a decision reason between 1 and 1000 characters.");
      return;
    }
    setExecutionRequestBusyId(item.requestId);
    setExecutionRequestInboxMessage(`${decision === "APPROVED" ? "Approving" : "Rejecting"} execution request through the authenticated database workflow…`);
    try {
      const response = await fetch(`/api/execution/requests/${encodeURIComponent(item.requestId)}`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision, reason }),
      });
      const payload = await response.json() as { status?: string; dispatch?: string };
      if (!response.ok || payload.status !== decision || payload.dispatch !== "NOT_DISPATCHED") {
        setExecutionRequestInboxMessage(payload.status === "APPROVAL_DENIED_OR_REQUEST_NOT_PENDING"
          ? "The database denied this decision. Confirm founder membership and request state."
          : "Execution-request decision could not be verified. No task was dispatched.");
        return;
      }
      setExecutionRequestReasons((current) => ({ ...current, [item.requestId]: "" }));
      setExecutionRequestInboxMessage(decision === "APPROVED"
        ? "Execution request approved and moved to READY. Dispatch was not performed."
        : "Execution request rejected. No task was dispatched.");
      await refreshExecutionRequestInbox(snapshot?.identity?.organizationId ?? "", snapshot?.identity?.workspaceId ?? "");
    } catch {
      setExecutionRequestInboxMessage("Decision service could not be reached. Refresh the inbox before retrying.");
    } finally {
      setExecutionRequestBusyId("");
    }
  }

  const refreshFileGrantInbox = useCallback(async (organization: string, workspace: string) => {
    const requestVersion = ++fileGrantInboxRequestRef.current;
    try {
      const query = new URLSearchParams({ organizationId: organization, workspaceId: workspace });
      const response = await fetch(`/api/execution/file-grants?${query.toString()}`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json() as { status?: string; grants?: PendingFileGrant[] };
      if (requestVersion !== fileGrantInboxRequestRef.current) return;
      if (!response.ok || payload.status !== "READY" || !Array.isArray(payload.grants)) {
        setFileGrantInbox(null);
        setFileGrantInboxMessage(
          payload.status === "INVALID_TENANT_SCOPE_OR_LIMIT"
            ? "The selected tenant scope is invalid."
            : "Pending FILE grants could not be loaded from the authenticated founder inbox.",
        );
        return;
      }
      setFileGrantInbox(payload.grants);
      setFileGrantInboxMessage(`${payload.grants.length} pending FILE grant(s) in this founder workspace.`);
    } catch {
      if (requestVersion !== fileGrantInboxRequestRef.current) return;
      setFileGrantInbox(null);
      setFileGrantInboxMessage("Could not reach the authenticated FILE grant inbox.");
    }
  }, []);

  const refreshApprovalInbox = useCallback(async (organization: string, workspace: string) => {
    const requestVersion = ++approvalInboxRequestRef.current;
    setApprovalError(false);
    try {
      const query = new URLSearchParams({
        organizationId: organization,
        workspaceId: workspace,
        view: "approvals",
      });
      const response = await fetch(`/api/workspace/missions?${query.toString()}`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json() as {
        status?: string;
        inbox?: MissionApprovalInbox;
      };
      if (requestVersion !== approvalInboxRequestRef.current) return;
      if (!response.ok || payload.status !== "MISSION_APPROVAL_INBOX_READ" ||
          !payload.inbox || !Array.isArray(payload.inbox.missions)) {
        setApprovalInbox(null);
        setApprovalError(true);
        setApprovalInboxMessage(
          payload.status === "MISSION_APPROVAL_NOT_AUTHORIZED"
            ? "This workspace does not grant founder approval access."
            : payload.status === "MISSION_APPROVAL_INBOX_NOT_DEPLOYED"
              ? "Founder approval inbox SQL is not deployed yet. The approval action remains fail-closed."
              : "Pending mission approvals could not be loaded from the authoritative database.",
        );
        return;
      }
      setApprovalInbox(payload.inbox);
      setApprovalInboxMessage(
        payload.inbox.hasMore
          ? `Showing ${payload.inbox.count} pending missions. The inbox reached its safe read limit.`
          : `${payload.inbox.count} pending mission approval(s) in this founder workspace.`,
      );
    } catch {
      if (requestVersion !== approvalInboxRequestRef.current) return;
      setApprovalInbox(null);
      setApprovalError(true);
      setApprovalInboxMessage("Could not reach the founder approval inbox service.");
    }
  }, []);

  async function decideMission(
    item: MissionApprovalItem,
    decision: "APPROVED" | "REJECTED",
  ) {
    const tenantRequestVersion = approvalInboxRequestRef.current;
    const reason = (approvalReasons[item.missionId] ?? "").trim();
    if (!reason || reason.length > 1000) {
      setApprovalError(true);
      setApprovalInboxMessage("Enter a decision reason between 1 and 1000 characters.");
      return;
    }
    setApprovalBusyId(item.missionId);
    setApprovalError(false);
    setApprovalInboxMessage(`${decision === "APPROVED" ? "Approving" : "Rejecting"} mission through the authenticated database approval workflow…`);
    try {
      const response = await fetch("/api/workspace/missions", {
        method: "PATCH",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: snapshot?.identity?.organizationId,
          workspaceId: snapshot?.identity?.workspaceId,
          missionId: item.missionId,
          expectedMissionVersion: item.version,
          decision,
          reason,
        }),
      });
      const payload = await response.json() as { status?: string };
      if (tenantRequestVersion !== approvalInboxRequestRef.current) return;
      if (!response.ok || payload.status !== "MISSION_APPROVAL_RECORDED") {
        setApprovalError(true);
        setApprovalInboxMessage(
          payload.status === "MISSION_APPROVAL_VERSION_CONFLICT"
            ? "This mission changed after the inbox loaded. Refresh the inbox before deciding."
            : payload.status === "MISSION_APPROVAL_NOT_AUTHORIZED"
              ? "The database denied this decision. Your founder approval membership may have changed."
              : payload.status === "MISSION_APPROVAL_NOT_DEPLOYED"
                ? "The mission approval RPC is not deployed. No approval was recorded."
                : "Mission approval could not be recorded. No client-side status change was made.",
        );
        return;
      }
      setApprovalReasons((current) => ({ ...current, [item.missionId]: "" }));
      setApprovalInboxMessage(decision === "APPROVED" ? "Mission approved and moved to READY." : "Mission rejected and pending tasks cancelled.");
      await refreshApprovalInbox(
        snapshot?.identity?.organizationId ?? "",
        snapshot?.identity?.workspaceId ?? "",
      );
    } catch {
      if (tenantRequestVersion !== approvalInboxRequestRef.current) return;
      setApprovalError(true);
      setApprovalInboxMessage("Approval service could not be reached. Verify the inbox before retrying.");
    } finally {
      if (tenantRequestVersion === approvalInboxRequestRef.current) {
        setApprovalBusyId("");
      }
    }
  }

  async function decideFileGrant(grant: PendingFileGrant, decision: "APPROVED" | "REJECTED") {
    const tenantRequestVersion = fileGrantInboxRequestRef.current;
    const reason = (fileGrantReasons[grant.grantId] ?? "").trim();
    if (!reason || reason.length > 1000) {
      setFileGrantInboxMessage("Enter a FILE grant decision reason between 1 and 1000 characters.");
      return;
    }
    setFileGrantBusyId(grant.grantId);
    setFileGrantInboxMessage(`${decision === "APPROVED" ? "Approving" : "Rejecting"} FILE grant through the authenticated database workflow…`);
    try {
      const response = await fetch(`/api/execution/file-grants/${encodeURIComponent(grant.grantId)}/decision`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ decision, reason }),
      });
      const payload = await response.json() as { status?: string };
      if (tenantRequestVersion !== fileGrantInboxRequestRef.current) return;
      if (!response.ok || payload.status !== decision) {
        setFileGrantInboxMessage(
          payload.status === "FILE_GRANT_DECISION_DENIED_OR_NOT_PENDING"
            ? "The database denied this decision. Confirm the grant is pending and your FOUNDER membership is active."
            : "FILE grant decision could not be recorded. No client-side state was changed.",
        );
        return;
      }
      setFileGrantReasons((current) => ({ ...current, [grant.grantId]: "" }));
      setFileGrantInboxMessage(decision === "APPROVED" ? "FILE mutation grant approved. No file operation was dispatched." : "FILE mutation grant rejected. No file operation was dispatched.");
      await refreshFileGrantInbox(
        snapshot?.identity?.organizationId ?? "",
        snapshot?.identity?.workspaceId ?? "",
      );
    } catch {
      if (tenantRequestVersion !== fileGrantInboxRequestRef.current) return;
      setFileGrantInboxMessage("FILE grant decision service could not be reached. Refresh the inbox before retrying.");
    } finally {
      if (tenantRequestVersion === fileGrantInboxRequestRef.current) {
        setFileGrantBusyId("");
      }
    }
  }

  async function revokeFileGrant(grant: PendingFileGrant) {
    const tenantRequestVersion = fileGrantInboxRequestRef.current;
    const reason = (fileGrantReasons[grant.grantId] ?? "").trim();
    if (!reason || reason.length > 1000) {
      setFileGrantInboxMessage("Enter a FILE grant revocation reason between 1 and 1000 characters.");
      return;
    }
    setFileGrantBusyId(grant.grantId);
    setFileGrantInboxMessage("Revoking FILE grant through the authenticated database workflow…");
    try {
      const response = await fetch(`/api/execution/file-grants/${encodeURIComponent(grant.grantId)}/revoke`, {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ reason }),
      });
      const payload = await response.json() as { status?: string };
      if (tenantRequestVersion !== fileGrantInboxRequestRef.current) return;
      if (!response.ok || payload.status !== "REVOKED") {
        setFileGrantInboxMessage(
          payload.status === "FILE_GRANT_REVOCATION_DENIED_OR_NOT_ACTIVE"
            ? "The database denied revocation. Only an authorized executor or persisted approver can revoke an active grant."
            : "FILE grant revocation could not be recorded. No client-side state was changed.",
        );
        return;
      }
      setFileGrantReasons((current) => ({ ...current, [grant.grantId]: "" }));
      setFileGrantInboxMessage("FILE mutation grant revoked. No file operation was dispatched.");
      await refreshFileGrantInbox(
        snapshot?.identity?.organizationId ?? "",
        snapshot?.identity?.workspaceId ?? "",
      );
    } catch {
      if (tenantRequestVersion !== fileGrantInboxRequestRef.current) return;
      setFileGrantInboxMessage("FILE grant revocation service could not be reached. Refresh the inbox before retrying.");
    } finally {
      if (tenantRequestVersion === fileGrantInboxRequestRef.current) {
        setFileGrantBusyId("");
      }
    }
  }

  async function loadMissionRecovery(missionId: string) {
    const identity = snapshot?.identity;
    if (!identity) return;
    setRecoveryLoadingId(missionId);
    setRecoveryMessage("Reading persisted mission/task/execution state under your verified tenant scope…");
    try {
      const query = new URLSearchParams({
        organizationId: identity.organizationId,
        workspaceId: identity.workspaceId,
        view: "recovery",
        missionId,
      });
      const response = await fetch(`/api/workspace/missions?${query.toString()}`, {
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json() as { status?: string; recovery?: MissionRecoverySnapshot };
      if (!response.ok || payload.status !== "MISSION_RECOVERY_ASSESSED" ||
          !payload.recovery || payload.recovery.missionId !== missionId ||
          !Array.isArray(payload.recovery.assessments)) {
        setRecoveryMessage(
          payload.status === "DURABLE_MISSION_GRAPH_INCONSISTENT"
            ? "Persisted mission/task graph is inconsistent. Recovery is blocked pending review."
            : "Recovery assessment could not be verified. No task was retried or changed.",
        );
        return;
      }
      setRecoveryByMission((current) => ({ ...current, [missionId]: payload.recovery! }));
      const needsAttention = payload.recovery.assessments.filter((item) =>
        item.disposition !== "NO_RECOVERY_REQUIRED"
      ).length;
      setRecoveryMessage(needsAttention
        ? `${needsAttention} task(s) require recovery, reconciliation, verification, or founder review. No automatic retry was performed.`
        : "No active task recovery is currently required. Assessment is read-only.");
    } catch {
      setRecoveryMessage("Recovery assessment service could not be reached. No task was retried or changed.");
    } finally {
      setRecoveryLoadingId("");
    }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSnapshot(null);
    executionRequestInboxRequestRef.current += 1;
    setExecutionRequestInbox(null);
    setExecutionRequestReasons({});
    setExecutionRequestBusyId("");
    invalidateApprovalInbox();
    invalidateFileGrantInbox();
    setRecoveryByMission({});
    setRecoveryMessage("Recovery status is read-only and is assessed only when requested.");
    setError(false);
    if (!UUID_PATTERN.test(organizationId.trim()) || !UUID_PATTERN.test(workspaceId.trim())) {
      setError(true);
      setMessage("Enter valid organization and workspace UUIDs.");
      return;
    }

    setLoading(true);
    setMessage("Verifying your signed-in identity, active membership and founder role…");
    try {
      const response = await fetch("/api/founder/dashboard", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: organizationId.trim(),
          workspaceId: workspaceId.trim(),
        }),
      });
      const payload = await response.json() as FounderSnapshot & { status?: string };
      if (!response.ok || payload.status !== "FOUNDER_SCOPE_VERIFIED") {
        setError(true);
        const messages: Record<string, string> = {
          FOUNDER_ACCESS_REQUIRED: "Access denied. This organization membership is not assigned the FOUNDER role.",
          TENANT_ACCESS_DENIED: "Access denied. Active organization and workspace membership could not be verified.",
          TENANT_CONTEXT_NOT_YET_CONNECTED: "Founder access verification is unavailable until the authenticated membership RPC is deployed.",
          FOUNDER_READ_MODEL_NOT_YET_CONNECTED: "Founder role is valid, but the tenant read-model table or its RLS policy is not connected.",
          FOUNDER_READ_MODEL_LIMIT_EXCEEDED: "This workspace has more records than the safe dashboard read limit. No partial metrics were displayed.",
          UNAUTHENTICATED: "Your session is no longer valid. Sign in again.",
        };
        setMessage(messages[payload.status ?? ""] ?? "Founder dashboard access could not be verified.");
        return;
      }
      setSnapshot(payload);
      if (payload.identity) {
        void refreshExecutionRequestInbox(payload.identity.organizationId, payload.identity.workspaceId);
        void refreshApprovalInbox(payload.identity.organizationId, payload.identity.workspaceId);
        void refreshFileGrantInbox(payload.identity.organizationId, payload.identity.workspaceId);
      }
      setMessage(payload.metricsStatus === "AUTHORITATIVE_TENANT_READ_MODEL_VERIFIED" ? "Founder role and tenant-scoped persisted read model verified." : "Founder role verified; persisted operational read model is not connected.");
    } catch {
      setError(true);
      setMessage("Could not reach the founder access service. No dashboard access was granted.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <main className="min-h-screen bg-[#080b12] text-white">
      <header className="border-b border-white/[0.08] bg-[#080b12]/90">
        <div className="mx-auto flex max-w-6xl items-center justify-between px-5 py-4 sm:px-8">
          <Link href="/founder" className="flex items-center gap-3">
            <span className="grid size-10 place-items-center rounded-xl border border-cyan-300/30 bg-cyan-300/10 font-black text-cyan-200">H</span>
            <span><span className="block text-sm font-bold tracking-[0.2em]">HAPPY</span><span className="block text-[10px] tracking-[0.18em] text-slate-500">FOUNDER CONTROL</span></span>
          </Link>
          <Link href="/workspace" className="text-xs text-cyan-200 hover:text-white">Workspace OS →</Link>
        </div>
      </header>
      <div className="mx-auto max-w-6xl px-5 py-10 sm:px-8">
        <p className="text-[10px] font-bold tracking-[0.24em] text-cyan-200">FOUNDER DASHBOARD</p>
        <h1 className="mt-3 text-3xl font-semibold tracking-tight sm:text-4xl">Aapka HAPPY control center, boss.</h1>
        <p className="mt-3 max-w-3xl text-sm leading-7 text-slate-400">Founder-only access is checked server-side against your verified Supabase identity and active organization/workspace membership. This screen does not fabricate mission counts, provider health or execution status.</p>

        {!tenantOptions.length ? (
          <section className="mt-8 rounded-2xl border border-cyan-300/20 bg-cyan-300/[0.035] p-5 sm:p-7">
            <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">FIRST-TIME SETUP</p>
            <h2 className="mt-2 text-lg font-semibold">Create your founder workspace</h2>
            <p className="mt-2 max-w-3xl text-xs leading-6 text-slate-400">This uses your active Supabase sign-in session. HAPPY derives your user identity server-side, creates only your first canonical organization/workspace, and verifies membership before showing founder data. It does not accept user or tenant IDs from the browser.</p>
            <form onSubmit={bootstrapTenant} className="mt-4 grid gap-3 md:grid-cols-2">
              <label className="text-xs font-medium text-slate-300">Organization name
                <input required minLength={2} maxLength={120} value={organizationName} onChange={(event) => setOrganizationName(event.target.value)} className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 text-sm text-white outline-none focus:border-cyan-300/50" />
              </label>
              <label className="text-xs font-medium text-slate-300">Workspace name
                <input required minLength={2} maxLength={120} value={workspaceName} onChange={(event) => setWorkspaceName(event.target.value)} className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 text-sm text-white outline-none focus:border-cyan-300/50" />
              </label>
              <div className="md:col-span-2 flex flex-wrap items-center gap-3">
                <button disabled={bootstrapLoading} className="h-11 rounded-xl border border-cyan-300/30 bg-cyan-300/10 px-5 text-sm font-semibold text-cyan-100 disabled:opacity-50">{bootstrapLoading ? "Setting up…" : "Set up my founder workspace"}</button>
                <p role="status" aria-live="polite" className={`text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>
              </div>
            </form>
          </section>
        ) : null}

        <section className="mt-8 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5 sm:p-7">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div><p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">ACCESS CONTROL</p><h2 className="mt-2 text-lg font-semibold">Verify founder workspace</h2></div>
            <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.08] px-3 py-1 text-[10px] font-semibold tracking-[0.12em] text-amber-200">ROLE CHECK REQUIRED</span>
          </div>
          <p className="mt-3 text-xs text-slate-500">Signed-in user: <span className="font-mono">{userId}</span></p>
          <p className="mt-2 text-xs text-slate-400" role="status">{tenantDiscovery}</p>
          {tenantOptions.length ? (
            <label className="mt-4 block text-xs font-medium text-slate-300">Your active founder workspace
              <select value={selectedTenant} onChange={(event) => {
                const option = tenantOptions[Number(event.target.value)];
                setSelectedTenant(event.target.value);
                setOrganizationId(option?.organizationId ?? "");
                setWorkspaceId(option?.workspaceId ?? "");
                setSnapshot(null);
                invalidateApprovalInbox();
                invalidateFileGrantInbox();
              }} className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50">
                {tenantOptions.map((option, index) => <option key={`${option.organizationId}:${option.workspaceId}`} value={String(index)} className="bg-slate-900">{option.organizationName ?? option.organizationId} / {option.workspaceName ?? option.workspaceId}</option>)}
              </select>
            </label>
          ) : null}
          <form onSubmit={verify} className="mt-5 grid gap-3 md:grid-cols-2">
            {!tenantOptions.length ? <>
              <label className="text-xs font-medium text-slate-300">Organization ID
                <input required value={organizationId} onChange={(event) => { setOrganizationId(event.target.value); setSnapshot(null); invalidateApprovalInbox(); invalidateFileGrantInbox(); setRecoveryByMission({}); }} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50" />
              </label>
              <label className="text-xs font-medium text-slate-300">Workspace ID
                <input required value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setSnapshot(null); invalidateApprovalInbox(); invalidateFileGrantInbox(); setRecoveryByMission({}); }} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50" />
              </label>
            </> : null}
            <div className="md:col-span-2 flex flex-wrap items-center gap-3">
              <button disabled={loading} className="h-11 rounded-xl bg-cyan-300 px-5 text-sm font-semibold text-slate-950 disabled:opacity-50">{loading ? "Verifying…" : "Verify founder access"}</button>
              <p role="status" aria-live="polite" className={`text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>
            </div>
          </form>
        </section>

        {snapshot?.identity && snapshot.runtime ? (
          <section className="mt-6 grid gap-4 lg:grid-cols-[1fr_1.3fr]">
            <article className="rounded-2xl border border-emerald-300/20 bg-emerald-300/[0.05] p-5">
              <p className="text-[10px] font-bold tracking-[0.18em] text-emerald-200">FOUNDER IDENTITY VERIFIED</p>
              <p className="mt-3 text-lg font-semibold">{snapshot.identity.organizationRole}</p>
              <p className="mt-1 text-xs text-slate-400">Workspace role: {snapshot.identity.workspaceRole}</p>
              <p className="mt-4 break-all font-mono text-[10px] leading-5 text-slate-500">Organization: {snapshot.identity.organizationId}<br />Workspace: {snapshot.identity.workspaceId}</p>
            </article>
            <article className="rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5">
              <p className="text-[10px] font-bold tracking-[0.18em] text-cyan-200">RUNTIME & PROVIDER CONFIGURATION</p>
              <div className="mt-4 space-y-3">
                {Object.entries(snapshot.runtime).map(([name, value]) => (
                  <div key={name} className="flex flex-wrap items-center justify-between gap-2 border-b border-white/[0.06] pb-2">
                    <span className="text-xs text-slate-300">{name.replace(/[A-Z]/g, (letter) => ` ${letter}`)}</span>
                    <span className={`text-[10px] font-semibold tracking-wide ${value === "CONNECTED" || value === "TENANT_MEMBERSHIP_RPC_VERIFIED" || value === "CONFIGURED" ? "text-emerald-200" : "text-amber-200"}`}>{value.replaceAll("_", " ")}</span>
                  </div>
                ))}
              </div>
              <p className="mt-4 text-xs leading-5 text-slate-500">AI provider status reflects server-side credential configuration only, not a live API health check. Metrics: {snapshot.metricsStatus?.replaceAll("_", " ") ?? "NOT AVAILABLE"}. No estimated or placeholder counts are presented as live data.</p>
            </article>
          </section>
        ) : null}

        {snapshot?.identity ? (
          <section className="mt-6 rounded-2xl border border-violet-300/20 bg-violet-300/[0.025] p-5 sm:p-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold tracking-[0.2em] text-violet-200">EXECUTION REQUEST APPROVALS</p>
                <h2 className="mt-2 text-lg font-semibold">Pending execution requests</h2>
              </div>
              <button type="button" onClick={() => void refreshExecutionRequestInbox(snapshot.identity!.organizationId, snapshot.identity!.workspaceId)}
                className="h-9 rounded-lg border border-white/10 px-3 text-xs text-slate-200 hover:border-violet-300/40">Refresh execution inbox</button>
            </div>
            <p role="status" aria-live="polite" className="mt-3 text-xs text-slate-400">{executionRequestInboxMessage}</p>
            {executionRequestInbox?.length ? (
              <div className="mt-4 space-y-3">
                {executionRequestInbox.map((item) => (
                  <article key={item.requestId} className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-white">{item.capability} · {item.action}</p>
                        <p className="mt-1 text-[10px] text-slate-500">Mission {item.missionId} · Task {item.taskId}</p>
                        <p className="mt-1 text-[10px] text-slate-500">Requested {new Date(item.createdAt).toLocaleString()} · Requester {item.requesterUserId}</p>
                      </div>
                      <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.07] px-2 py-1 text-[10px] text-amber-100">{item.risk} · WAITING APPROVAL</span>
                    </div>
                    <p className="mt-2 text-[10px] leading-5 text-slate-500">Approval changes persisted request state only. This action does not dispatch or execute the task.</p>
                    <label className="mt-4 block text-xs font-medium text-slate-300">Decision reason
                      <textarea value={executionRequestReasons[item.requestId] ?? ""} maxLength={1000} rows={2}
                        onChange={(event) => setExecutionRequestReasons((current) => ({ ...current, [item.requestId]: event.target.value }))}
                        placeholder="Record why this execution request is approved or rejected…"
                        className="mt-2 w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-xs text-white outline-none focus:border-violet-300/50" />
                    </label>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button type="button" disabled={executionRequestBusyId !== "" || !(executionRequestReasons[item.requestId] ?? "").trim()}
                        onClick={() => void decideExecutionRequest(item, "APPROVED")}
                        className="h-9 rounded-lg bg-emerald-300 px-4 text-xs font-semibold text-slate-950 disabled:opacity-40">
                        {executionRequestBusyId === item.requestId ? "Saving…" : "Approve request"}
                      </button>
                      <button type="button" disabled={executionRequestBusyId !== "" || !(executionRequestReasons[item.requestId] ?? "").trim()}
                        onClick={() => void decideExecutionRequest(item, "REJECTED")}
                        className="h-9 rounded-lg border border-rose-300/30 px-4 text-xs font-semibold text-rose-100 disabled:opacity-40">Reject request</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : executionRequestInbox ? (
              <p className="mt-4 text-sm text-slate-500">No pending execution requests in this founder workspace.</p>
            ) : null}
          </section>
        ) : null}

        {snapshot?.identity ? (
          <section className="mt-6 rounded-2xl border border-cyan-300/20 bg-cyan-300/[0.035] p-5 sm:p-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">FOUNDER APPROVAL INBOX</p>
                <h2 className="mt-2 text-lg font-semibold">Pending mission decisions</h2>
              </div>
              <button
                type="button"
                onClick={() => void refreshApprovalInbox(snapshot.identity!.organizationId, snapshot.identity!.workspaceId)}
                className="h-9 rounded-lg border border-white/10 px-3 text-xs text-slate-200 hover:border-cyan-300/40"
              >Refresh inbox</button>
            </div>
            <p role="status" aria-live="polite" className={`mt-3 text-xs ${approvalError ? "text-amber-200" : "text-slate-400"}`}>{approvalInboxMessage}</p>
            {approvalInbox?.missions.length ? (
              <div className="mt-4 space-y-3">
                {approvalInbox.missions.map((item) => (
                  <article key={item.missionId} className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-white">{item.mission.goal}</p>
                        <p className="mt-1 text-[10px] text-slate-500">{item.tasks.length} task(s) · Version {item.version} · {new Date(item.updatedAt).toLocaleString()}</p>
                      </div>
                      <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.07] px-2 py-1 text-[10px] text-amber-100">WAITING APPROVAL</span>
                    </div>
                    <div className="mt-3 space-y-1">
                      {item.tasks.slice(0, 8).map((task) => (
                        <p key={task.id} className="text-xs text-slate-400"><span className="text-cyan-200">{task.action}</span> · {task.title}</p>
                      ))}
                      {item.tasks.length > 8 ? <p className="text-[10px] text-slate-500">And {item.tasks.length - 8} more task(s)</p> : null}
                    </div>
                    <label className="mt-4 block text-xs font-medium text-slate-300">Decision reason
                      <textarea
                        value={approvalReasons[item.missionId] ?? ""}
                        maxLength={1000}
                        rows={2}
                        onChange={(event) => setApprovalReasons((current) => ({ ...current, [item.missionId]: event.target.value }))}
                        placeholder="Record why this mission is approved or rejected…"
                        className="mt-2 w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-xs text-white outline-none focus:border-cyan-300/50"
                      />
                    </label>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={approvalBusyId !== "" || !(approvalReasons[item.missionId] ?? "").trim()}
                        onClick={() => void decideMission(item, "APPROVED")}
                        className="h-9 rounded-lg bg-emerald-300 px-4 text-xs font-semibold text-slate-950 disabled:opacity-40"
                      >{approvalBusyId === item.missionId ? "Saving…" : "Approve mission"}</button>
                      <button
                        type="button"
                        disabled={approvalBusyId !== "" || !(approvalReasons[item.missionId] ?? "").trim()}
                        onClick={() => void decideMission(item, "REJECTED")}
                        className="h-9 rounded-lg border border-rose-300/30 px-4 text-xs font-semibold text-rose-100 disabled:opacity-40"
                      >Reject mission</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : approvalInbox ? (
              <p className="mt-4 text-sm text-slate-500">No other member missions are waiting for founder approval.</p>
            ) : null}
          </section>
        ) : null}

        {snapshot?.identity ? (
          <section className="mt-6 rounded-2xl border border-amber-300/20 bg-amber-300/[0.025] p-5 sm:p-7">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <p className="text-[10px] font-bold tracking-[0.2em] text-amber-200">FILE MUTATION APPROVALS</p>
                <h2 className="mt-2 text-lg font-semibold">Pending FILE grants</h2>
              </div>
              <button
                type="button"
                onClick={() => void refreshFileGrantInbox(snapshot.identity!.organizationId, snapshot.identity!.workspaceId)}
                className="h-9 rounded-lg border border-white/10 px-3 text-xs text-slate-200 hover:border-amber-300/40"
              >Refresh FILE inbox</button>
            </div>
            <p role="status" aria-live="polite" className="mt-3 text-xs text-slate-400">{fileGrantInboxMessage}</p>
            {fileGrantInbox?.length ? (
              <div className="mt-4 space-y-3">
                {fileGrantInbox.map((grant) => (
                  <article key={grant.grantId} className="rounded-xl border border-white/[0.08] bg-black/20 p-4">
                    <div className="flex flex-wrap items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-semibold text-white">{grant.operation} · {grant.sourcePath}</p>
                        {grant.destinationPath ? <p className="mt-1 text-xs text-slate-400">Destination: {grant.destinationPath}</p> : null}
                        <p className="mt-1 text-[10px] text-slate-500">Target {grant.targetEntityId} · Request {grant.requestId}</p>
                        <p className="mt-1 text-[10px] text-slate-500">Mission {grant.missionId} · Task {grant.taskId}</p>
                      </div>
                      <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.07] px-2 py-1 text-[10px] text-amber-100">PENDING FOUNDER</span>
                    </div>
                    <p className="mt-2 break-all font-mono text-[10px] text-slate-500">Requester: {grant.requesterUserId} · Digest: {grant.operationDigest.slice(0, 16)}…</p>
                    <p className="mt-1 text-[10px] text-slate-500">Expires {new Date(grant.expiresAt).toLocaleString()}</p>
                    <label className="mt-4 block text-xs font-medium text-slate-300">Decision reason
                      <textarea
                        value={fileGrantReasons[grant.grantId] ?? ""}
                        maxLength={1000}
                        rows={2}
                        onChange={(event) => setFileGrantReasons((current) => ({ ...current, [grant.grantId]: event.target.value }))}
                        placeholder="Explain why this exact FILE operation is approved or rejected…"
                        className="mt-2 w-full rounded-xl border border-white/10 bg-black/30 px-3 py-2 text-xs text-white outline-none focus:border-amber-300/50"
                      />
                    </label>
                    <div className="mt-3 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={fileGrantBusyId !== "" || !(fileGrantReasons[grant.grantId] ?? "").trim()}
                        onClick={() => void decideFileGrant(grant, "APPROVED")}
                        className="h-9 rounded-lg bg-emerald-300 px-4 text-xs font-semibold text-slate-950 disabled:opacity-40"
                      >{fileGrantBusyId === grant.grantId ? "Saving…" : "Approve FILE grant"}</button>
                      <button
                        type="button"
                        disabled={fileGrantBusyId !== "" || !(fileGrantReasons[grant.grantId] ?? "").trim()}
                        onClick={() => void decideFileGrant(grant, "REJECTED")}
                        className="h-9 rounded-lg border border-rose-300/30 px-4 text-xs font-semibold text-rose-100 disabled:opacity-40"
                      >Reject FILE grant</button>
                      <button
                        type="button"
                        disabled={fileGrantBusyId !== "" || !(fileGrantReasons[grant.grantId] ?? "").trim()}
                        onClick={() => void revokeFileGrant(grant)}
                        className="h-9 rounded-lg border border-amber-300/30 px-4 text-xs font-semibold text-amber-100 disabled:opacity-40"
                      >Revoke FILE grant</button>
                    </div>
                  </article>
                ))}
              </div>
            ) : fileGrantInbox ? (
              <p className="mt-4 text-sm text-slate-500">No pending FILE mutation grants require founder review.</p>
            ) : null}
            <p className="mt-4 text-[10px] text-slate-500">Approval records authorization only. File reads and writes remain disabled until the persistent workspace and authenticated execution runtime are connected.</p>
          </section>
        ) : null}

        {snapshot?.metrics ? (
          <section className="mt-6 space-y-4">
            <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
              {[
                ["MISSIONS", snapshot.metrics.missionCount],
                ["TASKS", snapshot.metrics.taskCount],
                ["EXECUTIONS", snapshot.metrics.executionCount],
                ["APPROVAL RECORDS", snapshot.metrics.approvalRecordCount],
                ["VERIFICATIONS", snapshot.metrics.verificationCount],
                ["EVIDENCE RECORDS", snapshot.metrics.evidenceCount],
              ].map(([label, value]) => (
                <article key={String(label)} className="rounded-2xl border border-white/[0.09] bg-white/[0.025] p-4">
                  <p className="text-[10px] font-bold tracking-[0.16em] text-slate-500">{label}</p>
                  <p className="mt-2 text-2xl font-semibold tabular-nums">{value}</p>
                  <p className="mt-1 text-[10px] text-slate-500">Persisted tenant records</p>
                </article>
              ))}
            </div>
            <article className="rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div><p className="text-[10px] font-bold tracking-[0.18em] text-cyan-200">RECENT MISSIONS</p><h2 className="mt-2 text-lg font-semibold">Persisted mission activity</h2></div>
                <span className="text-[10px] text-slate-500">Source: {snapshot.metrics.source.replaceAll("_", " ")}</span>
              </div>
              {snapshot.metrics.recentMissions.length ? (
                <div className="mt-4 space-y-3">
                  {snapshot.metrics.recentMissions.map((mission) => (
                    <div key={mission.id} className="rounded-xl border border-white/[0.07] bg-black/10 p-4">
                      <div className="flex flex-wrap items-start justify-between gap-2">
                        <p className="max-w-2xl text-sm font-medium text-slate-100">{mission.goal}</p>
                        <span className="rounded-full border border-white/10 px-2 py-1 text-[10px] text-cyan-100">{mission.status}</span>
                      </div>
                      <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10"><div className="h-full rounded-full bg-cyan-300" style={{ width: `${mission.progressPercent}%` }} /></div>
                      <p className="mt-2 text-[10px] text-slate-500">{mission.progressPercent}% · Updated {new Date(mission.updatedAt).toLocaleString()}</p>
                      <div className="mt-3 flex flex-wrap items-center gap-2">
                        <button
                          type="button"
                          disabled={recoveryLoadingId !== ""}
                          onClick={() => void loadMissionRecovery(mission.id)}
                          className="h-8 rounded-lg border border-cyan-300/25 px-3 text-[10px] font-semibold text-cyan-100 hover:border-cyan-300/50 disabled:opacity-40"
                        >{recoveryLoadingId === mission.id ? "Assessing…" : "Assess recovery"}</button>
                        {recoveryByMission[mission.id] ? (
                          <span className="text-[10px] text-slate-400">
                            {recoveryByMission[mission.id].assessments.filter((item) => item.disposition !== "NO_RECOVERY_REQUIRED").length} item(s) need attention
                          </span>
                        ) : null}
                      </div>
                      {recoveryByMission[mission.id] ? (
                        <div className="mt-3 rounded-lg border border-white/[0.07] bg-black/20 p-3">
                          <p className="text-[10px] font-semibold tracking-wide text-cyan-100">READ-ONLY RECOVERY ASSESSMENT</p>
                          <div className="mt-2 space-y-2">
                            {recoveryByMission[mission.id].assessments.map((assessment) => (
                              <div key={assessment.taskId} className="flex flex-wrap items-center justify-between gap-2 text-[10px]">
                                <span className="font-mono text-slate-400">{assessment.taskId}</span>
                                <span className={assessment.disposition === "NO_RECOVERY_REQUIRED" ? "text-emerald-200" : "text-amber-200"}>
                                  {assessment.disposition.replaceAll("_", " ")} · {assessment.reason.replaceAll("_", " ")}
                                </span>
                              </div>
                            ))}
                          </div>
                          <p className="mt-2 text-[10px] leading-5 text-slate-500">This assessment never retries, dispatches, approves, or mutates a task. Provider reconciliation evidence is not loaded in this view; no provider result is inferred.</p>
                        </div>
                      ) : null}
                    </div>
                  ))}
                </div>
              ) : <p className="mt-4 text-sm text-slate-500">No persisted missions are recorded in this verified workspace yet.</p>}
            </article>
            <p role="status" aria-live="polite" className="text-[10px] leading-5 text-slate-400">{recoveryMessage}</p>
            <p className="text-[10px] leading-5 text-slate-500">Counts reflect the authenticated user’s visible records in this exact organization/workspace scope. They are not organization-wide totals unless records are stored under this founder principal.</p>
          </section>
        ) : null}
      </div>
    </main>
  );
}
