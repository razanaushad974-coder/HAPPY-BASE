"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import WorkspaceMissionApprovals from "./workspace-mission-approvals";

type VerifiedTenant = {
  organizationId: string;
  workspaceId: string;
};

type MissionTask = {
  id: string;
  title: string;
  action: string;
  status: string;
  dependencyIds: string[];
  order: number;
  requiresApproval: boolean;
  verificationRequired: boolean;
  targetReference?: { token: string; entityType: string; entityId: string; confidence: string; source: string };
  executionCapability?: "CODE" | "FILE" | "API" | "BROWSER" | "SHELL" | "DATABASE" | "AI" | "DEPLOYMENT" | "PUBLISH" | "AUTOMATION";
  executionInput?: Record<string, unknown>;
};

type MissionRecord = {
  mission: {
    id: string;
    goal: string;
    status: string;
    progressPercent: number;
    createdAt: string;
    updatedAt: string;
  };
  version: number;
  graph: { tasks: MissionTask[] };
};


function TaskExecutionRequest({ tenant, missionId, task }: {
  tenant: VerifiedTenant;
  missionId: string;
  task: MissionTask;
}) {
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("Execution requests require a separate founder approval; creating one does not run the task.");
  const [error, setError] = useState(false);
  const [requestId, setRequestId] = useState("");
  const [requestScope, setRequestScope] = useState("");
  const [requestStatus, setRequestStatus] = useState<{ capability: string; approvalStatus: string; executionStatus: string } | null>(null);
  const [grantMessage, setGrantMessage] = useState("");
  const [grantBusy, setGrantBusy] = useState(false);
  // Reuse the key for identical retries after ambiguous network outcomes.
  const idempotencyRef = useRef<{ fingerprint: string; key: string } | null>(null);

  const requestStoragePrefix = "happy:workspace-execution:" + tenant.organizationId + ":" + tenant.workspaceId + ":" + missionId + ":" + task.id;
  const activeRequestId = requestScope === requestStoragePrefix ? requestId : "";
  const activeRequestStatus = requestScope === requestStoragePrefix ? requestStatus : null;

  useEffect(() => {
    idempotencyRef.current = null;
    const handle = window.setTimeout(() => {
      try {
        const savedRequestId = window.sessionStorage.getItem(requestStoragePrefix + ":request");
        if (savedRequestId && /^[0-9a-f-]{36}$/i.test(savedRequestId)) {
          // Never expose prior task approval state while this request ID is revalidated.
          setRequestStatus(null);
          setRequestScope(requestStoragePrefix);
          setRequestId(savedRequestId);
        }
        const savedIntent = window.sessionStorage.getItem(requestStoragePrefix + ":intent");
        if (savedIntent) {
          const parsed = JSON.parse(savedIntent) as { fingerprint?: unknown; key?: unknown };
          if (typeof parsed.fingerprint === "string" && typeof parsed.key === "string" && /^[A-Za-z0-9._:-]{8,160}$/.test(parsed.key)) {
            idempotencyRef.current = { fingerprint: parsed.fingerprint, key: parsed.key };
          }
        }
      } catch {
        // Storage can be disabled; in-memory idempotency remains available.
      }
    }, 0);
    return () => window.clearTimeout(handle);
  }, [requestStoragePrefix]);

  useEffect(() => {
    if (!activeRequestId) return;
    const controller = new AbortController();
    void (async () => {
      try {
        const response = await fetch("/api/execution/requests/" + encodeURIComponent(activeRequestId), {
          credentials: "same-origin", cache: "no-store", signal: controller.signal,
        });
        const payload = await response.json() as { status?: string; request?: { missionId: string; taskId: string; capability: string; approvalStatus: string; executionStatus: string } };
        if (controller.signal.aborted || !response.ok || payload.status !== "READY" || !payload.request || payload.request.missionId !== missionId || payload.request.taskId !== task.id) return;
        setRequestStatus({ capability: payload.request.capability, approvalStatus: payload.request.approvalStatus, executionStatus: payload.request.executionStatus });
        setMessage("Approval: " + payload.request.approvalStatus + " · Execution: " + payload.request.executionStatus + ". No task has been dispatched.");
      } catch {
        // Cached IDs are not proof of state; retain the ID for explicit refresh.
      }
    })();
    return () => controller.abort();
  }, [activeRequestId, missionId, task.id]);

  async function refreshRequestStatus() {
    if (!activeRequestId) return;
    try {
      const response = await fetch(`/api/execution/requests/${encodeURIComponent(activeRequestId)}`, {
        credentials: "same-origin", cache: "no-store",
      });
      const payload = await response.json() as {
        status?: string;
        request?: { missionId: string; taskId: string; capability: string; approvalStatus: string; executionStatus: string };
      };
      if (!response.ok || payload.status !== "READY" || !payload.request || payload.request.missionId !== missionId || payload.request.taskId !== task.id) {
        setMessage(payload.status ?? "Could not verify request status as its executor.");
        return;
      }
      setRequestStatus({
        capability: payload.request.capability,
        approvalStatus: payload.request.approvalStatus,
        executionStatus: payload.request.executionStatus,
      });
      setMessage(`Approval: ${payload.request.approvalStatus} · Execution: ${payload.request.executionStatus}. No task has been dispatched.`);
    } catch {
      setMessage("Could not refresh request status. The request remains safely persisted.");
    }
  }

  // Keep pending execution-request approval state current without requiring a manual refresh.
  // Polling is read-only and stops as soon as the founder decision is no longer pending.
  useEffect(() => {
    if (!activeRequestId || activeRequestStatus?.approvalStatus !== "PENDING") return;
    let active = true;
    let inFlight = false;
    const poll = async () => {
      if (!active || inFlight) return;
      inFlight = true;
      try {
        const response = await fetch(`/api/execution/requests/${encodeURIComponent(activeRequestId)}`, {
          credentials: "same-origin", cache: "no-store",
        });
        const payload = await response.json() as {
          status?: string;
          request?: { missionId: string; taskId: string; capability: string; approvalStatus: string; executionStatus: string };
        };
        if (!active || !response.ok || payload.status !== "READY" || !payload.request || payload.request.missionId !== missionId || payload.request.taskId !== task.id) return;
        setRequestStatus({
          capability: payload.request.capability,
          approvalStatus: payload.request.approvalStatus,
          executionStatus: payload.request.executionStatus,
        });
        setMessage(`Approval: ${payload.request.approvalStatus} · Execution: ${payload.request.executionStatus}. No task has been dispatched.`);
      } catch {
        // A transient status-read failure must not change or imply a decision.
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 15_000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeRequestId, activeRequestStatus?.approvalStatus, missionId, task.id]);

  async function createFileGrant() {
    if (!activeRequestId || activeRequestStatus?.capability !== "FILE" || activeRequestStatus?.approvalStatus !== "APPROVED" ||
        activeRequestStatus.executionStatus !== "READY" || grantBusy) return;
    setGrantBusy(true);
    setGrantMessage("Creating the executor-bound FILE grant…");
    try {
      const response = await fetch(`/api/execution/requests/${encodeURIComponent(activeRequestId)}/file-grant`, {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json" }, body: JSON.stringify({}),
      });
      const payload = await response.json() as { status?: string; grantId?: string; expiresAt?: string; dispatch?: string };
      if (!response.ok || !payload.grantId || payload.dispatch !== "NOT_DISPATCHED") {
        setGrantMessage(payload.status ?? "FILE grant could not be verified. No file operation was run.");
        return;
      }
      setGrantMessage(`FILE grant ${payload.grantId} created · expires ${payload.expiresAt ?? "as recorded"}. Dispatch: NOT_DISPATCHED.`);
    } catch {
      setGrantMessage("FILE grant service unavailable. Refresh request and grant state before retrying.");
    } finally {
      setGrantBusy(false);
    }
  }

  async function requestApproval() {
    if (busy || activeRequestId) return;
    if (!task.executionCapability || !task.executionInput) {
      setError(true);
      setMessage("TASK_EXECUTION_CONTRACT_MISSING: define immutable capability and input in the plan before requesting execution.");
      return;
    }
    const requestBody = { organizationId: tenant.organizationId, workspaceId: tenant.workspaceId, missionId, taskId: task.id, action: task.action, capability: task.executionCapability, input: task.executionInput, targetReference: task.targetReference ?? null };
    const serializedBody = JSON.stringify(requestBody);
    if (!idempotencyRef.current || idempotencyRef.current.fingerprint !== serializedBody) {
      idempotencyRef.current = { fingerprint: serializedBody, key: "workspace-task:" + crypto.randomUUID() };
    }
    try {
      window.sessionStorage.setItem(requestStoragePrefix + ":intent", JSON.stringify(idempotencyRef.current));
    } catch {
      // The request still uses its in-memory idempotency key when storage is unavailable.
    }
    setBusy(true);
    setError(false);
    try {
      const response = await fetch("/api/execution/requests", {
        method: "POST", credentials: "same-origin", cache: "no-store",
        headers: { "Content-Type": "application/json", "Idempotency-Key": idempotencyRef.current.key },
        body: serializedBody,
      });
      const payload = await response.json() as { status?: string; approvalStatus?: string; requestId?: string; dispatch?: string };
      if (!response.ok) throw new Error(payload.status || "EXECUTION_REQUEST_FAILED");
      if (!payload.requestId || !["WAITING_APPROVAL", "READY", "CANCELLED"].includes(payload.status ?? "") || payload.dispatch !== "NOT_DISPATCHED") {
        throw new Error("EXECUTION_REQUEST_RESPONSE_UNVERIFIED");
      }
      idempotencyRef.current = null;
      try {
        window.sessionStorage.removeItem(requestStoragePrefix + ":intent");
        window.sessionStorage.setItem(requestStoragePrefix + ":request", payload.requestId);
      } catch {
        // The live component retains the verified request ID.
      }
      setRequestScope(requestStoragePrefix);
      setRequestId(payload.requestId);
      setRequestStatus(payload.approvalStatus ? { capability: task.executionCapability, approvalStatus: payload.approvalStatus, executionStatus: payload.status ?? "WAITING_APPROVAL" } : null);
      setGrantMessage("");
      setMessage(`Request ${payload.requestId}: ${payload.status} / ${payload.approvalStatus ?? "PENDING"}. Dispatch: NOT_DISPATCHED.`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not create execution request.");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="mt-3 w-full rounded-lg border border-white/[0.08] bg-black/20 p-3">
      <p className="text-[10px] font-semibold tracking-wide text-cyan-100">REQUEST A CONTROLLED EXECUTION</p>
      <p className="mt-1 text-[10px] leading-4 text-slate-500">Capability and JSON input are read only from the persisted mission task; this form cannot override them. Founder approval remains separate.</p>
      <div className="mt-2 rounded-lg border border-white/10 bg-slate-950/70 p-2 text-[10px] text-slate-300">
        <p>Capability: {task.executionCapability ?? "NOT CONFIGURED"}</p>
        <p className="mt-1 break-all font-mono">Input: {task.executionInput ? JSON.stringify(task.executionInput) : "NOT CONFIGURED"}</p>
      </div>
      <div className="mt-2 flex flex-wrap items-center gap-3">
        <button type="button" onClick={() => void requestApproval()} disabled={busy || Boolean(activeRequestId) || !task.executionCapability || !task.executionInput} className="rounded-lg border border-cyan-200/20 bg-cyan-300/[0.08] px-3 py-2 text-[10px] font-semibold text-cyan-100 disabled:opacity-40">
          {busy ? "Saving request…" : "Create execution request"}
        </button>
        <p role="status" aria-live="polite" className={`text-[10px] leading-4 ${error ? "text-amber-200" : "text-slate-500"}`}>{message}</p>
        {activeRequestId ? (
          <div className="flex flex-wrap items-center gap-2">
            <button type="button" onClick={() => void refreshRequestStatus()} disabled={busy}
              className="rounded-lg border border-white/10 px-3 py-2 text-[10px] text-slate-200 disabled:opacity-40">Refresh approval status</button>
            {activeRequestStatus?.capability === "FILE" && activeRequestStatus?.approvalStatus === "APPROVED" && activeRequestStatus.executionStatus === "READY" ? (
              <button type="button" onClick={() => void createFileGrant()} disabled={grantBusy}
                className="rounded-lg border border-amber-200/20 bg-amber-300/[0.08] px-3 py-2 text-[10px] font-semibold text-amber-100 disabled:opacity-40">
                {grantBusy ? "Creating grant…" : "Create approved FILE grant"}
              </button>
            ) : null}
          </div>
        ) : null}
        {grantMessage ? <p role="status" aria-live="polite" className="w-full text-[10px] text-amber-100">{grantMessage}</p> : null}
      </div>
    </div>
  );
}

export default function WorkspaceMissionBoard({
  tenant,
  activeMissionId,
  activeTaskId,
  onSelectActiveContext,
  refreshKey,
  onMissionChanged,
}: {
  tenant: VerifiedTenant | null;
  activeMissionId: string | null;
  activeTaskId: string | null;
  onSelectActiveContext: (missionId: string | null, taskId: string | null) => void;
  refreshKey: number;
  onMissionChanged: () => void;
}) {
  const [missions, setMissions] = useState<MissionRecord[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("Load durable missions from this verified workspace.");
  const [error, setError] = useState(false);

  const refresh = useCallback(async () => {
    if (!tenant) {
      setMissions([]);
      setMessage("Verify a workspace to view its missions.");
      return;
    }
    setLoading(true);
    setError(false);
    try {
      const query = new URLSearchParams({
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        view: "mine",
      });
      const response = await fetch(`/api/workspace/missions?${query.toString()}`, {
        method: "GET",
        credentials: "same-origin",
        cache: "no-store",
      });
      const payload = await response.json() as {
        status?: string;
        missions?: MissionRecord[];
        count?: number;
      };
      if (!response.ok) throw new Error(payload.status || "MISSION_READ_FAILED");
      setMissions(payload.missions ?? []);
      setMessage(`${payload.count ?? 0} durable missions loaded from this verified workspace.`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not load missions.");
    } finally {
      setLoading(false);
    }
  }, [tenant]);

  useEffect(() => {
    const handle = window.setTimeout(() => {
      void refresh();
    }, 0);
    return () => window.clearTimeout(handle);
  }, [refresh, refreshKey]);

  return (
    <>
    <WorkspaceMissionApprovals tenant={tenant} refreshKey={refreshKey} onDecisionRecorded={onMissionChanged} />
    <section className="mt-6 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5 sm:p-6" aria-labelledby="mission-board-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">DURABLE WORK</p>
          <h2 id="mission-board-heading" className="mt-2 text-lg font-semibold">Mission workspace</h2>
        </div>
        <div className="flex items-center gap-2">
          {activeMissionId || activeTaskId ? (
            <button type="button" onClick={() => onSelectActiveContext(null, null)} className="h-9 rounded-xl border border-amber-200/20 px-3 text-xs font-semibold text-amber-100 hover:bg-amber-200/[0.06]">
              Clear active context
            </button>
          ) : null}
          <button type="button" onClick={() => void refresh()} disabled={!tenant || loading} className="h-9 rounded-xl border border-white/10 px-3 text-xs font-semibold text-slate-300 hover:bg-white/[0.05] disabled:opacity-40">
            {loading ? "Loading…" : "Refresh missions"}
          </button>
        </div>
      </div>
      <p role="status" aria-live="polite" className={`mt-3 text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>
      <div className="mt-4 space-y-3">
        {missions.map(({ mission, version, graph }) => (
          <article key={mission.id} className="rounded-xl border border-white/[0.08] bg-black/15 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold text-slate-100">{mission.goal}</p>
                <p className="mt-1 text-[10px] text-slate-600">Mission {mission.id} · Version {version} · {new Date(mission.updatedAt).toLocaleString()}</p>
              </div>
              <div className="flex items-center gap-2">
                <span className="rounded-full border border-white/10 px-2 py-1 text-[10px] text-cyan-100">{mission.status}</span>
                <button type="button" onClick={() => onSelectActiveContext(mission.id, null)} className="rounded-lg border border-cyan-200/20 px-2 py-1 text-[10px] text-cyan-100">
                  {activeMissionId === mission.id && !activeTaskId ? "Active mission" : "Use mission"}
                </button>
              </div>
            </div>
            <div className="mt-3 h-1.5 overflow-hidden rounded-full bg-white/10">
              <div className="h-full rounded-full bg-cyan-300" style={{ width: `${Math.max(0, Math.min(100, mission.progressPercent))}%` }} />
            </div>
            <p className="mt-2 text-[10px] text-slate-500">{mission.progressPercent}% complete · {graph.tasks.length} tasks</p>
            <ol className="mt-3 space-y-2">
              {graph.tasks.map((task) => (
                <li key={task.id} className="flex flex-wrap items-center justify-between gap-2 border-t border-white/[0.06] pt-2">
                  <span className="min-w-0 text-xs text-slate-300">{task.order}. {task.title}</span>
                  <div className="flex items-center gap-2">
                    <span className="shrink-0 text-[10px] text-slate-500">{task.status}{task.requiresApproval ? " · approval-gated" : ""}{task.verificationRequired ? " · verify" : ""}</span>
                    <button type="button" onClick={() => onSelectActiveContext(mission.id, task.id)} className="rounded-md border border-white/10 px-2 py-1 text-[10px] text-slate-300">
                      {activeTaskId === task.id ? "Active task" : "Use task"}
                    </button>
                  </div>
                  {mission.status === "READY" &&
                  (task.status === "READY" || task.status === "PENDING") &&
                  task.dependencyIds.every((dependencyId) => graph.tasks.some((candidate) => candidate.id === dependencyId && candidate.status === "COMPLETED")) ? (
                    <TaskExecutionRequest tenant={tenant!} missionId={mission.id} task={task} />
                  ) : null}
                </li>
              ))}
            </ol>
          </article>
        ))}
        {!loading && tenant && missions.length === 0 ? <p className="rounded-xl border border-dashed border-white/10 p-4 text-xs text-slate-500">No durable missions in this workspace yet. Create one from the command center above.</p> : null}
      </div>
    </section>
    </>
  );
}
