import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";

import {
  SupabaseDurableExecutionRequestStore,
  SupabaseExecutionRequestApprovalDecisionStore,
} from "@/core/tenant/supabase-named-executor-context-provider";
import type {
  SupabaseExecutionRequestRpcClient,
  SupabaseExecutionRequestDecisionRpcClient,
} from "@/core/tenant/supabase-private-tenant-stores";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store, max-age=0", Vary: "Cookie" },
  });
}

/** Executor-only read of a durable request lifecycle; never returns execution input. */
export async function GET(
  _request: NextRequest,
  context: { params: Promise<{ requestId: string }> },
) {
  try {
    const { requestId } = await context.params;
    if (typeof requestId !== "string" || !requestId.trim() || requestId.length > 160) {
      return response(400, { status: "INVALID_REQUEST_ID" });
    }
    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user?.id) return response(401, { status: "UNAUTHENTICATED" });

    const store = new SupabaseDurableExecutionRequestStore(
      supabase as unknown as SupabaseExecutionRequestRpcClient,
    );
    const record = await store.getByRequestId(requestId);
    if (!record || record.executorUserId !== data.user.id) {
      return response(404, { status: "REQUEST_NOT_FOUND_OR_NOT_EXECUTOR" });
    }
    return response(200, {
      status: "READY",
      request: {
        requestId: record.requestId,
        missionId: record.missionId,
        taskId: record.taskId,
        capability: record.executionRequest.capability,
        action: record.executionRequest.action,
        approvalStatus: record.approvalStatus,
        executionStatus: record.status,
        risk: record.executionRequest.risk,
        requiresApproval: record.executionRequest.requiresApproval,
        targetReference: record.executionRequest.targetReference ?? null,
      },
    });
  } catch {
    return response(503, { status: "EXECUTION_REQUEST_STATUS_UNAVAILABLE" });
  }
}

/**
 * Authenticated founder decision for this execution request. PostgreSQL
 * independently derives auth.uid(), verifies founder scope, distinct
 * requester/approver identity and pending state. A decision never dispatches.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ requestId: string }> },
) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });
    }
    const parsed = await readBoundedJsonRequest(request, 8 * 1024);
    if (!parsed.ok) {
      return response(parsed.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsed.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    const body = parsed.value;
    if (!body || typeof body !== "object" || Array.isArray(body) ||
        !("decision" in body) || (body.decision !== "APPROVED" && body.decision !== "REJECTED") ||
        !("reason" in body) || typeof body.reason !== "string" ||
        !body.reason.trim() || body.reason.length > 1000 ||
        Object.keys(body).some((key) => !["decision", "reason"].includes(key))) {
      return response(400, { status: "INVALID_EXECUTION_REQUEST_DECISION" });
    }

    const { requestId } = await context.params;
    if (typeof requestId !== "string" ||
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(requestId)) {
      return response(400, { status: "INVALID_REQUEST_ID" });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user?.id) return response(401, { status: "UNAUTHENTICATED" });

    const decisions = new SupabaseExecutionRequestApprovalDecisionStore(
      supabase as unknown as SupabaseExecutionRequestDecisionRpcClient,
    );
    const decided = await decisions.decide(requestId, body.decision, body.reason.trim());
    if (!decided) {
      return response(403, { status: "APPROVAL_DENIED_OR_REQUEST_NOT_PENDING" });
    }
    return response(200, { status: body.decision, requestId, dispatch: "NOT_DISPATCHED" });
  } catch {
    return response(503, { status: "EXECUTION_REQUEST_DECISION_UNAVAILABLE" });
  }
}
