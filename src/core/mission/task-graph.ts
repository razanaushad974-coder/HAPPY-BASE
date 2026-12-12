import type {
  Mission,
  MissionTask,
  TaskGraph,
} from "./types";

export class TaskGraphEngine {
  validate(tasks: MissionTask[]): {
    valid: boolean;
    errors: string[];
  } {
    const errors: string[] = [];
    if (!Array.isArray(tasks) || tasks.some((task) => !task || typeof task !== "object")) {
      return {
        valid: false,
        errors: ["Task graph must be an array of valid task records."],
      };
    }
    const ids = new Set<string>();

    const allowedActions = new Set([
      "UNDERSTAND", "RESEARCH", "CREATE", "MODIFY", "BUILD", "TEST",
      "REQUEST", "CALL", "GET", "POST", "PUT", "PATCH", "DELETE",
      "VERIFY", "DEPLOY", "PUBLISH", "AUTOMATE", "CONTROL",
      "DB_SELECT", "DB_QUERY", "DB_INSERT", "DB_UPDATE", "DB_DELETE",
      "DB_TRANSACTION",
    ]);
    const allowedStatuses = new Set([
      "PENDING", "BLOCKED", "READY", "RUNNING", "VERIFYING",
      "COMPLETED", "FAILED", "CANCELLED",
    ]);
    const approvalRequiredActions = new Set([
      "POST", "PUT", "PATCH", "DELETE", "DEPLOY", "PUBLISH", "CONTROL",
      "DB_INSERT", "DB_UPDATE", "DB_DELETE", "DB_TRANSACTION",
    ]);

    for (const task of tasks) {
      if (typeof task.id !== "string" || !task.id.trim()) {
        errors.push("Task ID must be a non-empty string.");
      } else if (ids.has(task.id)) {
        errors.push(`Duplicate task ID: ${task.id}`);
      }
      if (typeof task.missionId !== "string" || !task.missionId.trim()) {
        errors.push(`Task ${task.id || "<unknown>"} has an empty mission ID.`);
      }
      if (typeof task.title !== "string" || !task.title.trim()) {
        errors.push(`Task ${task.id || "<unknown>"} has an empty title.`);
      }
      if (!allowedActions.has(task.action)) {
        errors.push(`Task ${task.id || "<unknown>"} has an unsupported action.`);
      }
      if (!allowedStatuses.has(task.status)) {
        errors.push(`Task ${task.id || "<unknown>"} has an unsupported status.`);
      }
      if (!Number.isInteger(task.order) || task.order < 1) {
        errors.push(`Task ${task.id || "<unknown>"} has an invalid order.`);
      }
      if (
        !Number.isInteger(task.retryCount) ||
        !Number.isInteger(task.maxRetries) ||
        task.retryCount < 0 ||
        task.maxRetries < 0 ||
        task.retryCount > task.maxRetries
      ) {
        errors.push(`Task ${task.id || "<unknown>"} has invalid retry counters.`);
      }
      if (typeof task.requiresApproval !== "boolean" ||
          typeof task.verificationRequired !== "boolean") {
        errors.push(`Task ${task.id || "<unknown>"} has invalid security flags.`);
      } else if (approvalRequiredActions.has(task.action) && !task.requiresApproval) {
        errors.push(
          `Task ${task.id || "<unknown>"} (${task.action}) must require approval.`,
        );
      }
      if (!Array.isArray(task.dependencyIds)) {
        errors.push(`Task ${task.id || "<unknown>"} has invalid dependencies.`);
      } else if (typeof task.id === "string" && task.id.trim()) {
        ids.add(task.id);
      }
    }

    const missionIds = new Set(tasks.map((task) => task.missionId));
    if (missionIds.size > 1) {
      errors.push("Task graph cannot contain tasks from multiple missions.");
    }

    for (const task of tasks) {
      if (!Array.isArray(task.dependencyIds)) {
        continue;
      }
      const dependencyIds = new Set<string>();
      for (const dependencyId of task.dependencyIds) {
        if (dependencyIds.has(dependencyId)) {
          errors.push(
            `Task ${task.id} contains duplicate dependency ${dependencyId}.`,
          );
        }
        dependencyIds.add(dependencyId);

        if (!ids.has(dependencyId)) {
          errors.push(
            `Task ${task.id} references missing dependency ${dependencyId}.`,
          );
        }

        if (dependencyId === task.id) {
          errors.push(
            `Task ${task.id} cannot depend on itself.`,
          );
        }
      }
    }

    // Malformed dependency payloads are already reported above; avoid
    // traversing them while producing the validation result.
    const cycleDetected =
      tasks.every((task) => Array.isArray(task.dependencyIds)) &&
      this.hasCycle(tasks);

    if (cycleDetected) {
      errors.push("Task graph contains a dependency cycle.");
    }

    return {
      valid: errors.length === 0,
      errors,
    };
  }

  hasCycle(tasks: MissionTask[]): boolean {
    const byId = new Map(tasks.map((task) => [task.id, task]));
    const visiting = new Set<string>();
    const visited = new Set<string>();

    // Use explicit DFS frames instead of recursive calls. Persisted mission
    // graphs can be much deeper than the JavaScript call stack.
    for (const task of tasks) {
      if (visited.has(task.id)) {
        continue;
      }

      const stack: Array<{ id: string; nextDependencyIndex: number }> = [
        { id: task.id, nextDependencyIndex: 0 },
      ];
      visiting.add(task.id);

      while (stack.length > 0) {
        const frame = stack[stack.length - 1];
        const current = byId.get(frame.id);

        if (!current || frame.nextDependencyIndex >= current.dependencyIds.length) {
          stack.pop();
          visiting.delete(frame.id);
          visited.add(frame.id);
          continue;
        }

        const dependencyId = current.dependencyIds[frame.nextDependencyIndex];
        frame.nextDependencyIndex += 1;

        if (visiting.has(dependencyId)) {
          return true;
        }

        if (!visited.has(dependencyId) && byId.has(dependencyId)) {
          visiting.add(dependencyId);
          stack.push({ id: dependencyId, nextDependencyIndex: 0 });
        }
      }
    }

    return false;
  }

  buildGraph(tasks: MissionTask[]): TaskGraph {
    const validation = this.validate(tasks);

    if (!validation.valid) {
      throw new Error(
        `Invalid task graph: ${validation.errors.join(" | ")}`,
      );
    }

    const roots = tasks
      .filter((task) => task.dependencyIds.length === 0)
      .map((task) => task.id);

    const dependentMap = new Map<string, string[]>();

    for (const task of tasks) {
      dependentMap.set(task.id, []);
    }

    for (const task of tasks) {
      for (const dependencyId of task.dependencyIds) {
        dependentMap.get(dependencyId)?.push(task.id);
      }
    }

    const normalizedTasks = tasks.map((task) => ({
      ...task,
      dependentTaskIds: dependentMap.get(task.id) ?? [],
    }));

    const leaves = normalizedTasks
      .filter((task) => task.dependentTaskIds.length === 0)
      .map((task) => task.id);

    return {
      missionId: tasks[0]?.missionId ?? "",
      tasks: normalizedTasks,
      roots,
      leaves,
    };
  }

  getReadyTasks(graph: TaskGraph): MissionTask[] {
    const validation = this.validate(graph.tasks);
    if (!validation.valid) {
      throw new Error(
        `Invalid task graph: ${validation.errors.join(" | ")}`,
      );
    }

    if (
      graph.tasks.length > 0 &&
      graph.missionId !== graph.tasks[0].missionId
    ) {
      throw new Error(
        "Task graph mission ID does not match its task snapshot.",
      );
    }

    const completed = new Set(
      graph.tasks
        .filter((task) => task.status === "COMPLETED")
        .map((task) => task.id),
    );

    return graph.tasks.filter((task) => {
      if (task.status !== "PENDING" && task.status !== "READY") {
        return false;
      }

      return task.dependencyIds.every((dependencyId) =>
        completed.has(dependencyId),
      );
    });
  }

  getParallelReadyGroups(
    graph: TaskGraph,
  ): MissionTask[][] {
    const ready = this.getReadyTasks(graph);
    const groups = new Map<number, MissionTask[]>();

    for (const task of ready) {
      const existing = groups.get(task.order) ?? [];
      existing.push(task);
      groups.set(task.order, existing);
    }

    return [...groups.entries()]
      .sort(([a], [b]) => a - b)
      .map(([, tasksAtOrder]) => tasksAtOrder);
  }
}


export function validateMissionTaskSnapshot(
  missions: Mission[],
  tasks: MissionTask[],
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  if (!Array.isArray(missions) || !Array.isArray(tasks)) {
    return { valid: false, errors: ["Mission/task snapshot must contain arrays."] };
  }

  const missionById = new Map<string, Mission>();
  const taskById = new Map<string, MissionTask>();
  const allowedMissionStatuses = new Set([
    "DRAFT", "PLANNED", "WAITING_APPROVAL", "READY", "RUNNING",
    "VERIFYING", "COMPLETED", "FAILED", "BLOCKED", "CANCELLED",
  ]);

  for (const mission of missions) {
    if (!mission || typeof mission !== "object" ||
        typeof mission.id !== "string" || !mission.id.trim()) {
      errors.push("Mission snapshot contains an invalid mission identity.");
      continue;
    }
    if (missionById.has(mission.id)) {
      errors.push(`Duplicate mission ID: ${mission.id}`);
      continue;
    }
    missionById.set(mission.id, mission);
    if (!allowedMissionStatuses.has(mission.status)) {
      errors.push(`Mission ${mission.id} has an unsupported status.`);
    }
    if (!Array.isArray(mission.taskIds) ||
        mission.taskIds.some((id) => typeof id !== "string" || !id.trim()) ||
        new Set(mission.taskIds).size !== mission.taskIds.length) {
      errors.push(`Mission ${mission.id} has invalid or duplicate task IDs.`);
    }
  }

  const tasksByMissionId = new Map<string, MissionTask[]>();
  for (const task of tasks) {
    if (!task || typeof task !== "object" ||
        typeof task.id !== "string" || !task.id.trim()) {
      errors.push("Task snapshot contains an invalid task identity.");
      continue;
    }
    if (taskById.has(task.id)) {
      errors.push(`Duplicate task ID: ${task.id}`);
      continue;
    }
    taskById.set(task.id, task);
    const missionTasks = tasksByMissionId.get(task.missionId) ?? [];
    missionTasks.push(task);
    tasksByMissionId.set(task.missionId, missionTasks);
    const mission = missionById.get(task.missionId);
    if (!mission) {
      errors.push(`Task ${task.id} references a missing mission.`);
    } else if (!Array.isArray(mission.taskIds) || !mission.taskIds.includes(task.id)) {
      errors.push(`Task ${task.id} is not declared by mission ${task.missionId}.`);
    }
  }

  for (const mission of missionById.values()) {
    if (!Array.isArray(mission.taskIds)) continue;
    for (const taskId of mission.taskIds) {
      const task = taskById.get(taskId);
      if (!task) {
        errors.push(`Mission ${mission.id} declares missing task ${taskId}.`);
      } else if (task.missionId !== mission.id) {
        errors.push(`Mission ${mission.id} declares task ${taskId} owned by another mission.`);
      }
    }
    const missionTasks = tasksByMissionId.get(mission.id) ?? [];
    if (missionTasks.length > 0) {
      const graphValidation = new TaskGraphEngine().validate(missionTasks);
      errors.push(...graphValidation.errors.map((error) => `Mission ${mission.id}: ${error}`));
    } else if (mission.taskIds.length > 0) {
      errors.push(`Mission ${mission.id} has no persisted tasks for its declared graph.`);
    }

    // Mission aggregate fields are part of the durable scheduler trust
    // boundary. Do not select work from a graph whose cached roots, outcome
    // indexes, or progress disagree with the persisted task rows.
    const matchesIds = (actual: unknown, expected: string[]): boolean => {
      if (!Array.isArray(actual) ||
          actual.some((id) => typeof id !== "string" || !id.trim())) {
        return false;
      }
      const actualIds = new Set(actual);
      return actualIds.size === actual.length &&
        actualIds.size === expected.length &&
        expected.every((id) => actualIds.has(id));
    };
    const expectedRoots = missionTasks
      .filter((task) => Array.isArray(task.dependencyIds) && task.dependencyIds.length === 0)
      .map((task) => task.id);
    const expectedCompleted = missionTasks
      .filter((task) => task.status === "COMPLETED")
      .map((task) => task.id);
    const expectedFailed = missionTasks
      .filter((task) => task.status === "FAILED")
      .map((task) => task.id);
    const expectedBlocked = missionTasks
      .filter((task) => task.status === "BLOCKED")
      .map((task) => task.id);
    const expectedProgress = missionTasks.length === 0
      ? 0
      : Math.round((expectedCompleted.length / missionTasks.length) * 100);

    if (!matchesIds(mission.rootTaskIds, expectedRoots)) {
      errors.push(`Mission ${mission.id} root task index does not match its dependency graph.`);
    }
    if (!matchesIds(mission.completedTaskIds, expectedCompleted)) {
      errors.push(`Mission ${mission.id} completed task index does not match task statuses.`);
    }
    if (!matchesIds(mission.failedTaskIds, expectedFailed)) {
      errors.push(`Mission ${mission.id} failed task index does not match task statuses.`);
    }
    if (!matchesIds(mission.blockedTaskIds, expectedBlocked)) {
      errors.push(`Mission ${mission.id} blocked task index does not match task statuses.`);
    }
    if (!Number.isInteger(mission.progressPercent) ||
        mission.progressPercent !== expectedProgress) {
      errors.push(`Mission ${mission.id} progress does not match completed task count.`);
    }
  }

  return { valid: errors.length === 0, errors };
}
