import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import {
  SupabaseDurableExecutionRequestCreator,
  SupabaseDurableExecutionRequestStore,
} from "@/core/tenant/supabase-named-executor-context-provider";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import type {
  SupabaseExecutionRequestCreateRpcClient,
  SupabaseExecutionRequestRpcClient,
} from "@/core/tenant/supabase-private-tenant-stores";
import type { ResolvedReference } from "@/core/context/types";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 64 * 1024;
const CAPABILITIES = [
  "CODE", "FILE", "API", "BROWSER", "SHELL", "DATABASE",
  "AI", "DEPLOYMENT", "PUBLISH", "AUTOMATION",
] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredText(value: unknown, maxLength: number): string | null {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maxLength
    ? value.trim()
    : null;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return isRecord(value) ? value : null;
}

/** Stable comparison prevents an idempotency-key replay from acknowledging a different payload. */
function canonicalJson(value: unknown): string | null {
  try {
    const normalize = (item: unknown): unknown => {
      if (item === null || typeof item === "string" || typeof item === "boolean") return item;
      if (typeof item === "number" && Number.isFinite(item)) return item;
      if (Array.isArray(item)) return item.map(normalize);
      if (isRecord(item)) {
        return Object.fromEntries(Object.keys(item).sort().map((key) => [key, normalize(item[key])]));
      }
      throw new TypeError("Non-JSON execution envelope value");
    };
    return JSON.stringify(normalize(value));
  } catch {
    return null;
  }
}

function validTargetReference(value: Record<string, unknown> | null): boolean {
  if (value === null) return true;
  return typeof value.token === "string" && value.token.length > 0 &&
    ["PROJECT", "MISSION", "TASK", "FILE", "DATABASE"].includes(String(value.entityType)) &&
    typeof value.entityId === "string" && value.entityId.length > 0 &&
    ["HIGH", "MEDIUM", "LOW", "UNKNOWN"].includes(String(value.confidence)) &&
    ["ACTIVE_CONTEXT", "PERSISTED_MEMORY"].includes(String(value.source));
}

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * Persists an authenticated execution intent only.
 * Every request is forced to HIGH risk / FOUNDER approval by the database RPC.
 * This route never dispatches work or marks a request approved.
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

    const idempotencyKey = requiredText(request.headers.get("idempotency-key"), 160);
    if (!idempotencyKey || !/^[A-Za-z0-9._:-]{8,160}$/.test(idempotencyKey)) {
      return response(400, { status: "IDEMPOTENCY_KEY_REQUIRED" });
    }

    const parsed = await readBoundedJsonRequest(request, MAX_BODY_BYTES);
    if (!parsed.ok) {
      return response(parsed.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsed.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    const body = parsed.value;
    if (!isRecord(body)) return response(400, { status: "INVALID_REQUEST" });

    const organizationId = requiredText(body.organizationId, 80);
    const workspaceId = requiredText(body.workspaceId, 80);
    const taskId = requiredText(body.taskId, 160);
    const missionId = requiredText(body.missionId, 160);
    const action = requiredText(body.action, 240);
    const capability = requiredText(body.capability, 32);
    const input = jsonObject(body.input);
    const targetReference = body.targetReference === undefined || body.targetReference === null
      ? null
      : jsonObject(body.targetReference);

    const uuidPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
    if (!organizationId || !workspaceId || !uuidPattern.test(organizationId) || !uuidPattern.test(workspaceId) ||
        !taskId || !missionId || !action ||
        !capability || !CAPABILITIES.includes(capability as typeof CAPABILITIES[number]) ||
        !input || !validTargetReference(targetReference) ||
        Object.keys(body).some((key) => ![
          "organizationId", "workspaceId", "taskId", "missionId", "action",
          "capability", "input", "targetReference",
        ].includes(key))) {
      return response(400, { status: "INVALID_REQUEST_ENVELOPE" });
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
    if (tenant.status !== "AUTHENTICATED") {
      return response(403, { status: "TENANT_ACCESS_DENIED" });
    }

    const proposedRequestId = crypto.randomUUID();
    const creator = new SupabaseDurableExecutionRequestCreator(
      supabase as unknown as SupabaseExecutionRequestCreateRpcClient,
    );
    const persistedRequestId = await creator.create({
      requestId: proposedRequestId,
      taskId,
      missionId,
      organizationId,
      workspaceId,
      capability: capability as typeof CAPABILITIES[number],
      action,
      input,
      targetReference: targetReference as unknown as ResolvedReference | undefined,
      idempotencyKey,
    });
    if (!persistedRequestId) {
      return response(503, { status: "PERSISTENCE_UNVERIFIED" });
    }

    const durableStore = new SupabaseDurableExecutionRequestStore(
      supabase as unknown as SupabaseExecutionRequestRpcClient,
    );
    const persistedRecord = await durableStore.getByRequestId(persistedRequestId);
    if (!persistedRecord) {
      return response(503, { status: "PERSISTENCE_UNVERIFIED" });
    }
    const persisted = {
      request_id: persistedRecord.requestId,
      requester_user_id: persistedRecord.requesterUserId,
      executor_user_id: persistedRecord.executorUserId,
      organization_id: persistedRecord.organizationId,
      workspace_id: persistedRecord.workspaceId,
      task_id: persistedRecord.taskId,
      mission_id: persistedRecord.missionId,
      capability: persistedRecord.executionRequest.capability,
      action: persistedRecord.executionRequest.action,
      input: persistedRecord.executionRequest.input,
      requires_approval: persistedRecord.executionRequest.requiresApproval,
      risk: persistedRecord.executionRequest.risk,
      required_approval_role: persistedRecord.requiredApprovalRole,
      approval_status: persistedRecord.approvalStatus,
      status: persistedRecord.status,
      input_digest: persistedRecord.inputDigest,
    };
    if (persisted.requester_user_id !== tenant.context.actor.userId ||
        persisted.executor_user_id !== tenant.context.actor.userId ||
        persisted.organization_id !== organizationId ||
        persisted.workspace_id !== workspaceId ||
        persisted.task_id !== taskId ||
        persisted.mission_id !== missionId ||
        persisted.capability !== capability ||
        persisted.action !== action ||
        canonicalJson(persisted.input) === null ||
        canonicalJson(persisted.input) !== canonicalJson(input) ||
        canonicalJson(persistedRecord.executionRequest.targetReference ?? null) !== canonicalJson(targetReference ?? null) ||
        persisted.requires_approval !== true ||
        persisted.risk !== "HIGH" ||
        persisted.required_approval_role !== "FOUNDER" ||
        !/^[0-9a-f]{64}$/.test(persisted.input_digest)) {
      return response(503, { status: "PERSISTENCE_UNVERIFIED" });
    }

    const lifecycleIsConsistent =
      (persisted.approval_status === "PENDING" && persisted.status === "WAITING_APPROVAL") ||
      (persisted.approval_status === "APPROVED" && persisted.status === "READY") ||
      (persisted.approval_status === "REJECTED" && persisted.status === "CANCELLED");
    if (!lifecycleIsConsistent) {
      return response(503, { status: "PERSISTENCE_UNVERIFIED" });
    }

    return response(persisted.status === "WAITING_APPROVAL" ? 202 : 200, {
      status: persisted.status,
      approvalStatus: persisted.approval_status,
      requestId: persisted.request_id,
      risk: "HIGH",
      requiredApprovalRole: "FOUNDER",
      dispatch: "NOT_DISPATCHED",
    });
  } catch {
    return response(503, { status: "NOT_YET_CONNECTED" });
  }
}
