import {
  resolveContext,
} from "../../../core/context/resolver";

function assert(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
}

function main(): void {
  const baseContext = {
    userId: "user-a",
    workspaceId: "workspace-a",
    activeProjectId: "project-happy",
    activeMissionId: "mission-001",
    activeTaskId: "task-001",
  };

  const project = resolveContext(
    { ...baseContext, recentCommand: "deploy this project to production" },
    "deploy this project to production",
  );
  assert(project.resolvedReferences.some((reference) =>
    reference.entityType === "PROJECT" && reference.entityId === "project-happy"),
  "Explicit project reference was not resolved.");
  assert(!project.unresolvedReferences.includes("ambiguous_entity"),
    "Explicit project reference incorrectly triggered ambiguous_entity.");
  assert(!project.requiresClarification,
    "Explicit project reference incorrectly requires clarification.");

  const mission = resolveContext(
    { ...baseContext, recentCommand: "continue this mission" },
    "continue this mission",
  );
  assert(mission.resolvedReferences.some((reference) =>
    reference.entityType === "MISSION" && reference.entityId === "mission-001"),
  "Explicit mission reference was not resolved.");
  assert(!mission.unresolvedReferences.includes("ambiguous_entity"),
    "Explicit mission reference incorrectly triggered ambiguous_entity.");
  assert(!mission.requiresClarification,
    "Explicit mission reference incorrectly requires clarification.");

  const task = resolveContext(
    { ...baseContext, recentCommand: "complete that task" },
    "complete that task",
  );
  assert(task.resolvedReferences.some((reference) =>
    reference.entityType === "TASK" && reference.entityId === "task-001"),
  "Explicit task reference was not resolved.");
  assert(!task.unresolvedReferences.includes("ambiguous_entity"),
    "Explicit task reference incorrectly triggered ambiguous_entity.");
  assert(!task.requiresClarification,
    "Explicit task reference incorrectly requires clarification.");

  // A selected task is the most specific active target. Its project and
  // mission context do not compete with it for a generic pronoun.
  const genericSelectedTask = resolveContext(
    { ...baseContext, recentCommand: "isko deploy karo" },
    "isko deploy karo",
  );
  assert(genericSelectedTask.resolvedReferences.some((reference) =>
    reference.entityType === "TASK" && reference.entityId === "task-001"),
  "Generic reference did not resolve to the selected task.");
  assert(!genericSelectedTask.unresolvedReferences.includes("ambiguous_entity"),
    "Selected task was incorrectly treated as ambiguous.");
  assert(!genericSelectedTask.requiresClarification,
    "Selected task generic reference unexpectedly requires clarification.");

  // Without a selected task, simultaneous project and mission candidates
  // are not interchangeable; HAPPY must ask which one the user means.
  const ambiguousProjectMission = resolveContext(
    {
      userId: "user-a",
      workspaceId: "workspace-a",
      activeProjectId: "project-happy",
      activeMissionId: "mission-001",
    },
    "isko deploy karo",
  );
  assert(ambiguousProjectMission.unresolvedReferences.includes("ambiguous_entity"),
    "Generic reference with project and mission but no selected task must remain ambiguous.");
  assert(ambiguousProjectMission.requiresClarification,
    "Generic reference with competing project and mission must require clarification.");

  console.log("STEP 34 explicit-reference control-flow test: PASS");
  console.log({
    explicitProjectResolved: true,
    explicitMissionResolved: true,
    explicitTaskResolved: true,
    selectedTaskHasGenericPrecedence: true,
    competingProjectMissionAmbiguityBlocked: true,
  });
}

try {
  main();
} catch (error: unknown) {
  console.error(error);
  process.exitCode = 1;
}
