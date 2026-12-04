import { NextResponse, type NextRequest } from "next/server";

import { createClient } from "@/lib/supabase/server";
import { parseFounderTenantOptions } from "@/core/founder-os/founder-tenant-options";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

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
 * Lists only active FOUNDER scopes returned by the auth.uid()-bound RPC.
 * The browser never supplies a user ID or receives arbitrary memberships.
 */
export async function GET(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (origin && origin !== new URL(request.url).origin) {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (request.headers.get("sec-fetch-site") === "cross-site") {
      return response(403, { status: "CROSS_SITE_REQUEST_DENIED" });
    }

    const supabase = await createClient();
    const { data: authData, error: authError } = await supabase.auth.getUser();
    if (authError || !authData.user) {
      return response(401, { status: "UNAUTHENTICATED" });
    }

    // The generated client schema may not yet include this draft RPC. Keep
    // the dynamic boundary narrow; its SQL derives the principal from auth.uid().
    const discoveryClient = supabase as unknown as {
      rpc(name: string): Promise<{ data: unknown; error: unknown }>;
    };
    const { data, error } = await discoveryClient.rpc("list_authenticated_founder_tenants");
    if (error) {
      return response(503, { status: "FOUNDER_TENANT_DISCOVERY_NOT_YET_CONNECTED" });
    }

    const options = parseFounderTenantOptions(data);
    if (!options) {
      return response(503, { status: "FOUNDER_TENANT_DISCOVERY_INVALID_RESPONSE" });
    }
    if (options.length === 100) {
      return response(503, { status: "FOUNDER_TENANT_DISCOVERY_LIMIT_EXCEEDED", limit: 100 });
    }

    return response(200, { status: "FOUNDER_TENANTS_DISCOVERED", tenants: options });
  } catch {
    return response(503, { status: "FOUNDER_TENANT_DISCOVERY_UNAVAILABLE" });
  }
}
