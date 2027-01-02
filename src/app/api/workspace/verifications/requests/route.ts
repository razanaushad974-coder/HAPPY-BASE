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
import type { VerificationCriterion, VerificationMethod } from "@/core/verification/types";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 32 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const METHODS = new Set<VerificationMethod>([
  "ASSERTION", "FILE", "API", "BROWSER", "DATABASE", "COMMAND", "SCREENSHOT",
  "LOG", "TEST", "HUMAN_APPROVAL", "MULTI_SOURCE",
]);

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

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum;
}

/** Registers a tenant-owned verification request; it cannot declare a result or pass criteria. */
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
    const allowed = new Set([
      "organizationId", "workspaceId", "missionId", "taskId", "executionRequestId",
      "description", "criteria", "preferredMethods", "requiresEvidence",
    ]);
    if (Object.keys(body).some((key) => !allowed.has(key))) return response(400, { status: "INVALID_REQUEST_FIELDS" });

    const organizationId = typeof body.organizationId === "string" ? body.organizationId.trim() : "";
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId)) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }
    if (!boundedString(body.missionId, 128) || !boundedString(body.taskId, 128) ||
        !boundedString(body.description, 2_000) ||
        (body.executionRequestId !== undefined && !boundedString(body.executionRequestId, 128)) ||
        !Array.isArray(body.criteria) || body.criteria.length < 1 || body.criteria.length > 100 ||
        !Array.isArray(body.preferredMethods) || body.preferredMethods.length < 1 ||
        body.preferredMethods.length > 11 ||
        body.preferredMethods.some((method) => !METHODS.has(method as VerificationMethod)) ||
        new Set(body.preferredMethods as string[]).size !== body.preferredMethods.length ||
        typeof body.requiresEvidence !== "boolean") {
      return response(400, { status: "INVALID_VERIFICATION_REQUEST" });
    }

    const criteria: VerificationCriterion[] = [];
    for (const item of body.criteria) {
      if (!item || typeof item !== "object" || Array.isArray(item)) {
        return response(400, { status: "INVALID_VERIFICATION_CRITERIA" });
      }
      const criterion = item as Record<string, unknown>;
      if (Object.keys(criterion).some((key) => !["id", "description", "expected", "required"].includes(key)) ||
          !boundedString(criterion.id, 128) || !boundedString(criterion.description, 1_000) ||
          !boundedString(criterion.expected, 1_000) || typeof criterion.required !== "boolean") {
        return response(400, { status: "INVALID_VERIFICATION_CRITERIA" });
      }
      criteria.push({
        id: criterion.id.trim(),
        description: criterion.description.trim(),
        expected: criterion.expected.trim(),
        required: criterion.required,
      });
    }
    if (new Set(criteria.map((criterion) => criterion.id)).size !== criteria.length ||
        !criteria.some((criterion) => criterion.required)) {
      return response(400, { status: "INVALID_VERIFICATION_CRITERIA" });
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
    const verificationRequest = await new AsyncVerificationService(state).registerRequest({
      id: crypto.randomUUID(),
      missionId: body.missionId.trim(),
      taskId: body.taskId.trim(),
      ...(typeof body.executionRequestId === "string" ? { executionRequestId: body.executionRequestId.trim() } : {}),
      description: body.description.trim(),
      criteria,
      preferredMethods: body.preferredMethods as VerificationMethod[],
      requiresEvidence: body.requiresEvidence,
      createdAt: new Date().toISOString(),
    });
    return response(201, { status: "VERIFICATION_REQUEST_REGISTERED", verificationRequest });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("must exist") || message.includes("does not belong") || message.includes("does not match")) {
      return response(409, { status: "VERIFICATION_BINDING_REJECTED" });
    }
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    return response(503, { status: "VERIFICATION_REQUEST_NOT_YET_CONNECTED" });
  }
}
