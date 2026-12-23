import { NextResponse, type NextRequest } from "next/server";

import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";
import { hasFounderDashboardAccess } from "@/core/founder-os/access-policy";
import { buildFounderWorkspaceMetrics, type FounderReadModelRow } from "@/core/founder-os/workspace-read-model";
import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { AIProviderRegistry } from "@/core/ai/provider-registry";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 8 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

/**
 * Founder dashboard authority boundary.
 *
 * The caller supplies tenant selectors only. Supabase independently verifies
 * auth.uid() and active organization/workspace membership. Only the exact
 * FOUNDER organization role may receive founder-scoped information.
 *
 * This endpoint reports only records returned by the authenticated user's
 * RLS-filtered tenant read model. Worker dispatch, heartbeat and billing
 * telemetry remain unavailable until their own authoritative sources connect.
 */
export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });
    }

    // Enforce the body limit while streaming. Checking request.text() only
    // after buffering would still allow an oversized body to consume memory.
    const parsedBody = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (!parsedBody.ok) {
      return response(parsedBody.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsedBody.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    const body = parsedBody.value;
    if (typeof body !== "object" || body === null || Array.isArray(body)) {
      return response(400, { status: "INVALID_REQUEST" });
    }

    const record = body as Record<string, unknown>;
    const organizationId = typeof record.organizationId === "string" ? record.organizationId.trim() : "";
    const workspaceId = typeof record.workspaceId === "string" ? record.workspaceId.trim() : "";
    if (
      !UUID_PATTERN.test(organizationId) ||
      !UUID_PATTERN.test(workspaceId) ||
      Object.keys(record).some((key) => !["organizationId", "workspaceId"].includes(key))
    ) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }

    const supabase = await createClient();
    const tenant = await resolveSupabaseRequestTenantContext({
      async createForCurrentRequest() {
        return supabase as unknown as RequestScopedSupabaseClient;
      },
    }, { organizationId, workspaceId });

    if (tenant.status === "UNAUTHENTICATED") {
      return response(401, { status: "UNAUTHENTICATED" });
    }
    if (tenant.status === "TENANT_CONTEXT_UNAVAILABLE") {
      return response(503, { status: "TENANT_CONTEXT_NOT_YET_CONNECTED" });
    }
    if (tenant.status !== "AUTHENTICATED") {
      return response(403, { status: "TENANT_ACCESS_DENIED" });
    }
    if (!hasFounderDashboardAccess(tenant.context.organizationRole)) {
      return response(403, { status: "FOUNDER_ACCESS_REQUIRED" });
    }

    // Read through the current user's JWT-bound client. RLS is the authority;
    // explicit filters narrow the result to the verified tenant and principal.
    // No service-role client or global in-memory filtering is used.
    const { data, error } = await supabase
      .from("happy_tenant_records")
      .select("entity_type,record_id,data,updated_at")
      .eq("organization_id", tenant.context.organizationId)
      .eq("workspace_id", tenant.context.workspaceId)
      .eq("user_id", tenant.context.actor.userId)
      .order("updated_at", { ascending: false })
      .limit(501);

    if (error || !Array.isArray(data)) {
      return response(503, {
        status: "FOUNDER_READ_MODEL_NOT_YET_CONNECTED",
        runtime: {
          database: "TENANT_MEMBERSHIP_RPC_VERIFIED",
          durableMissionReadModel: "NOT_YET_CONNECTED",
        },
      });
    }
    if (data.length > 500) {
      return response(503, {
        status: "FOUNDER_READ_MODEL_LIMIT_EXCEEDED",
        readModelLimit: 500,
      });
    }

    const metrics = buildFounderWorkspaceMetrics(data as FounderReadModelRow[]);
    const aiProviders = new AIProviderRegistry();

    return response(200, {
      status: "FOUNDER_SCOPE_VERIFIED",
      identity: {
        userId: tenant.context.actor.userId,
        organizationId: tenant.context.organizationId,
        workspaceId: tenant.context.workspaceId,
        organizationRole: tenant.context.organizationRole,
        workspaceRole: tenant.context.workspaceRole,
      },
      runtime: {
        database: "TENANT_MEMBERSHIP_RPC_VERIFIED",
        durableMissionReadModel: "CONNECTED",
        workerDispatch: "NOT_YET_CONNECTED",
        workerHeartbeat: "NOT_YET_CONNECTED",
        tenantEvidenceRecords: "CONNECTED",
        providerReconciliationEvidence: "NOT_YET_CONNECTED",
        evidenceReadModel: "CONNECTED",
        verificationReadModel: "CONNECTED",
        approvalReadModel: "CONNECTED",
        billingTelemetry: "NOT_YET_CONNECTED",
        aiGeminiCredential: aiProviders.isConnected("GEMINI") ? "CONFIGURED" : "NOT_CONFIGURED",
        aiGroqCredential: aiProviders.isConnected("GROQ") ? "CONFIGURED" : "NOT_CONFIGURED",
        aiOpenAICredential: aiProviders.isConnected("OPENAI") ? "CONFIGURED" : "NOT_CONFIGURED",
        aiAnthropicCredential: aiProviders.isConnected("ANTHROPIC") ? "CONFIGURED" : "NOT_CONFIGURED",
      },
      metrics,
      metricsStatus: "AUTHORITATIVE_TENANT_READ_MODEL_VERIFIED",
      generatedAt: new Date().toISOString(),
    });
  } catch {
    return response(503, { status: "FOUNDER_DASHBOARD_NOT_YET_CONNECTED" });
  }
}
