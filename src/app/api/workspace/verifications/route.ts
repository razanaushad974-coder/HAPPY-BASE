import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import { createAsyncHappyStateStore } from "@/core/state/async-factory";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";
import { AsyncVerificationService } from "@/core/verification/async-service";
import { MissionOrchestrator } from "@/core/mission/orchestrator";
import type { VerificationRequest } from "@/core/verification/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;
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
 * Runs verification only for a previously registered, tenant-owned request.
 * The service checks every evidence record against the request's immutable
 * mission/task/execution binding. No caller-supplied criterion decisions or
 * PASS status are accepted. Without a trusted evaluator the result is PARTIAL.
 */
export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });
    }
    const parsed = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (!parsed.ok) return response(parsed.reason === "TOO_LARGE" ? 413 : 400, {
      status: parsed.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
    });
    if (!parsed.value || typeof parsed.value !== "object" || Array.isArray(parsed.value)) {
      return response(400, { status: "INVALID_REQUEST" });
    }
    const body = parsed.value as Record<string, unknown>;
    const allowed = new Set(["organizationId", "workspaceId", "verificationRequestId", "evidenceIds"]);
    if (Object.keys(body).some((key) => !allowed.has(key))) return response(400, { status: "INVALID_REQUEST_FIELDS" });

    const organizationId = typeof body.organizationId === "string" ? body.organizationId.trim() : "";
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId)) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }
    if (typeof body.verificationRequestId !== "string" ||
        !body.verificationRequestId.trim() || body.verificationRequestId.length > 128 ||
        !Array.isArray(body.evidenceIds) || body.evidenceIds.length > 100 ||
        body.evidenceIds.some((id) => typeof id !== "string" || !id.trim() || id.length > 128) ||
        new Set(body.evidenceIds as string[]).size !== body.evidenceIds.length) {
      return response(400, { status: "INVALID_VERIFICATION_INPUT" });
    }

    const supabase = await createClient();
    const tenant = await resolveSupabaseRequestTenantContext(
      { async createForCurrentRequest() { return supabase as unknown as RequestScopedSupabaseClient; } },
      { organizationId, workspaceId },
    );
    if (tenant.status === "UNAUTHENTICATED") return response(401, { status: "UNAUTHENTICATED" });
    if (tenant.status === "TENANT_CONTEXT_UNAVAILABLE") return response(503, { status: "TENANT_CONTEXT_NOT_YET_CONNECTED" });
    if (tenant.status !== "AUTHENTICATED") return response(403, { status: "TENANT_ACCESS_DENIED" });

    const scope = {
      organizationId: tenant.context.organizationId,
      workspaceId: tenant.context.workspaceId,
      userId: tenant.context.actor.userId,
    };
    const adapter = new SupabaseTenantPersistenceAdapter(supabase as unknown as SupabaseTenantPersistenceClient);
    const state = createAsyncHappyStateStore(adapter, scope.organizationId, scope.workspaceId, scope.userId);
    const verificationRequestId = body.verificationRequestId.trim();
    const result = await new AsyncVerificationService(state).verify(
      verificationRequestId,
      body.evidenceIds as string[],
    );
    const completionAuthorized = result.status === "PASSED" && result.confidence === "HIGH";
    let completion: "NOT_AUTHORIZED" | "COMPLETED" | "PENDING_TRANSITION" = "NOT_AUTHORIZED";
    if (completionAuthorized) {
      const registered = await state.verificationRequest<VerificationRequest>().get(verificationRequestId);
      if (registered && registered.id === verificationRequestId &&
          registered.data.id === verificationRequestId) {
        try {
          await new MissionOrchestrator().transitionTaskDurable({
            scope,
            persistence: adapter,
            missionId: registered.data.missionId,
            taskId: registered.data.taskId,
            status: "COMPLETED",
            verificationRequestId,
          });
          completion = "COMPLETED";
        } catch {
          // Verification remains durably recorded. Completion is not claimed
          // unless the independent mission/task transaction actually commits.
          completion = "PENDING_TRANSITION";
        }
      } else {
        completion = "PENDING_TRANSITION";
      }
    }
    return response(200, {
      status: "VERIFICATION_RECORDED",
      verification: result,
      completionAuthorized,
      completion,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("not registered") || message.includes("identity does not match")) {
      return response(404, { status: "VERIFICATION_REQUEST_NOT_FOUND" });
    }
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    return response(503, { status: "VERIFICATION_NOT_YET_CONNECTED" });
  }
}
