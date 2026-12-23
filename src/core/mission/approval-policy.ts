import type { ExecutionPlan, PlanStepAction } from "@/core/reasoning/types";

// Only deterministic, non-mutating steps are eligible for the no-approval
// path. The plan arrives from a browser and is therefore never trusted to
// self-declare its risk or requiresApproval flags.
const AUTO_EXECUTION_SAFE_ACTIONS = new Set<PlanStepAction>([
  "UNDERSTAND",
  "RESEARCH",
  "TEST",
  "VERIFY",
]);

export function requiresMissionApproval(
  plan: Pick<ExecutionPlan, "risk" | "steps">,
): boolean {
  if (plan.risk !== "LOW") return true;
  return plan.steps.some((step) =>
    step.requiresApproval ||
    step.risk !== "LOW" ||
    !AUTO_EXECUTION_SAFE_ACTIONS.has(step.action)
  );
}
