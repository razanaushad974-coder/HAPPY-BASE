"use client";

import { useCallback, useEffect, useState } from "react";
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
  order: number;
  requiresApproval: boolean;
  verificationRequired: boolean;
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
