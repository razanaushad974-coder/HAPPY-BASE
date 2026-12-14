"use client";

import Link from "next/link";
import { useEffect, useState, type FormEvent } from "react";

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

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setSnapshot(null);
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
              }} className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50">
                {tenantOptions.map((option, index) => <option key={`${option.organizationId}:${option.workspaceId}`} value={String(index)} className="bg-slate-900">{option.organizationName ?? option.organizationId} / {option.workspaceName ?? option.workspaceId}</option>)}
              </select>
            </label>
          ) : null}
          <form onSubmit={verify} className="mt-5 grid gap-3 md:grid-cols-2">
            {!tenantOptions.length ? <>
              <label className="text-xs font-medium text-slate-300">Organization ID
                <input required value={organizationId} onChange={(event) => { setOrganizationId(event.target.value); setSnapshot(null); }} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50" />
              </label>
              <label className="text-xs font-medium text-slate-300">Workspace ID
                <input required value={workspaceId} onChange={(event) => { setWorkspaceId(event.target.value); setSnapshot(null); }} placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx" className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none focus:border-cyan-300/50" />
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
                    </div>
                  ))}
                </div>
              ) : <p className="mt-4 text-sm text-slate-500">No persisted missions are recorded in this verified workspace yet.</p>}
            </article>
            <p className="text-[10px] leading-5 text-slate-500">Counts reflect the authenticated user’s visible records in this exact organization/workspace scope. They are not organization-wide totals unless records are stored under this founder principal.</p>
          </section>
        ) : null}
      </div>
    </main>
  );
}
