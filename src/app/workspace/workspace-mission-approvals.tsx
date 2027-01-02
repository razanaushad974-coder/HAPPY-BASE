"use client";

import { useCallback, useEffect, useState } from "react";

type Tenant = { organizationId: string; workspaceId: string };
type Approval = {
  missionId: string;
  missionVersion: number;
  goal: string;
  status: string;
  requestedAt?: string;
  reason?: string;
};

function records(value: unknown): Record<string, unknown>[] {
  if (Array.isArray(value)) return value.filter((item): item is Record<string, unknown> =>
    Boolean(item) && typeof item === "object" && !Array.isArray(item));
  if (!value || typeof value !== "object") return [];
  const object = value as Record<string, unknown>;
  for (const key of ["approvals", "items", "requests", "pending"]) {
    if (Array.isArray(object[key])) return records(object[key]);
  }
  return [];
}

function normalize(item: Record<string, unknown>): Approval | null {
  const missionId = [item.missionId, item.mission_id, item.id].find((v) => typeof v === "string");
  const version = [item.missionVersion, item.mission_version, item.version, item.expectedMissionVersion]
    .find((v) => Number.isSafeInteger(v) && Number(v) > 0);
  if (typeof missionId !== "string" || !Number.isSafeInteger(version)) return null;
  const goal = [item.goal, item.title, item.missionGoal, item.mission_goal]
    .find((v) => typeof v === "string");
  return {
    missionId,
    missionVersion: Number(version),
    goal: typeof goal === "string" ? goal : "Mission approval request",
    status: typeof item.status === "string" ? item.status : "WAITING_APPROVAL",
    requestedAt: typeof item.requestedAt === "string" ? item.requestedAt :
      typeof item.requested_at === "string" ? item.requested_at : undefined,
    reason: typeof item.reason === "string" ? item.reason :
      typeof item.approvalReason === "string" ? item.approvalReason : undefined,
  };
}

export default function WorkspaceMissionApprovals({ tenant, refreshKey, onDecisionRecorded }: { tenant: Tenant | null; refreshKey: number; onDecisionRecorded: () => void }) {
  const [items, setItems] = useState<Approval[]>([]);
  const [loading, setLoading] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [message, setMessage] = useState("Approval inbox is available to authorized founders.");
  const [error, setError] = useState(false);

  const refresh = useCallback(async (signal?: AbortSignal, silent = false): Promise<boolean> => {
    if (!tenant) {
      setItems([]);
      setMessage("Verify a workspace to view its approval inbox.");
      return false;
    }
    if (!silent) setLoading(true);
    setError(false);
    try {
      const query = new URLSearchParams({
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        view: "approvals",
      });
      const response = await fetch(`/api/workspace/missions?${query.toString()}`, {
        method: "GET", credentials: "same-origin", cache: "no-store",
        ...(signal ? { signal } : {}),
      });
      const payload = await response.json() as { status?: string; inbox?: unknown };
      if (signal?.aborted) return false;
      if (!response.ok) throw new Error(payload.status || "MISSION_APPROVAL_INBOX_FAILED");
      const normalized = records(payload.inbox).map(normalize);
      const valid = normalized.filter((item): item is Approval => item !== null);
      setItems(valid);
      const skipped = normalized.length - valid.length;
      setMessage(skipped
        ? `${valid.length} approval requests loaded; ${skipped} unsupported records safely hidden.`
        : `${valid.length} approval requests loaded from the verified workspace.`);
      return true;
    } catch (cause) {
      if (signal?.aborted) return false;
      setItems([]);
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not load approval inbox.");
      return false;
    } finally {
      if (!silent && !signal?.aborted) setLoading(false);
    }
  }, [tenant]);

  useEffect(() => {
    const handle = window.setTimeout(() => void refresh(), 0);
    return () => window.clearTimeout(handle);
  }, [refresh, refreshKey]);

  // Poll the authenticated, tenant-scoped inbox so new requests appear without
  // a manual refresh. Abort an in-flight read on tenant change or unmount.
  useEffect(() => {
    if (!tenant) return;
    let active = true;
    let inFlight = false;
    let controller: AbortController | null = null;
    const poll = async () => {
      if (!active || inFlight || busyId !== null) return;
      inFlight = true;
      controller = new AbortController();
      try {
        await refresh(controller.signal, true);
      } finally {
        inFlight = false;
      }
    };
    const timer = window.setInterval(() => void poll(), 15_000);
    return () => {
      active = false;
      controller?.abort();
      window.clearInterval(timer);
    };
  }, [tenant, refresh, busyId]);

  const decide = useCallback(async (item: Approval, decision: "APPROVED" | "REJECTED") => {
    if (!tenant) return;
    setBusyId(item.missionId);
    setError(false);
    try {
      const response = await fetch("/api/workspace/missions", {
        method: "PATCH",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          organizationId: tenant.organizationId,
          workspaceId: tenant.workspaceId,
          missionId: item.missionId,
          expectedMissionVersion: item.missionVersion,
          decision,
          reason: decision === "APPROVED"
            ? "Approved by authorized founder in the HAPPY workspace."
            : "Rejected by authorized founder in the HAPPY workspace.",
        }),
      });
      const payload = await response.json() as { status?: string };
      if (!response.ok) throw new Error(payload.status || "MISSION_APPROVAL_DECISION_FAILED");
      setMessage(`Mission ${decision.toLowerCase()} successfully recorded. Refreshing mission board and inbox…`);
      onDecisionRecorded();
      const refreshed = await refresh();
      if (!refreshed) {
        setMessage(`Mission ${decision.toLowerCase()} was recorded, but the inbox could not refresh. Use Refresh approvals to confirm the latest state.`);
      }
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not record approval decision.");
    } finally {
      setBusyId(null);
    }
  }, [tenant, refresh, onDecisionRecorded]);

  return (
    <section className="mt-6 rounded-2xl border border-amber-200/15 bg-amber-200/[0.025] p-5 sm:p-6" aria-labelledby="mission-approvals-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold tracking-[0.2em] text-amber-200">FOUNDER CONTROL</p>
          <h2 id="mission-approvals-heading" className="mt-2 text-lg font-semibold">Mission approval inbox</h2>
        </div>
        <button type="button" onClick={() => void refresh()} disabled={!tenant || loading || busyId !== null}
          className="h-9 rounded-xl border border-white/10 px-3 text-xs font-semibold text-slate-300 hover:bg-white/[0.05] disabled:opacity-40">
          {loading ? "Loading…" : "Refresh approvals"}
        </button>
      </div>
      <p role="status" aria-live="polite" className={`mt-3 text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>
      <div className="mt-4 space-y-3">
        {items.map((item) => (
          <article key={item.missionId} className="rounded-xl border border-white/[0.08] bg-black/15 p-4">
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words text-sm font-semibold text-slate-100">{item.goal}</p>
                <p className="mt-1 break-all text-[10px] text-slate-500">Mission {item.missionId} · Expected version {item.missionVersion}</p>
                {item.reason ? <p className="mt-2 text-xs text-slate-400">{item.reason}</p> : null}
                {item.requestedAt ? <p className="mt-1 text-[10px] text-slate-600">Requested {new Date(item.requestedAt).toLocaleString()}</p> : null}
              </div>
              <span className="rounded-full border border-amber-200/20 px-2 py-1 text-[10px] text-amber-100">{item.status}</span>
            </div>
            <div className="mt-4 flex flex-wrap gap-2">
              <button type="button" onClick={() => void decide(item, "APPROVED")} disabled={busyId !== null || loading}
                className="rounded-lg border border-emerald-200/20 bg-emerald-200/[0.07] px-3 py-2 text-xs font-semibold text-emerald-100 hover:bg-emerald-200/[0.12] disabled:opacity-40">
                {busyId === item.missionId ? "Saving…" : "Approve"}
              </button>
              <button type="button" onClick={() => void decide(item, "REJECTED")} disabled={busyId !== null || loading}
                className="rounded-lg border border-rose-200/20 bg-rose-200/[0.06] px-3 py-2 text-xs font-semibold text-rose-100 hover:bg-rose-200/[0.12] disabled:opacity-40">
                Reject
              </button>
            </div>
          </article>
        ))}
        {!loading && tenant && items.length === 0 && !error ? (
          <p className="rounded-xl border border-dashed border-white/10 p-4 text-xs text-slate-500">No pending mission approvals were returned for this workspace.</p>
        ) : null}
      </div>
      <p className="mt-4 text-[10px] leading-5 text-slate-600">Decisions are submitted to the authenticated server route. The database independently verifies founder authorization, tenant membership, and mission version; unavailable approval RPCs fail closed.</p>
    </section>
  );
}
