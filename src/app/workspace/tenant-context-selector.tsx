"use client";

import { useState, type FormEvent } from "react";

type VerifiedTenant = {
  organizationId: string;
  workspaceId: string;
  organizationRole: string;
  workspaceRole: string;
  organizationName?: string;
  workspaceName?: string;
};

type ApiResponse = {
  status?: string;
  created?: boolean;
  tenant?: VerifiedTenant;
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export default function TenantContextSelector({ onVerified }: { onVerified?: (tenant: VerifiedTenant | null) => void }) {
  const [organizationId, setOrganizationId] = useState("");
  const [workspaceId, setWorkspaceId] = useState("");
  const [organizationName, setOrganizationName] = useState("");
  const [workspaceName, setWorkspaceName] = useState("");
  const [loading, setLoading] = useState(false);
  const [message, setMessage] = useState("Sign in, then create or open your first workspace.");
  const [verified, setVerified] = useState<VerifiedTenant | null>(null);
  const [error, setError] = useState(false);

  async function bootstrap(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setVerified(null); onVerified?.(null);
    setError(false);

    const organization = organizationName.trim();
    const workspace = workspaceName.trim();
    const openExisting = organization.length === 0 && workspace.length === 0;
    if (!openExisting && (organization.length < 2 || organization.length > 120 ||
        workspace.length < 2 || workspace.length > 120)) {
      setError(true);
      setMessage("Organization and workspace names must each contain 2–120 characters.");
      return;
    }

    setLoading(true);
    setMessage("Creating your first organization and workspace, or checking your existing active scope…");
    try {
      const response = await fetch("/api/workspace/tenant-bootstrap", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationName: organization, workspaceName: workspace }),
      });
      const payload = await response.json() as ApiResponse;
      if (!response.ok || !payload.tenant ||
          !["TENANT_BOOTSTRAPPED", "TENANT_CONTEXT_VERIFIED"].includes(payload.status ?? "")) {
        setError(true);
        if (response.status === 401) {
          setMessage("Sign in again to create or open your workspace.");
        } else if (response.status === 403) {
          setMessage("An existing or restricted organization membership needs its administrator to grant an active workspace. HAPPY did not create another organization.");
        } else if (response.status === 503) {
          setMessage("Secure tenant bootstrap is not available yet. No tenant access was granted.");
        } else if (payload.status === "TENANT_BOOTSTRAP_NAME_INVALID") {
          setMessage("Enter both organization and workspace names to create a new workspace, or leave both blank to open an existing one.");
        } else {
          setMessage("Check the organization and workspace names, then try again.");
        }
        return;
      }

      setOrganizationId(payload.tenant.organizationId);
      setWorkspaceId(payload.tenant.workspaceId);
      setVerified(payload.tenant); onVerified?.(payload.tenant);
      setMessage(payload.created
        ? "Your first organization and workspace were created and membership was verified."
        : "Your existing active organization and workspace were found and membership was verified.");
    } catch {
      setError(true);
      setMessage("Could not reach the tenant bootstrap service. No workspace access was granted.");
    } finally {
      setLoading(false);
    }
  }

  async function verify(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setVerified(null); onVerified?.(null);
    setError(false);

    const organization = organizationId.trim();
    const workspace = workspaceId.trim();
    if (!UUID_PATTERN.test(organization) || !UUID_PATTERN.test(workspace)) {
      setError(true);
      setMessage("Enter valid Organization ID and Workspace ID values (UUID format).");
      return;
    }

    setLoading(true);
    setMessage("Checking your active membership with Supabase…");
    try {
      const response = await fetch("/api/workspace/tenant-context", {
        method: "POST",
        credentials: "same-origin",
        cache: "no-store",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ organizationId: organization, workspaceId: workspace }),
      });
      const payload = await response.json() as ApiResponse;
      if (!response.ok || payload.status !== "TENANT_CONTEXT_VERIFIED" || !payload.tenant) {
        setError(true);
        if (response.status === 401) {
          setMessage("Your sign-in session is no longer valid. Sign in again to continue.");
        } else if (response.status === 403) {
          setMessage("Access denied. This account does not have active membership in that organization and workspace.");
        } else if (response.status === 503) {
          setMessage("Tenant verification is not available yet. The authenticated membership RPC must be deployed and verified in the connected database.");
        } else {
          setMessage("The tenant selection could not be verified. Check both IDs and try again.");
        }
        return;
      }

      setVerified(payload.tenant); onVerified?.(payload.tenant);
      setMessage("Active organization and workspace membership verified. This verification is not persisted across page reloads.");
    } catch {
      setError(true);
      setMessage("Could not reach the tenant verification service. No workspace access was granted.");
    } finally {
      setLoading(false);
    }
  }

  return (
    <section aria-labelledby="tenant-context-heading" className="mt-6 rounded-2xl border border-white/[0.09] bg-white/[0.025] p-5 sm:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <p className="text-[10px] font-bold tracking-[0.2em] text-cyan-200">SECURE WORKSPACE ACCESS</p>
          <h2 id="tenant-context-heading" className="mt-2 text-lg font-semibold">Set up or verify your workspace</h2>
        </div>
        <span className="rounded-full border border-amber-300/20 bg-amber-300/[0.08] px-2.5 py-1 text-[10px] font-semibold tracking-[0.12em] text-amber-200">AUTHENTICATED MEMBERSHIP REQUIRED</span>
      </div>

      <div className="mt-5 rounded-xl border border-cyan-200/15 bg-cyan-300/[0.035] p-4">
        <h3 className="text-sm font-semibold text-white">Create or open your first workspace</h3>
        <p className="mt-1 text-xs leading-5 text-slate-400">
          Your signed-in Supabase identity is used automatically. New users enter both names to create one founder-owned workspace. If you already have an active workspace, leave both fields blank to open it. No IDs are accepted from this form.
        </p>
        <form onSubmit={bootstrap} className="mt-4 grid gap-3 md:grid-cols-2">
          <label className="block text-xs font-medium text-slate-300">
            Organization name
            <input
              maxLength={120}
              autoComplete="organization"
              value={organizationName}
              onChange={(event) => { setOrganizationName(event.target.value); setVerified(null); onVerified?.(null); }}
              placeholder="Your organization"
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 text-sm text-white outline-none transition placeholder:text-slate-600 focus:border-cyan-300/50"
            />
          </label>
          <label className="block text-xs font-medium text-slate-300">
            Workspace name
            <input
              maxLength={120}
              autoComplete="off"
              value={workspaceName}
              onChange={(event) => { setWorkspaceName(event.target.value); setVerified(null); onVerified?.(null); }}
              placeholder="Founder workspace"
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 text-sm text-white outline-none transition placeholder:text-slate-600 focus:border-cyan-300/50"
            />
          </label>
          <div className="md:col-span-2">
            <button
              type="submit"
              disabled={loading}
              className="h-11 rounded-xl border border-cyan-200/20 bg-cyan-300/10 px-5 text-sm font-semibold text-cyan-100 transition hover:bg-cyan-300/15 disabled:cursor-wait disabled:opacity-50"
            >
              {loading ? "Checking securely…" : "Create / open workspace"}
            </button>
          </div>
        </form>
      </div>

      <div className="mt-5">
        <h3 className="text-sm font-semibold text-white">Or verify an existing workspace</h3>
        <p className="mt-1 max-w-3xl text-xs leading-5 text-slate-400">
          If an administrator has already invited you, enter the supplied IDs. Supabase verifies your signed-in identity and both active memberships before returning a tenant context.
        </p>
        <form onSubmit={verify} className="mt-3 grid gap-3 md:grid-cols-2">
          <label className="block text-xs font-medium text-slate-300">
            Organization ID
            <input
              required
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              value={organizationId}
              onChange={(event) => { setOrganizationId(event.target.value); setVerified(null); onVerified?.(null); }}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none transition placeholder:text-slate-600 focus:border-cyan-300/50"
            />
          </label>
          <label className="block text-xs font-medium text-slate-300">
            Workspace ID
            <input
              required
              autoComplete="off"
              spellCheck={false}
              inputMode="text"
              value={workspaceId}
              onChange={(event) => { setWorkspaceId(event.target.value); setVerified(null); onVerified?.(null); }}
              placeholder="xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
              className="mt-2 h-11 w-full rounded-xl border border-white/10 bg-black/20 px-3 font-mono text-xs text-white outline-none transition placeholder:text-slate-600 focus:border-cyan-300/50"
            />
          </label>
          <div className="md:col-span-2 flex flex-wrap items-center gap-3">
            <button
              type="submit"
              disabled={loading}
              className="h-11 rounded-xl border border-white/10 bg-white/[0.05] px-5 text-sm font-semibold text-white transition hover:bg-white/[0.08] disabled:cursor-wait disabled:opacity-50"
            >
              {loading ? "Verifying…" : "Verify membership"}
            </button>
            <p role="status" aria-live="polite" className={`text-xs leading-5 ${error ? "text-amber-200" : "text-slate-400"}`}>
              {message}
            </p>
          </div>
        </form>
      </div>

      {verified ? (
        <div className="mt-4 grid gap-3 rounded-xl border border-emerald-300/20 bg-emerald-300/[0.06] p-4 sm:grid-cols-2">
          <div><p className="text-[10px] font-bold tracking-[0.14em] text-emerald-200">ORGANIZATION</p><p className="mt-1 text-sm font-semibold text-white">{verified.organizationName ?? verified.organizationRole}</p><p className="mt-1 text-xs text-slate-400">{verified.organizationRole}</p></div>
          <div><p className="text-[10px] font-bold tracking-[0.14em] text-emerald-200">WORKSPACE</p><p className="mt-1 text-sm font-semibold text-white">{verified.workspaceName ?? verified.workspaceRole}</p><p className="mt-1 text-xs text-slate-400">{verified.workspaceRole}</p></div>
          <p className="sm:col-span-2 break-all font-mono text-[10px] leading-5 text-slate-400">Organization: {verified.organizationId}<br />Workspace: {verified.workspaceId}</p>
        </div>
      ) : null}
    </section>
  );
}
