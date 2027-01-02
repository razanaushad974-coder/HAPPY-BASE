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
 * Creates or retrieves the single FILE grant bound to an already founder-
 * approved execution request. The database derives the executor from auth.uid()
 * and recomputes the immutable operation digest from the persisted request.
 * This route never dispatches a file operation.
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
    if (!isRecord(body) || Object.keys(body).some((key) => key !== "ttlSeconds")) {
      return response(400, { status: "INVALID_FILE_GRANT_REQUEST" });
    }
    const ttlSeconds = body.ttlSeconds === undefined ? 900 : body.ttlSeconds;
    if (typeof ttlSeconds !== "number" || !Number.isInteger(ttlSeconds) ||
        ttlSeconds < 60 || ttlSeconds > 3600) {
      return response(400, { status: "INVALID_FILE_GRANT_TTL" });
    }

    const { requestId } = await context.params;
    if (!requestId || requestId.trim().length === 0 || requestId.length > 160) {
      return response(400, { status: "INVALID_REQUEST_ID" });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user?.id) return response(401, { status: "UNAUTHENTICATED" });

    const lifecycle = new SupabaseAuthenticatedFileMutationGrantLifecycleStore(
      supabase as unknown as SupabaseFileMutationGrantLifecycleRpcClient,
    );
    const grant = await lifecycle.createOrGetGrant(requestId, ttlSeconds);
    if (!grant) return response(503, { status: "FILE_GRANT_NOT_YET_CONNECTED" });

    return response(grant.status === "PENDING" ? 201 : 200, {
      status: grant.status,
      grantId: grant.grantId,
      requestId: grant.requestId,
      expiresAt: grant.expiresAt,
      operationDigest: grant.operationDigest,
      dispatch: "NOT_DISPATCHED",
    });
  } catch {
    return response(503, { status: "NOT_YET_CONNECTED" });
  }
}
