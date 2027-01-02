"use client";

import { useCallback, useState, type FormEvent } from "react";
import TenantContextSelector from "./tenant-context-selector";
import WorkspaceCommandCenter from "./workspace-command-center";
import WorkspaceMissionBoard from "./workspace-mission-board";

type VerifiedTenant = {
  organizationId: string;
  workspaceId: string;
  organizationRole: string;
  workspaceRole: string;
  organizationName?: string;
  workspaceName?: string;
};

type Memory = {
  id: string;
  type: string;
  scope: string;
  key: string;
  value: string;
  confidence: string;
  source: string;
  createdAt: string;
  updatedAt: string;
  expiresAt?: string;
};

function MemoryPanel({ tenant }: { tenant: VerifiedTenant | null }) {
  const [key, setKey] = useState("");
  const [value, setValue] = useState("");
  const [memories, setMemories] = useState<Memory[]>([]);
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("Verify a workspace to access its durable memory.");
  const [error, setError] = useState(false);

  const request = useCallback(async (action: string, extra: Record<string, unknown> = {}) => {
    if (!tenant) throw new Error("TENANT_CONTEXT_REQUIRED");
    const response = await fetch("/api/workspace/memory", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        organizationId: tenant.organizationId,
        workspaceId: tenant.workspaceId,
        action,
        ...extra,
      }),
    });
    const payload = await response.json() as {
      status?: string;
      memories?: Memory[];
      memory?: Memory;
      count?: number;
    };
    if (!response.ok) throw new Error(payload.status || "MEMORY_REQUEST_FAILED");
    return payload;
  }, [tenant]);

  const refresh = useCallback(async () => {
    if (!tenant) {
      setMemories([]);
      setMessage("Verify a workspace, then load its durable memory.");
      return;
    }
    setLoading(true);
    setError(false);
    try {
      const payload = await request("search", { query: { limit: 50 } });
      setMemories(payload.memories ?? []);
      setMessage(`${payload.count ?? 0} durable memories loaded from your verified workspace.`);
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not load durable memory.");
    } finally {
      setLoading(false);
    }
  }, [tenant, request]);

  async function remember(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tenant || !key.trim() || !value.trim()) return;
    setLoading(true);
    setError(false);
    try {
      await request("remember", {
        memory: {
          type: "PREFERENCE",
          scope: "USER",
          key: key.trim(),
          value: value.trim(),
          confidence: "HIGH",
          source: "EXPLICIT_WORKSPACE_MEMORY",
        },
      });
      setKey("");
      setValue("");
      setMessage("Memory saved to your verified workspace.");
      await refresh();
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not save memory.");
    } finally {
      setLoading(false);
    }
  }

  async function forget(id: string) {
    if (!tenant) return;
    setLoading(true);
    setError(false);
    try {
      await request("forget", { id });
      setMessage("Memory removed from this workspace.");
      await refresh();
    } catch (cause) {
      setError(true);
      setMessage(cause instanceof Error ? cause.message : "Could not remove memory.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section className="mt-6 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5 sm:p-6" aria-labelledby="memory-heading">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">PERSISTENT CONTEXT</p>
          <h2 id="memory-heading" className="mt-2 text-lg font-semibold">HAPPY memory</h2>
        </div>
        <span className={`rounded-full border px-2.5 py-1 text-[10px] font-semibold tracking-[0.12em] ${tenant ? "border-emerald-300/20 bg-emerald-300/[0.08] text-emerald-200" : "border-amber-300/20 bg-amber-300/[0.08] text-amber-200"}`}>
          {tenant ? "TENANT VERIFIED" : "LOCKED"}
        </span>
      </div>
      <p className="mt-2 text-xs leading-5 text-slate-400">
        Save only information you explicitly want HAPPY to retain. Records are scoped to the verified user, organization, and workspace.
      </p>
      <form onSubmit={remember} className="mt-4 grid gap-3">
        <label className="text-xs font-medium text-slate-300">
          Memory key
          <input value={key} onChange={(event) => setKey(event.target.value)} maxLength={160} disabled={!tenant || loading} placeholder="e.g. response-language" className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-300/50 disabled:opacity-40"/>
        </label>
        <label className="text-xs font-medium text-slate-300">
          What should HAPPY remember?
          <textarea value={value} onChange={(event) => setValue(event.target.value)} maxLength={8000} rows={3} disabled={!tenant || loading} placeholder="Enter an explicit preference, decision, or instruction…" className="mt-2 w-full rounded-xl border border-white/10 bg-black/20 px-3 py-3 text-sm text-white outline-none placeholder:text-slate-600 focus:border-cyan-300/50 disabled:opacity-40"/>
        </label>
        <div className="flex flex-wrap items-center gap-3">
          <button type="submit" disabled={!tenant || loading || !key.trim() || !value.trim()} className="h-10 rounded-xl border border-cyan-200/20 bg-cyan-300/10 px-4 text-xs font-semibold text-cyan-100 hover:bg-cyan-300/15 disabled:cursor-not-allowed disabled:opacity-40">
            {loading ? "Working…" : "Save memory"}
          </button>
          <button type="button" onClick={() => void refresh()} disabled={!tenant || loading} className="h-10 rounded-xl border border-white/10 px-4 text-xs font-semibold text-slate-300 hover:bg-white/[0.05] disabled:opacity-40">Load / refresh memory</button>
        </div>
      </form>
      <p role="status" aria-live="polite" className={`mt-3 text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>{message}</p>
      <div className="mt-4 space-y-2">
        {memories.map((memory) => (
          <article key={memory.id} className="rounded-xl border border-white/[0.08] bg-black/15 p-3">
            <div className="flex items-start justify-between gap-3">
              <div className="min-w-0">
                <p className="break-words text-xs font-semibold text-slate-200">{memory.key}</p>
                <p className="mt-1 whitespace-pre-wrap break-words text-xs leading-5 text-slate-400">{memory.value}</p>
                <p className="mt-2 text-[10px] text-slate-600">{memory.type} · {memory.scope} · {memory.confidence}</p>
              </div>
              <button type="button" onClick={() => void forget(memory.id)} disabled={loading} className="shrink-0 rounded-lg border border-white/10 px-2.5 py-1.5 text-[10px] font-semibold text-slate-400 hover:border-rose-300/30 hover:text-rose-200 disabled:opacity-40">Forget</button>
            </div>
          </article>
        ))}
      </div>
    </section>
  );
}

export default function WorkspaceRuntimeClient() {
  const [tenant, setTenant] = useState<VerifiedTenant | null>(null);
  const [activeMissionId, setActiveMissionId] = useState<string | null>(null);
  const [activeTaskId, setActiveTaskId] = useState<string | null>(null);
  const [missionRefreshKey, setMissionRefreshKey] = useState(0);
  const onMissionChanged = useCallback(() => setMissionRefreshKey((value) => value + 1), []);
  const selectActiveContext = useCallback((missionId: string | null, taskId: string | null) => {
    setActiveMissionId(missionId);
    setActiveTaskId(taskId);
  }, []);
  const tenantKey = tenant ? `${tenant.organizationId}:${tenant.workspaceId}` : "locked";
  return (
    <>
      <TenantContextSelector onVerified={(value) => {
        setTenant(value);
        setActiveMissionId(null);
        setActiveTaskId(null);
      }}/>
      <WorkspaceCommandCenter key={tenantKey} tenant={tenant} activeMissionId={activeMissionId} activeTaskId={activeTaskId} onMissionCreated={onMissionChanged}/>
      <WorkspaceMissionBoard key={tenantKey} tenant={tenant} activeMissionId={activeMissionId} activeTaskId={activeTaskId} onSelectActiveContext={selectActiveContext} refreshKey={missionRefreshKey} onMissionChanged={onMissionChanged}/>
      <MemoryPanel key={tenantKey} tenant={tenant}/>
    </>
  );
}
