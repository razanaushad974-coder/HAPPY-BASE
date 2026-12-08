import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 4 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type BootstrapRow = {
  organization_id: string;
  workspace_id: string;
  organization_role: string;
  workspace_role: string;
  organization_name: string;
  workspace_name: string;
  created: boolean;
};

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: {
      "Cache-Control": "private, no-store, max-age=0",
      Vary: "Cookie",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function parseBootstrapRow(value: unknown): BootstrapRow | null {
  const row = Array.isArray(value) ? value[0] : value;
  if (!row || typeof row !== "object" || Array.isArray(row)) return null;
  const record = row as Record<string, unknown>;
  if (
    typeof record.organization_id !== "string" ||
    typeof record.workspace_id !== "string" ||
    typeof record.organization_role !== "string" ||
    typeof record.workspace_role !== "string" ||
    typeof record.organization_name !== "string" ||
    typeof record.workspace_name !== "string" ||
    typeof record.created !== "boolean" ||
    !UUID_PATTERN.test(record.organization_id) ||
    !UUID_PATTERN.test(record.workspace_id) ||
    !record.organization_role.trim() ||
    !record.workspace_role.trim() ||
    record.organization_name.trim().length < 2 ||
    record.workspace_name.trim().length < 2
  ) return null;

  return {
    organization_id: record.organization_id.toLowerCase(),
    workspace_id: record.workspace_id.toLowerCase(),
    organization_role: record.organization_role.trim(),
    workspace_role: record.workspace_role.trim(),
    organization_name: record.organization_name.trim(),
    workspace_name: record.workspace_name.trim(),
    created: record.created,
  };
}

/**
 * Creates the caller's first canonical organization/workspace or returns
 * their existing active scope. The SQL RPC derives auth.uid(); the browser
 * never supplies user IDs, organization IDs, or workspace IDs.
 */
export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin ||
        request.headers.get("sec-fetch-site") === "cross-site") {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (
      request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
      "application/json"
    ) return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });

    const parsed = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
      return response(parsed.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsed.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    if (typeof parsed.value !== "object" || parsed.value === null || Array.isArray(parsed.value)) {
      return response(400, { status: "INVALID_REQUEST" });
    }

    const body = parsed.value as Record<string, unknown>;
    const organizationName = typeof body.organizationName === "string" ? body.organizationName.trim() : "";
    const workspaceName = typeof body.workspaceName === "string" ? body.workspaceName.trim() : "";
    const openExisting = organizationName.length === 0 && workspaceName.length === 0;
    const invalidName = (value: string) =>
      value.length < 2 || value.length > 120 || /[\u0000-\u001f\u007f]/.test(value);
    if (
      Object.keys(body).some((key) => !["organizationName", "workspaceName"].includes(key)) ||
      (!openExisting && (invalidName(organizationName) || invalidName(workspaceName)))
    ) return response(400, { status: "TENANT_BOOTSTRAP_NAME_INVALID" });

    const supabase = await createClient();
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) return response(401, { status: "UNAUTHENTICATED" });

    const bootstrapClient = supabase as unknown as {
      rpc(name: string, args: Record<string, unknown>): Promise<{ data: unknown; error: { code?: string } | null }>;
    };
    const { data, error } = await bootstrapClient.rpc("happy_bootstrap_first_tenant", {
      p_organization_name: openExisting ? null : organizationName,
      p_workspace_name: openExisting ? null : workspaceName,
    });
    if (error) {
      if (error.code === "42501") {
        return response(403, { status: "TENANT_BOOTSTRAP_NOT_ALLOWED" });
      }
      if (error.code === "22023") {
        return response(400, { status: "TENANT_BOOTSTRAP_NAME_INVALID" });
      }
      return response(503, { status: "TENANT_BOOTSTRAP_NOT_YET_CONNECTED" });
    }

    const row = parseBootstrapRow(data);
    if (!row) return response(503, { status: "TENANT_BOOTSTRAP_INVALID_RESPONSE" });

    const tenant = await resolveSupabaseRequestTenantContext(
      { async createForCurrentRequest() { return supabase as unknown as RequestScopedSupabaseClient; } },
      { organizationId: row.organization_id, workspaceId: row.workspace_id },
    );
    if (tenant.status === "UNAUTHENTICATED") return response(401, { status: "UNAUTHENTICATED" });
    if (tenant.status === "TENANT_CONTEXT_UNAVAILABLE") return response(503, { status: "TENANT_CONTEXT_NOT_YET_CONNECTED" });
    if (tenant.status !== "AUTHENTICATED") return response(403, { status: "TENANT_ACCESS_DENIED" });

    return response(200, {
      status: row.created ? "TENANT_BOOTSTRAPPED" : "TENANT_CONTEXT_VERIFIED",
      created: row.created,
      tenant: {
        userId: tenant.context.actor.userId,
        organizationId: tenant.context.organizationId,
        workspaceId: tenant.context.workspaceId,
        organizationRole: tenant.context.organizationRole,
        workspaceRole: tenant.context.workspaceRole,
        organizationName: row.organization_name,
        workspaceName: row.workspace_name,
      },
      authority: "SUPABASE_AUTH_UID_AND_ACTIVE_MEMBERSHIP",
    });
  } catch {
    return response(503, { status: "TENANT_BOOTSTRAP_UNAVAILABLE" });
  }
}
