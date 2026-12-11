import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { AsyncPersistentMemoryService } from "@/core/memory/async-persistent-service";
import type { CreateMemoryInput, MemoryQuery } from "@/core/memory/types";
import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 32 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MEMORY_TYPES = ["FACT", "PREFERENCE", "EPISODIC", "PROJECT", "MISSION", "TASK", "DECISION", "INSTRUCTION"] as const;
const MEMORY_SCOPES = ["USER", "WORKSPACE", "PROJECT", "MISSION", "TASK", "SESSION"] as const;
const CONFIDENCE = ["HIGH", "MEDIUM", "LOW"] as const;
type Action = "remember" | "search" | "recall" | "update" | "forget";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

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

function text(value: unknown, max = 2000): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= max
    ? value.trim()
    : null;
}

/**
 * Durable memory API. Supabase verifies auth.uid() and active membership;
 * storage uses tenant predicates and database CAS RPCs. This route never
 * dispatches work and never silently falls back to local JSON or memory.
 */
export async function POST(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin ||
        request.headers.get("sec-fetch-site") === "cross-site") {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });
    }

    const parsed = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
      return response(parsed.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsed.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    if (!isRecord(parsed.value)) return response(400, { status: "INVALID_REQUEST" });
    const body = parsed.value;
    const allowedKeys = [
      "organizationId", "workspaceId", "action", "memory", "query", "id", "patch",
    ];
    if (Object.keys(body).some((key) => !allowedKeys.includes(key))) {
      return response(400, { status: "INVALID_REQUEST_FIELDS" });
    }

    const organizationId = text(body.organizationId, 80);
    const workspaceId = text(body.workspaceId, 80);
    const action = text(body.action, 16) as Action | null;
    if (!organizationId || !workspaceId || !UUID_PATTERN.test(organizationId) ||
        !UUID_PATTERN.test(workspaceId) ||
        !action || !["remember", "search", "recall", "update", "forget"].includes(action)) {
      return response(400, { status: "INVALID_MEMORY_REQUEST" });
    }

    const supabase = await createClient();
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) return response(401, { status: "UNAUTHENTICATED" });

    const tenant = await resolveSupabaseRequestTenantContext(
      { async createForCurrentRequest() { return supabase as unknown as RequestScopedSupabaseClient; } },
      { organizationId, workspaceId },
    );
    if (tenant.status === "UNAUTHENTICATED") return response(401, { status: "UNAUTHENTICATED" });
    if (tenant.status === "TENANT_CONTEXT_UNAVAILABLE") return response(503, { status: "TENANT_CONTEXT_NOT_YET_CONNECTED" });
    if (tenant.status !== "AUTHENTICATED" || tenant.context.actor.userId !== authData.user.id) {
      return response(403, { status: "TENANT_ACCESS_DENIED" });
    }

    const scope = {
      organizationId: tenant.context.organizationId,
      workspaceId: tenant.context.workspaceId,
      userId: tenant.context.actor.userId,
    };
    const adapter = new SupabaseTenantPersistenceAdapter(
      supabase as unknown as SupabaseTenantPersistenceClient,
    );
    const memory = new AsyncPersistentMemoryService(scope, adapter);

    switch (action) {
      case "remember": {
        if (!isRecord(body.memory)) return response(400, { status: "MEMORY_PAYLOAD_REQUIRED" });
        const input = body.memory;
        const type = input.type;
        const memoryScope = input.scope;
        const key = text(input.key, 160);
        const value = text(input.value, 8000);
        const source = text(input.source, 160);
        const confidence = input.confidence;
        const expiresAt = input.expiresAt;
        if (!MEMORY_TYPES.includes(type as typeof MEMORY_TYPES[number]) ||
            !MEMORY_SCOPES.includes(memoryScope as typeof MEMORY_SCOPES[number]) ||
            !key || !value || !source ||
            (confidence !== undefined && !CONFIDENCE.includes(confidence as typeof CONFIDENCE[number])) ||
            (expiresAt !== undefined && (typeof expiresAt !== "string" || !Number.isFinite(Date.parse(expiresAt)))) ||
            Object.keys(input).some((keyName) => ![
              "type", "scope", "key", "value", "source", "confidence", "expiresAt",
              "projectId", "missionId", "taskId",
            ].includes(keyName))) {
          return response(400, { status: "INVALID_MEMORY_PAYLOAD" });
        }
        const created = await memory.remember({
          type: type as CreateMemoryInput["type"],
          scope: memoryScope as CreateMemoryInput["scope"],
          key, value, source,
          confidence: confidence as CreateMemoryInput["confidence"],
          expiresAt: expiresAt as string | undefined,
          projectId: text(input.projectId, 160) ?? undefined,
          missionId: text(input.missionId, 160) ?? undefined,
          taskId: text(input.taskId, 160) ?? undefined,
        });
        return response(201, { status: "MEMORY_PERSISTED", memory: created });
      }
      case "search": {
        const query = isRecord(body.query) ? body.query : {};
        const searchQuery: MemoryQuery = {
          text: text(query.text, 500) ?? undefined,
          key: text(query.key, 160) ?? undefined,
          type: MEMORY_TYPES.includes(query.type as typeof MEMORY_TYPES[number]) ? query.type as MemoryQuery["type"] : undefined,
          scope: MEMORY_SCOPES.includes(query.scope as typeof MEMORY_SCOPES[number]) ? query.scope as MemoryQuery["scope"] : undefined,
          projectId: text(query.projectId, 160) ?? undefined,
          missionId: text(query.missionId, 160) ?? undefined,
          taskId: text(query.taskId, 160) ?? undefined,
          limit: typeof query.limit === "number" && Number.isInteger(query.limit)
            ? Math.min(100, Math.max(1, query.limit))
            : 50,
        };
        const results = await memory.search(searchQuery);
        return response(200, { status: "MEMORY_SEARCH_COMPLETE", memories: results, count: results.length });
      }
      case "recall": {
        const id = text(body.id, 160);
        if (!id) return response(400, { status: "MEMORY_ID_REQUIRED" });
        const result = await memory.recall(id);
        return result ? response(200, { status: "MEMORY_FOUND", memory: result }) : response(404, { status: "MEMORY_NOT_FOUND" });
      }
      case "update": {
        const id = text(body.id, 160);
        if (!id || !isRecord(body.patch)) return response(400, { status: "MEMORY_UPDATE_INVALID" });
        const patch = body.patch;
        if (Object.keys(patch).some((key) => !["value", "confidence", "expiresAt"].includes(key)) ||
            (patch.value !== undefined && !text(patch.value, 8000)) ||
            (patch.confidence !== undefined && !CONFIDENCE.includes(patch.confidence as typeof CONFIDENCE[number])) ||
            (patch.expiresAt !== undefined && patch.expiresAt !== null &&
              (typeof patch.expiresAt !== "string" || !Number.isFinite(Date.parse(patch.expiresAt))))) {
          return response(400, { status: "MEMORY_UPDATE_INVALID" });
        }
        const updated = await memory.update(id, {
          value: patch.value as string | undefined,
          confidence: patch.confidence as CreateMemoryInput["confidence"],
          expiresAt: patch.expiresAt === null ? undefined : patch.expiresAt as string | undefined,
        });
        return response(200, { status: "MEMORY_UPDATED", memory: updated });
      }
      case "forget": {
        const id = text(body.id, 160);
        if (!id) return response(400, { status: "MEMORY_ID_REQUIRED" });
        const deleted = await memory.forget(id);
        return response(deleted ? 200 : 404, { status: deleted ? "MEMORY_FORGOTTEN" : "MEMORY_NOT_FOUND" });
      }
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("VERSION_CONFLICT")) return response(409, { status: "MEMORY_VERSION_CONFLICT" });
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    return response(503, { status: "DURABLE_MEMORY_NOT_YET_CONNECTED" });
  }
}
