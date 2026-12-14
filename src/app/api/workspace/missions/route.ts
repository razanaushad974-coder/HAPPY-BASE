import { NextResponse, type NextRequest } from "next/server";

import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { Mission, MissionTask } from "@/core/mission/types";
import { TaskGraphEngine } from "@/core/mission/task-graph";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_MISSIONS = 200;
const MAX_TASKS = 1000;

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
 * Read-only durable mission workspace index.
 *
 * Tenant selectors are untrusted. The request-scoped Supabase JWT and the
 * canonical membership RPC independently establish the principal and scope;
 * all record reads then pass through tenant-scoped RPCs and RLS. This route
 * never accepts a user ID, service-role client, or client-side role claim.
 */
export async function GET(request: NextRequest) {
  try {
    const organizationId = request.nextUrl.searchParams.get("organizationId") ?? "";
    const workspaceId = request.nextUrl.searchParams.get("workspaceId") ?? "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId) ||
        [...request.nextUrl.searchParams.keys()].some((key) =>
          key !== "organizationId" && key !== "workspaceId"
        )) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }

    const supabase = await createClient();
    const tenant = await resolveSupabaseRequestTenantContext(
      {
        async createForCurrentRequest() {
          return supabase as unknown as RequestScopedSupabaseClient;
        },
      },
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
    const persistence = new SupabaseTenantPersistenceAdapter(
      supabase as unknown as SupabaseTenantPersistenceClient,
    );

    const [missionRecords, taskRecords] = await Promise.all([
      persistence.list<Mission>(scope, { entityType: "MISSION", limit: MAX_MISSIONS }),
      persistence.list<MissionTask>(scope, { entityType: "TASK", limit: MAX_TASKS }),
    ]);

    // A full page may hide additional graph members. Do not return a
    // deceptively complete workspace index from a truncated tenant snapshot.
    if (missionRecords.length >= MAX_MISSIONS || taskRecords.length >= MAX_TASKS) {
      return response(503, {
        status: "MISSION_READ_LIMIT_REACHED",
        limits: { missions: MAX_MISSIONS, tasks: MAX_TASKS },
      });
    }

    const taskById = new Map(taskRecords.map((record) => [record.id, record]));
    const graphEngine = new TaskGraphEngine();
    const missions = missionRecords.map((record) => {
      const mission = record.data;
      if (!mission || mission.id !== record.id || !Array.isArray(mission.taskIds) ||
          new Set(mission.taskIds).size !== mission.taskIds.length) {
        throw new Error("DURABLE_MISSION_RECORD_INVALID");
      }
      const tasks = mission.taskIds.map((id) => {
        const task = taskById.get(id);
        if (!task || task.data.id !== id || task.data.missionId !== mission.id) {
          throw new Error("DURABLE_MISSION_GRAPH_INCOMPLETE");
        }
        return task.data;
      });
      if (tasks.length !== mission.taskIds.length) throw new Error("DURABLE_MISSION_GRAPH_INCOMPLETE");
      const graph = graphEngine.buildGraph(tasks);
      if (graph.missionId !== mission.id) throw new Error("DURABLE_MISSION_GRAPH_MISMATCH");
      return {
        mission,
        version: record.version,
        updatedAt: record.updatedAt,
        graph,
      };
    }).sort((left, right) => right.updatedAt.localeCompare(left.updatedAt));

    return response(200, {
      status: "MISSION_WORKSPACE_READ",
      tenant: {
        organizationId: scope.organizationId,
        workspaceId: scope.workspaceId,
        userId: scope.userId,
      },
      missions,
      count: missions.length,
      limits: { missions: MAX_MISSIONS, tasks: MAX_TASKS },
      generatedAt: new Date().toISOString(),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    if (message.includes("RECORD_NOT_FOUND") || message.includes("INCOMPLETE")) {
      return response(503, { status: "DURABLE_MISSION_GRAPH_INCONSISTENT" });
    }
    return response(503, { status: "DURABLE_MISSION_READ_NOT_YET_CONNECTED" });
  }
}
