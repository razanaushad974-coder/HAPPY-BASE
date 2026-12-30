import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { AsyncEvidenceService } from "@/core/evidence/async-service";
import type { EvidenceSource, EvidenceType } from "@/core/evidence/types";
import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import { createAsyncHappyStateStore } from "@/core/state/async-factory";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 64 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const EVIDENCE_TYPES = new Set<EvidenceType>([
  "TEXT", "JSON", "FILE", "SCREENSHOT", "VIDEO", "AUDIO", "API_RESPONSE",
  "DATABASE_RESULT", "COMMAND_OUTPUT", "TEST_RESULT", "LOG", "HUMAN_CONFIRMATION",
]);
const EVIDENCE_SOURCES = new Set<EvidenceSource>([
  "EXECUTION", "FILE", "API", "BROWSER", "DATABASE", "COMMAND", "TEST", "HUMAN", "SYSTEM",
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

/**
 * Captures evidence only against an existing tenant-owned verification request.
 * The AsyncEvidenceService rechecks mission/task/execution binding in the same
 * persistence transaction; caller-supplied tenant identity is never trusted.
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
    const allowed = new Set([
      "organizationId", "workspaceId", "verificationRequestId", "missionId", "taskId",
      "executionRequestId", "type", "source", "title", "content", "uri", "checksum",
      "metadata", "isPrimary",
    ]);
    if (Object.keys(body).some((key) => !allowed.has(key))) return response(400, { status: "INVALID_REQUEST_FIELDS" });

    const organizationId = typeof body.organizationId === "string" ? body.organizationId.trim() : "";
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId)) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }
    if (!boundedString(body.verificationRequestId, 128) || !boundedString(body.missionId, 128) ||
        !boundedString(body.taskId, 128) || !boundedString(body.title, 500) ||
        !EVIDENCE_TYPES.has(body.type as EvidenceType) ||
        !EVIDENCE_SOURCES.has(body.source as EvidenceSource) ||
        (body.executionRequestId !== undefined && !boundedString(body.executionRequestId, 128)) ||
        (body.content !== undefined && !boundedString(body.content, 32_000)) ||
        (body.uri !== undefined && !boundedString(body.uri, 4_096)) ||
        (body.checksum !== undefined && !boundedString(body.checksum, 256)) ||
        (body.metadata !== undefined && (!body.metadata || typeof body.metadata !== "object" || Array.isArray(body.metadata))) ||
        (body.isPrimary !== undefined && typeof body.isPrimary !== "boolean") ||
        (body.content === undefined && body.uri === undefined)) {
      return response(400, { status: "INVALID_EVIDENCE_INPUT" });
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
    const evidence = await new AsyncEvidenceService(state).capture({
      verificationRequestId: body.verificationRequestId.trim(),
      missionId: body.missionId.trim(),
      taskId: body.taskId.trim(),
      ...(typeof body.executionRequestId === "string" ? { executionRequestId: body.executionRequestId.trim() } : {}),
      type: body.type as EvidenceType,
      source: body.source as EvidenceSource,
      title: body.title.trim(),
      ...(typeof body.content === "string" ? { content: body.content } : {}),
      ...(typeof body.uri === "string" ? { uri: body.uri } : {}),
      ...(typeof body.checksum === "string" ? { checksum: body.checksum } : {}),
      ...(body.metadata ? { metadata: body.metadata as Record<string, unknown> } : {}),
      ...(typeof body.isPrimary === "boolean" ? { isPrimary: body.isPrimary } : {}),
    });
    return response(201, { status: "EVIDENCE_CAPTURED", evidence });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("does not match") || message.includes("must exist")) {
      return response(409, { status: "EVIDENCE_BINDING_REJECTED" });
    }
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    return response(503, { status: "EVIDENCE_CAPTURE_NOT_YET_CONNECTED" });
  }
}
