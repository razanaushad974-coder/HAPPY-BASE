import { NextResponse, type NextRequest } from "next/server";

import { readBoundedJsonRequest } from "@/core/founder-os/bounded-json-request";
import { MissionOrchestrator } from "@/core/mission/orchestrator";
import type { ExecutionPlan, PlanStep, PlanStepAction, PlanRisk } from "@/core/reasoning/types";
import { PlanningEngine } from "@/core/reasoning/planning-engine";

import { SupabaseTenantPersistenceAdapter } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { SupabaseTenantPersistenceClient } from "@/core/persistence/adapters/supabase-tenant-adapter";
import type { Mission, MissionTask } from "@/core/mission/types";
import { TaskGraphEngine } from "@/core/mission/task-graph";
import { requiresMissionApproval } from "@/core/mission/approval-policy";
import {
  resolveSupabaseRequestTenantContext,
  type RequestScopedSupabaseClient,
} from "@/core/tenant/supabase-request-tenant-composition";
import { createClient } from "@/lib/supabase/server";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_MISSIONS = 200;
const MAX_TASKS = 500;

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
    const view = request.nextUrl.searchParams.get("view") ?? "mine";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId) ||
        (view !== "mine" && view !== "approvals") ||
        [...request.nextUrl.searchParams.keys()].some((key) =>
          key !== "organizationId" && key !== "workspaceId" && key !== "view"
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
    if (view === "approvals") {
      const rpcClient = supabase as unknown as {
        rpc: (
          name: string,
          args: Record<string, unknown>,
        ) => Promise<{ data: unknown; error: { message?: string } | null }>;
      };
      const { data, error } = await rpcClient.rpc("list_authenticated_mission_approvals", {
        p_organization_id: scope.organizationId,
        p_workspace_id: scope.workspaceId,
        p_limit: 50,
      });
      if (error) {
        const message = error.message ?? "";
        if (message.includes("MISSION_APPROVAL_NOT_AUTHORIZED")) {
          return response(403, { status: "MISSION_APPROVAL_NOT_AUTHORIZED" });
        }
        if (message.includes("list_authenticated_mission_approvals") ||
            message.includes("PGRST202") || message.includes("42883")) {
          return response(503, { status: "MISSION_APPROVAL_INBOX_NOT_DEPLOYED" });
        }
        if (message.includes("MISSION_APPROVAL_GRAPH")) {
          return response(503, { status: "MISSION_APPROVAL_GRAPH_INCONSISTENT" });
        }
        return response(503, { status: "MISSION_APPROVAL_INBOX_NOT_YET_CONNECTED" });
      }
      if (!data || typeof data !== "object" || Array.isArray(data)) {
        return response(503, { status: "MISSION_APPROVAL_INBOX_INVALID_RPC_RESPONSE" });
      }
      return response(200, {
        status: "MISSION_APPROVAL_INBOX_READ",
        tenant: {
          organizationId: scope.organizationId,
          workspaceId: scope.workspaceId,
        },
        inbox: data,
      });
    }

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


const MAX_CREATE_BODY_BYTES = 64 * 1024;
const ALLOWED_ACTIONS = new Set<PlanStepAction>([
  "UNDERSTAND", "RESEARCH", "CREATE", "MODIFY", "BUILD", "TEST", "REQUEST",
  "CALL", "GET", "POST", "PUT", "PATCH", "DELETE", "VERIFY", "DEPLOY",
  "PUBLISH", "AUTOMATE", "CONTROL", "DB_SELECT", "DB_QUERY", "DB_INSERT",
  "DB_UPDATE", "DB_DELETE", "DB_TRANSACTION",
]);
const ALLOWED_RISKS = new Set<PlanRisk>(["LOW", "MEDIUM", "HIGH", "CRITICAL"]);
const ALLOWED_EXECUTION_CAPABILITIES = new Set(["CODE", "FILE", "API", "BROWSER", "SHELL", "DATABASE", "AI", "DEPLOYMENT", "PUBLISH", "AUTOMATION"]);
function isNonEmptyString(value: unknown, maximum = 4_000): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.length <= maximum;
}

function isBoundedStringArray(value: unknown, maximumItems = 100, maximumLength = 4_000): value is string[] {
  return Array.isArray(value) &&
    value.length <= maximumItems &&
    value.every((item) => isNonEmptyString(item, maximumLength));
}

function isResolvedReference(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const reference = value as Record<string, unknown>;
  return isNonEmptyString(reference.token, 256) &&
    ["PROJECT", "MISSION", "TASK", "FILE", "DATABASE"].includes(String(reference.entityType)) &&
    isNonEmptyString(reference.entityId, 256) &&
    ["HIGH", "MEDIUM", "LOW", "UNKNOWN"].includes(String(reference.confidence)) &&
    ["ACTIVE_CONTEXT", "PERSISTED_MEMORY"].includes(String(reference.source));
}

function hasPlanDependencyCycle(steps: readonly PlanStep[]): boolean {
  const dependencies = new Map(steps.map((step) => [step.id, step.dependencies]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  const visit = (stepId: string): boolean => {
    if (visiting.has(stepId)) return true;
    if (visited.has(stepId)) return false;
    visiting.add(stepId);
    for (const dependencyId of dependencies.get(stepId) ?? []) {
      if (visit(dependencyId)) return true;
    }
    visiting.delete(stepId);
    visited.add(stepId);
    return false;
  };

  return steps.some((step) => visit(step.id));
}

function parseExecutionPlan(value: unknown): ExecutionPlan | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const plan = value as Record<string, unknown>;
  if (!isNonEmptyString(plan.id, 128) ||
      !isNonEmptyString(plan.reasoningRequestId, 128) ||
      !isNonEmptyString(plan.goal, 4_000) ||
      !["READY", "WAITING_APPROVAL"].includes(String(plan.status)) ||
      !ALLOWED_RISKS.has(plan.risk as PlanRisk) ||
      !Array.isArray(plan.steps) || plan.steps.length < 1 || plan.steps.length > 100 ||
      !Array.isArray(plan.resolvedReferences) || plan.resolvedReferences.length > 100 ||
      !plan.resolvedReferences.every(isResolvedReference) ||
      !isBoundedStringArray(plan.assumptions) ||
      !isBoundedStringArray(plan.unresolvedQuestions) ||
      plan.unresolvedQuestions.length !== 0 ||
      !isBoundedStringArray(plan.requiredCapabilities, 100, 256) ||
      !isBoundedStringArray(plan.expectedOutputs) ||
      !isBoundedStringArray(plan.failureConditions) ||
      !isBoundedStringArray(plan.verificationRequirements) ||
      !isNonEmptyString(plan.createdAt, 64) || !Number.isFinite(Date.parse(plan.createdAt))) {
    return null;
  }

  const steps: PlanStep[] = [];
  for (const item of plan.steps) {
    if (!item || typeof item !== "object" || Array.isArray(item)) return null;
    const step = item as Record<string, unknown>;
    if (!isNonEmptyString(step.id, 128) ||
        !Number.isSafeInteger(step.order) || Number(step.order) < 1 ||
        !ALLOWED_ACTIONS.has(step.action as PlanStepAction) ||
        !isNonEmptyString(step.title, 500) ||
        !isNonEmptyString(step.description, 4_000) ||
        !Array.isArray(step.dependencies) || step.dependencies.length > 100 ||
        step.dependencies.some((dependency) => !isNonEmptyString(dependency, 128)) ||
        typeof step.requiresApproval !== "boolean" ||
        !ALLOWED_RISKS.has(step.risk as PlanRisk) ||
        typeof step.verificationRequired !== "boolean" ||
        new Set(step.dependencies as string[]).size !== step.dependencies.length ||
        (step.targetReference !== undefined && !isResolvedReference(step.targetReference)) ||
        (step.executionCapability !== undefined &&
          !ALLOWED_EXECUTION_CAPABILITIES.has(String(step.executionCapability))) ||
        (step.executionInput !== undefined &&
          (!step.executionInput || typeof step.executionInput !== "object" || Array.isArray(step.executionInput))) ||
        (step.executionInput !== undefined && step.executionCapability === undefined)) {
      return null;
    }
    steps.push({
      id: step.id,
      order: Number(step.order),
      action: step.action as PlanStepAction,
      title: step.title,
      description: step.description,
      dependencies: step.dependencies as string[],
      requiresApproval: step.requiresApproval,
      risk: step.risk as PlanRisk,
      verificationRequired: step.verificationRequired,
      ...(step.targetReference ? { targetReference: step.targetReference as PlanStep["targetReference"] } : {}),
      ...(step.executionCapability !== undefined
        ? { executionCapability: step.executionCapability as PlanStep["executionCapability"] }
        : {}),
      ...(step.executionInput !== undefined
        ? { executionInput: step.executionInput as Record<string, unknown> }
        : {}),
    });
  }

  const parsed: ExecutionPlan = {
    id: plan.id,
    reasoningRequestId: plan.reasoningRequestId,
    goal: plan.goal,
    status: plan.status as ExecutionPlan["status"],
    risk: plan.risk as PlanRisk,
    resolvedReferences: plan.resolvedReferences as ExecutionPlan["resolvedReferences"],
    assumptions: plan.assumptions as string[],
    unresolvedQuestions: plan.unresolvedQuestions as string[],
    requiredCapabilities: plan.requiredCapabilities as string[],
    steps,
    expectedOutputs: plan.expectedOutputs as string[],
    failureConditions: plan.failureConditions as string[],
    verificationRequirements: plan.verificationRequirements as string[],
    createdAt: plan.createdAt,
  };

  if (new Set(steps.map((step) => step.id)).size !== steps.length) return null;
  if (new Set(steps.map((step) => step.order)).size !== steps.length) return null;
  const stepIds = new Set(steps.map((step) => step.id));
  if (steps.some((step) =>
    step.dependencies.some((dependencyId) => dependencyId === step.id || !stepIds.has(dependencyId))
  )) return null;
  if (hasPlanDependencyCycle(steps)) return null;
  if (new Set(parsed.resolvedReferences.map((reference) => reference.token)).size !== parsed.resolvedReferences.length) {
    return null;
  }

  const validation = new PlanningEngine().validate(parsed);
  if (!validation.valid) return null;
  return parsed;
}

/**
 * Creates a durable mission graph under the request's verified tenant.
 * Approval-requiring work is persisted in WAITING_APPROVAL; this endpoint
 * deliberately cannot approve or execute it.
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

    const parsedBody = await readBoundedJsonRequest(request, MAX_CREATE_BODY_BYTES);
    if (!parsedBody.ok) {
      return response(parsedBody.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsedBody.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    if (!parsedBody.value || typeof parsedBody.value !== "object" || Array.isArray(parsedBody.value)) {
      return response(400, { status: "INVALID_REQUEST" });
    }

    const body = parsedBody.value as Record<string, unknown>;
    if (Object.keys(body).some((key) => !["organizationId", "workspaceId", "plan"].includes(key))) {
      return response(400, { status: "INVALID_REQUEST_FIELDS" });
    }
    const organizationId = typeof body.organizationId === "string" ? body.organizationId.trim() : "";
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId)) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }
    const plan = parseExecutionPlan(body.plan);
    if (!plan) return response(400, { status: "INVALID_EXECUTION_PLAN" });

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
    const requiresApproval = requiresMissionApproval(plan);
    const safePlan: ExecutionPlan = {
      ...plan,
      status: requiresApproval ? "WAITING_APPROVAL" : plan.status,
    };
    const persistence = new SupabaseTenantPersistenceAdapter(
      supabase as unknown as SupabaseTenantPersistenceClient,
    );
    const snapshot = await new MissionOrchestrator().createDurable(safePlan, scope, persistence);

    return response(requiresApproval ? 202 : 201, {
      status: requiresApproval ? "MISSION_CREATED_WAITING_APPROVAL" : "MISSION_CREATED",
      mission: snapshot.mission,
      graph: snapshot.graph,
      approvalRequired: requiresApproval,
      approvalWorkflow: requiresApproval ? "FOUNDER_DECISION_REQUIRED" : "NOT_REQUIRED",
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "";
    if (message.includes("INVALID_TENANT_SCOPE")) return response(403, { status: "TENANT_ACCESS_DENIED" });
    if (message.includes("RECORD_ALREADY_EXISTS")) return response(409, { status: "MISSION_ID_CONFLICT" });
    if (message.includes("VERSION_CONFLICT")) return response(409, { status: "MISSION_VERSION_CONFLICT" });
    if (message.includes("MISSION_TASK_WRITE_REQUIRES_ATOMIC_GRAPH_RPC") ||
        message.includes("PERSISTENCE_NOT_CONNECTED") ||
        message.includes("happy_create_mission_graph")) {
      return response(503, { status: "ATOMIC_MISSION_PERSISTENCE_NOT_DEPLOYED" });
    }
    return response(503, { status: "MISSION_CREATE_NOT_YET_CONNECTED" });
  }
}


const MAX_APPROVAL_BODY_BYTES = 8 * 1024;

/**
 * Records a founder's mission-level approval decision through the dedicated
 * authenticated PostgreSQL RPC. Client role claims are never accepted; the
 * RPC derives auth.uid(), rechecks founder membership, and commits evidence
 * and mission/task state atomically. Missing SQL deployment fails closed.
 */
export async function PATCH(request: NextRequest) {
  try {
    const origin = request.headers.get("origin");
    if (!origin || origin !== new URL(request.url).origin) {
      return response(403, { status: "ORIGIN_NOT_ALLOWED" });
    }
    if (request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== "application/json") {
      return response(415, { status: "UNSUPPORTED_MEDIA_TYPE" });
    }

    const parsedBody = await readBoundedJsonRequest(request, MAX_APPROVAL_BODY_BYTES);
    if (!parsedBody.ok) {
      return response(parsedBody.reason === "TOO_LARGE" ? 413 : 400, {
        status: parsedBody.reason === "TOO_LARGE" ? "REQUEST_TOO_LARGE" : "INVALID_JSON",
      });
    }
    if (!parsedBody.value || typeof parsedBody.value !== "object" || Array.isArray(parsedBody.value)) {
      return response(400, { status: "INVALID_REQUEST" });
    }

    const body = parsedBody.value as Record<string, unknown>;
    const allowedFields = new Set([
      "organizationId", "workspaceId", "missionId",
      "expectedMissionVersion", "decision", "reason",
    ]);
    if (Object.keys(body).some((key) => !allowedFields.has(key))) {
      return response(400, { status: "INVALID_REQUEST_FIELDS" });
    }

    const organizationId = typeof body.organizationId === "string" ? body.organizationId.trim() : "";
    const workspaceId = typeof body.workspaceId === "string" ? body.workspaceId.trim() : "";
    const missionId = typeof body.missionId === "string" ? body.missionId.trim() : "";
    const expectedMissionVersion = body.expectedMissionVersion;
    const decision = body.decision;
    const reason = typeof body.reason === "string" ? body.reason.trim() : "";
    if (!UUID_PATTERN.test(organizationId) || !UUID_PATTERN.test(workspaceId)) {
      return response(400, { status: "INVALID_TENANT_SELECTION" });
    }
    if (!isNonEmptyString(missionId, 128) ||
        !Number.isSafeInteger(expectedMissionVersion) || Number(expectedMissionVersion) < 1 ||
        (decision !== "APPROVED" && decision !== "REJECTED") ||
        !isNonEmptyString(reason, 1000)) {
      return response(400, { status: "INVALID_MISSION_APPROVAL" });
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

    // Keep the server client request-scoped. The database function, not this
    // route or the request body, is authoritative for founder authorization.
    const rpcClient = supabase as unknown as {
      rpc: (
        name: string,
        args: Record<string, unknown>,
      ) => Promise<{ data: unknown; error: { message?: string } | null }>;
    };
    const { data, error } = await rpcClient.rpc("decide_authenticated_mission_approval", {
      p_organization_id: tenant.context.organizationId,
      p_workspace_id: tenant.context.workspaceId,
      p_mission_id: missionId,
      p_expected_mission_version: Number(expectedMissionVersion),
      p_decision: decision,
      p_reason: reason,
    });

    if (error) {
      const message = error.message ?? "";
      if (message.includes("MISSION_APPROVAL_VERSION_CONFLICT")) {
        return response(409, { status: "MISSION_APPROVAL_VERSION_CONFLICT" });
      }
      if (message.includes("MISSION_APPROVAL_NOT_AUTHORIZED") ||
          message.includes("MISSION_APPROVAL_SCOPE_DENIED")) {
        return response(403, { status: "MISSION_APPROVAL_NOT_AUTHORIZED" });
      }
      if (message.includes("MISSION_APPROVAL_NOT_FOUND")) {
        return response(404, { status: "MISSION_NOT_FOUND" });
      }
      if (message.includes("MISSION_NOT_AWAITING_APPROVAL") ||
          message.includes("MISSION_TASK_GRAPH")) {
        return response(409, { status: "MISSION_NOT_AWAITING_APPROVAL" });
      }
      if (message.includes("decide_authenticated_mission_approval") ||
          message.includes("PGRST202") || message.includes("42883")) {
        return response(503, { status: "MISSION_APPROVAL_NOT_DEPLOYED" });
      }
      return response(503, { status: "MISSION_APPROVAL_NOT_YET_CONNECTED" });
    }
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      return response(503, { status: "MISSION_APPROVAL_INVALID_RPC_RESPONSE" });
    }

    return response(200, {
      status: "MISSION_APPROVAL_RECORDED",
      approval: data,
    });
  } catch {
    return response(503, { status: "MISSION_APPROVAL_NOT_YET_CONNECTED" });
  }
}
