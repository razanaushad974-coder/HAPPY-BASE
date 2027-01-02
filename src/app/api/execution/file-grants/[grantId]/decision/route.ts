import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import {
  SupabaseAuthenticatedFileMutationGrantLifecycleStore,
  type SupabaseFileMutationGrantLifecycleRpcClient,
} from "@/core/tenant/supabase-private-tenant-stores";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

/**
 * Founder decision endpoint for a persisted FILE grant. PostgreSQL derives
 * the actor from auth.uid(), verifies active FOUNDER membership, prevents
 * self-approval, and appends immutable decision evidence.
 */
export async function POST(
  request: NextRequest,
  context: { params: Promise<{ grantId: string }> },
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
    if (!isRecord(body) ||
        (body.decision !== "APPROVED" && body.decision !== "REJECTED") ||
        typeof body.reason !== "string" || !body.reason.trim() || body.reason.length > 1000 ||
        Object.keys(body).some((key) => !["decision", "reason"].includes(key))) {
      return response(400, { status: "INVALID_FILE_GRANT_DECISION" });
    }

    const { grantId } = await context.params;
    if (!grantId || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(grantId)) {
      return response(400, { status: "INVALID_GRANT_ID" });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user?.id) return response(401, { status: "UNAUTHENTICATED" });

    const lifecycle = new SupabaseAuthenticatedFileMutationGrantLifecycleStore(
      supabase as unknown as SupabaseFileMutationGrantLifecycleRpcClient,
    );
    const decided = await lifecycle.decideGrant(grantId, body.decision, body.reason.trim());
    if (!decided) return response(403, { status: "FILE_GRANT_DECISION_DENIED_OR_NOT_PENDING" });

    return response(200, {
      status: body.decision,
      grantId,
      dispatch: "NOT_DISPATCHED",
    });
  } catch {
    return response(503, { status: "NOT_YET_CONNECTED" });
  }
}
