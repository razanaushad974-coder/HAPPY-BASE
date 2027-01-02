import { NextResponse, type NextRequest } from "next/server";

import { hasFounderDashboardAccess } from "@/core/founder-os/access-policy";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" },
  });
}

/** Read-only execution approval inbox. PostgreSQL derives the founder identity and scope. */
export async function GET(request: NextRequest) {
  try {
    const organizationId = request.nextUrl.searchParams.get("organizationId")?.trim() ?? "";
    const workspaceId = request.nextUrl.searchParams.get("workspaceId")?.trim() ?? "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId) ||
        [...request.nextUrl.searchParams.keys()].some((key) => !["organizationId", "workspaceId"].includes(key))) {
      return response(400, { status: "INVALID_TENANT_SCOPE" });
    }

    const supabase = await createClient();
    const tenant = await resolveSupabaseRequestTenantContext({
      async createForCurrentRequest() {
        return supabase as unknown as RequestScopedSupabaseClient;
      },
    }, { organizationId, workspaceId });

    if (tenant.status === "UNAUTHENTICATED") return response(401, { status: "UNAUTHENTICATED" });
    if (tenant.status !== "AUTHENTICATED") return response(403, { status: "TENANT_ACCESS_DENIED" });
    if (!hasFounderDashboardAccess(tenant.context.organizationRole)) {
      return response(403, { status: "FOUNDER_ACCESS_REQUIRED" });
    }

    const rpc = supabase as unknown as {
      rpc(name: string, args: Record<string, unknown>): Promise<{
        data: unknown;
        error: unknown;
      }>;
    };
    const result = await rpc.rpc("list_authenticated_pending_execution_requests", {
      p_organization_id: tenant.context.organizationId,
      p_workspace_id: tenant.context.workspaceId,
      p_limit: 50,
    });
    if (result.error || !Array.isArray(result.data)) {
      return response(503, { status: "EXECUTION_REQUEST_INBOX_NOT_DEPLOYED" });
    }

    const requests = result.data.filter((item): item is Record<string, unknown> =>
      typeof item === "object" && item !== null && !Array.isArray(item)
    ).map((item) => ({
      requestId: item.request_id,
      taskId: item.task_id,
      missionId: item.mission_id,
      requesterUserId: item.requester_user_id,
      capability: item.capability,
      action: item.action,
      risk: item.risk,
      targetReference: item.target_reference,
      createdAt: item.created_at,
    }));
    return response(200, { status: "READY", requests, count: requests.length, limit: 50 });
  } catch {
    return response(503, { status: "EXECUTION_REQUEST_INBOX_UNAVAILABLE" });
  }
}
