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

    if (!plan.goal.trim()) errors.push("Plan goal is empty.");
    if (plan.steps.length === 0) errors.push("Plan has no steps.");

    const ids = new Set<string>();
    const byId = new Map<string, PlanStep>();
    for (const step of plan.steps) {
      if (!step.id.trim()) {
        errors.push("Plan contains a step with an empty id.");
        continue;
      }
      if (ids.has(step.id)) errors.push(`Plan contains duplicate step id: ${step.id}.`);
      ids.add(step.id);
      byId.set(step.id, step);
    }

    const orders = plan.steps.map((step) => step.order);
    if (new Set(orders).size !== orders.length) {
      errors.push("Plan step order contains duplicates.");
    }
    for (const step of plan.steps) {
      if (!Number.isSafeInteger(step.order) || step.order < 1) {
        errors.push(`Step ${step.id} has an invalid order; orders must be positive integers.`);
      }
      if (!step.title.trim()) errors.push(`Step ${step.id} has no title.`);
      if (stepRequiresApproval(step) && !step.requiresApproval) {
        errors.push(`Step ${step.id} (${step.action}/${step.risk}) must require approval.`);
      }
      if ((step.executionCapability === undefined) !== (step.executionInput === undefined)) {\n        errors.push(`Step ${step.id} must define both execution capability and input, or neither.`);\n      }\n      if (step.executionCapability !== undefined &&\n          !["CODE","FILE","API","BROWSER","SHELL","DATABASE","AI","DEPLOYMENT","PUBLISH","AUTOMATION"].includes(step.executionCapability)) {\n        errors.push(`Step ${step.id} has an unsupported execution capability.`);\n      }\n      if (step.executionInput !== undefined &&\n          (step.executionInput === null || typeof step.executionInput !== "object" || Array.isArray(step.executionInput))) {\n        errors.push(`Step ${step.id} execution input must be a JSON object.`);\n      }\n      if (step.action === "VERIFY" && !step.verificationRequired) {
        errors.push(`Verification step ${step.id} must require verification.`);
      }

      const seenDependencies = new Set<string>();
      for (const dependencyId of step.dependencies) {
        if (seenDependencies.has(dependencyId)) {
          errors.push(`Step ${step.id} contains duplicate dependency ${dependencyId}.`);
          continue;
        }
        seenDependencies.add(dependencyId);
        const dependency = byId.get(dependencyId);
        if (!dependency) {
          errors.push(`Step ${step.id} references missing dependency ${dependencyId}.`);
        } else {
          if (dependencyId === step.id) {
            errors.push(`Step ${step.id} cannot depend on itself.`);
          } else if (dependency.order >= step.order) {
            errors.push(`Step ${step.id} must be ordered after dependency ${dependencyId}.`);
          }
        }
      }
    }

    // Detect dependency cycles independently of order checks so malformed
    // plans receive a direct graph-integrity error.
    const visiting = new Set<string>();
    const visited = new Set<string>();
    const visit = (id: string): void => {
      if (visiting.has(id)) {
        errors.push(`Plan dependency graph contains a cycle at step ${id}.`);
        return;
      }
      if (visited.has(id)) return;
      visiting.add(id);
      const current = byId.get(id);
      for (const dependencyId of current?.dependencies ?? []) {
        if (byId.has(dependencyId)) visit(dependencyId);
      }
      visiting.delete(id);
      visited.add(id);
    };
    for (const id of byId.keys()) visit(id);

    return { valid: errors.length === 0, errors: [...new Set(errors)] };
  }

  getExecutableSteps(plan: ExecutionPlan): PlanStep[] {
    // Only a validated READY plan is executable. Do not infer readiness from
    // the absence of NEEDS_CLARIFICATION/WAITING_APPROVAL.
    if (plan.status !== "READY") return [];
    if (!this.validate(plan).valid) return [];
    return [...plan.steps].sort((a, b) => a.order - b.order);
  }
}
