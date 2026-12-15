import type { ExecutionPlan, PlanStep } from "./types";

const APPROVAL_REQUIRED_ACTIONS = new Set([
  "POST", "PUT", "PATCH", "DELETE", "DEPLOY", "PUBLISH", "CONTROL",
  "DB_INSERT", "DB_UPDATE", "DB_DELETE", "DB_TRANSACTION",
]);

function stepRequiresApproval(step: PlanStep): boolean {
  return step.risk !== "LOW" || APPROVAL_REQUIRED_ACTIONS.has(step.action);
}

export class PlanningEngine {
  validate(plan: ExecutionPlan): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];

    if (!plan.goal.trim()) {
      errors.push("Plan goal is empty.");
    }

    if (plan.steps.length === 0) {
      errors.push("Plan has no steps.");
    }

    const orders = plan.steps.map((step) => step.order);
    const uniqueOrders = new Set(orders);

    if (uniqueOrders.size !== orders.length) {
      errors.push("Plan step order contains duplicates.");
    }

    const stepIds = new Set(plan.steps.map((step) => step.id));
    if (stepIds.size !== plan.steps.length) {
      errors.push("Plan step IDs must be unique.");
    }
    for (const step of plan.steps) {
      if (!Array.isArray(step.dependencies)) {
        errors.push(`Step ${step.id} has invalid dependencies.`);
        continue;
      }
      const dependencies = new Set<string>();
      for (const dependencyId of step.dependencies) {
        if (typeof dependencyId !== "string" || !stepIds.has(dependencyId)) {
          errors.push(`Step ${step.id} references an unknown dependency.`);
        }
        if (dependencyId === step.id) {
          errors.push(`Step ${step.id} cannot depend on itself.`);
        }
        if (dependencies.has(dependencyId)) {
          errors.push(`Step ${step.id} contains a duplicate dependency.`);
        }
        dependencies.add(dependencyId);
      }
    }

    const stepById = new Map(plan.steps.map((step) => [step.id, step]));
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const hasCycle = (id: string): boolean => {
      if (visiting.has(id)) return true;
      if (visited.has(id)) return false;
      visiting.add(id);
      const step = stepById.get(id);
      if (step && Array.isArray(step.dependencies)) {
        for (const dependencyId of step.dependencies) {
          if (stepById.has(dependencyId) && hasCycle(dependencyId)) return true;
        }
      }
      visiting.delete(id);
      visited.add(id);
      return false;
    };
    if ([...stepIds].some((id) => hasCycle(id))) {
      errors.push("Plan dependency graph contains a cycle.");
    }

    for (const step of plan.steps) {
      if (!step.title.trim()) {
        errors.push(`Step ${step.id} has no title.`);
      }

      if (stepRequiresApproval(step) && !step.requiresApproval) {
        errors.push(
          `Step ${step.id} (${step.action}/${step.risk}) must require approval.`,
        );
      }

      if (step.verificationRequired === false && step.action === "VERIFY") {
        errors.push(`Verification step ${step.id} must require verification.`);
      }
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  getExecutableSteps(plan: ExecutionPlan): PlanStep[] {
    // Only a validated READY plan is executable. Do not infer readiness from
    // the absence of NEEDS_CLARIFICATION/WAITING_APPROVAL.
    if (plan.status !== "READY") {
      return [];
    }

    const validation = this.validate(plan);
    if (!validation.valid) {
      return [];
    }

    return [...plan.steps].sort((a, b) => a.order - b.order);
  }
}
