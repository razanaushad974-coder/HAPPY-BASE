import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { AsyncPersistentMemoryService } from "@/core/memory/async-persistent-service";
import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import { ReasoningOrchestrator } from "@/core/reasoning/orchestrator";
import { parseCommand } from "@/core/command/parser";
import { resolveContext } from "@/core/context/resolver";
import type { Mission, MissionTask } from "@/core/mission/types";
import type { CommandSource } from "@/core/command/types";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const MAX_BODY_BYTES = 16 * 1024;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SOURCES = new Set<CommandSource>(["TEXT", "VOICE"]);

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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Authenticated command understanding and planning boundary.
 *
 * This route never creates a mission, approves work, or executes a task.
 * It loads only the current verified tenant's durable memory, creates a
 * bounded plan preview, and returns it for explicit user review.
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
    if (!isRecord(parsed.value) ||
        Object.keys(parsed.value).some((key) => !["organizationId", "workspaceId", "command", "source", "activeMissionId", "activeTaskId"].includes(key))) {
      return response(400, { status: "INVALID_REQUEST_FIELDS" });
    }

    const { organizationId, workspaceId, command, source, activeMissionId, activeTaskId } = parsed.value;
    if (typeof organizationId !== "string" || !UUID_PATTERN.test(organizationId) ||
        typeof workspaceId !== "string" || !UUID_PATTERN.test(workspaceId) ||
        typeof command !== "string" || !command.trim() || command.length > 8_000 ||
        (source !== undefined && (typeof source !== "string" || !SOURCES.has(source as CommandSource))) ||
        (activeMissionId !== undefined && (typeof activeMissionId !== "string" || !UUID_PATTERN.test(activeMissionId))) ||
        (activeTaskId !== undefined && (typeof activeTaskId !== "string" || !UUID_PATTERN.test(activeTaskId)))) {
      return response(400, { status: "INVALID_COMMAND_REQUEST" });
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
    const persistence = new SupabaseTenantPersistenceAdapter(
      supabase as unknown as SupabaseTenantPersistenceClient,
    );
    let verifiedActiveMissionId: string | undefined;
    let verifiedActiveTaskId: string | undefined;
    if (typeof activeMissionId === "string") {
      const record = await persistence.get<Mission>(scope, "MISSION", activeMissionId);
      if (!record || record.data.id !== activeMissionId || !Array.isArray(record.data.taskIds)) {
        return response(400, { status: "INVALID_ACTIVE_CONTEXT" });
      }
      verifiedActiveMissionId = record.id;
    }
    if (typeof activeTaskId === "string") {
      const taskRecord = await persistence.get<MissionTask>(scope, "TASK", activeTaskId);
      if (!taskRecord || taskRecord.data.id !== activeTaskId || typeof taskRecord.data.missionId !== "string") {
        return response(400, { status: "INVALID_ACTIVE_CONTEXT" });
      }
      const parent = await persistence.get<Mission>(scope, "MISSION", taskRecord.data.missionId);
      if (!parent || parent.data.id !== taskRecord.data.missionId || !Array.isArray(parent.data.taskIds) || !parent.data.taskIds.includes(activeTaskId) || (verifiedActiveMissionId && verifiedActiveMissionId !== parent.id)) {
        return response(400, { status: "INVALID_ACTIVE_CONTEXT" });
      }
      verifiedActiveMissionId = parent.id;
      verifiedActiveTaskId = taskRecord.id;
    }
    const memory = new AsyncPersistentMemoryService(scope, persistence);
    const commandResult = parseCommand(command, (source as CommandSource | undefined) ?? "TEXT");
    const relevantMemories = await memory.search({ text: commandResult.command.normalizedInput, limit: 20 });
    const sensitiveMemory = /password|secret|token|credential|api[_ -]?key|private[_ -]?key|access[_ -]?key|recovery[_ -]?code|health|medical|diagnosis|medication|symptom|religion|political|race|ethnic|sexual orientation|criminal history/i;
    const opaqueCredential = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\b(?:sk-[A-Za-z0-9_-]{16,}|ghp_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{16,})\b/i;
    const memoryFacts = relevantMemories
      .filter((item) => !sensitiveMemory.test(item.key) && !sensitiveMemory.test(item.value) && !opaqueCredential.test(item.value))
      .slice(0, 12)
      .map((item) => `[${item.type}/${item.scope}] ${item.key}: ${item.value.slice(0, 600)}`);

    // No trusted active-session context provider is composed here yet. Resolve
    // only against explicit context; never infer an active entity from old memories.
    const contextResolution = resolveContext(
      {
        userId: scope.userId,
        workspaceId: scope.workspaceId,
        activeMissionId: verifiedActiveMissionId,
        activeTaskId: verifiedActiveTaskId,
        recentCommand: commandResult.command.normalizedInput,
      },
      commandResult.command.normalizedInput,
    );
    const unresolvedQuestions = contextResolution.requiresClarification
      ? ["Aap 'isko/usko/ye wala' se kis specific project, mission, task ya file ka reference de rahe hain?"]
      : [];

    const plan = await new ReasoningOrchestrator().createAIExecutionPlan({
      goal: commandResult.command.normalizedInput,
      contextSummary: memoryFacts.length
        ? `Verified durable context from this user and workspace only:\n${memoryFacts.join("\n")}`
        : "No relevant durable memory matched this command. Do not invent prior context.",
      knownFacts: memoryFacts,
      resolvedReferences: contextResolution.resolvedReferences,
      unresolvedQuestions,
      constraints: [
        "Planning only: do not execute tools or claim that work is complete.",
        "Use only capabilities that are actually connected and verified.",
        "Preserve tenant isolation, evidence requirements, and approval boundaries.",
      ],
      requiredCapabilities: [],
      requiredKnowledgeSources: [],
    });

    const requiresClarification =
      contextResolution.requiresClarification ||
      plan.status === "NEEDS_CLARIFICATION";
    const clarificationQuestions = [
      ...new Set([
        ...unresolvedQuestions,
        ...plan.unresolvedQuestions,
      ]),
    ];
    // Enforce the resolver's safety decision outside the model. A planner
    // response must never downgrade an unresolved reference to READY.
    const reviewedPlan = requiresClarification
      ? {
          ...plan,
          status: "NEEDS_CLARIFICATION" as const,
          unresolvedQuestions: clarificationQuestions,
        }
      : plan;

    return response(200, {
      status: requiresClarification ? "COMMAND_NEEDS_CLARIFICATION" : "COMMAND_PLAN_READY_FOR_REVIEW",
      command: commandResult.command,
      confidence: requiresClarification ? 0.45 : commandResult.confidence,
      requiresClarification,
      clarificationQuestions,
      context: {
        memoriesUsed: memoryFacts.length,
        resolvedReferences: contextResolution.resolvedReferences,
        unresolvedReferences: contextResolution.unresolvedReferences,
      },
      plan: reviewedPlan,
      nextAction: requiresClarification ? "CLARIFY_REFERENCE" : "REVIEW_PLAN_THEN_CREATE_MISSION",
      executionStarted: false,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    return response(503, { status: "COMMAND_PLANNING_NOT_YET_CONNECTED" });
  }
}
