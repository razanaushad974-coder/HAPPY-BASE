import { NextResponse, type NextRequest } from "next/server";

import {
  SupabaseAuthenticatedFileMutationGrantLifecycleStore,
  type SupabaseFileMutationGrantLifecycleRpcClient,
} from "@/core/tenant/supabase-private-tenant-stores";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

function response(status: number, payload: Record<string, unknown>) {
  return NextResponse.json(payload, {
    status,
    headers: { "Cache-Control": "private, no-store" },
  });
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/** Founder-only pending FILE grant inbox; PostgreSQL enforces tenant and role scope. */
export async function GET(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    const url = new URL(request.url);
    const organizationId = url.searchParams.get("organizationId") ?? "";
    const workspaceId = url.searchParams.get("workspaceId") ?? "";
    const rawLimit = url.searchParams.get("limit");
    const limit = rawLimit === null ? 50 : Number(rawLimit);
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId) ||
        !Number.isInteger(limit) || limit < 1 || limit > 100) {
      return response(400, { status: "INVALID_TENANT_SCOPE_OR_LIMIT" });
    }

    const supabase = await createClient();
    const { data, error } = await supabase.auth.getUser();
    if (error || !data.user?.id) return response(401, { status: "UNAUTHENTICATED" });

    const lifecycle = new SupabaseAuthenticatedFileMutationGrantLifecycleStore(
      supabase as unknown as SupabaseFileMutationGrantLifecycleRpcClient,
    );
    const grants = await lifecycle.listPendingGrants(organizationId, workspaceId, limit);
    if (grants === null) return response(503, { status: "FILE_GRANT_INBOX_NOT_YET_CONNECTED" });
    return response(200, { status: "READY", grants });
  } catch {
    return response(503, { status: "NOT_YET_CONNECTED" });
  }
}
