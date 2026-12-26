import { NextResponse, type NextRequest } from "next/server";

import {
  SupabaseDurableExecutionRequestStore,
} from "@/core/tenant/supabase-named-executor-context-provider";
import type {
  SupabaseExecutionRequestRpcClient,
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
