import {
  buildContext,
  resolveContext,
} from "../../../core/context/resolver";

function assert(
  condition: boolean,
  message: string,
): void {
  if (!condition) {
    throw new Error(message);
  }
}

function expectResolved(
  resolution: ReturnType<typeof resolveContext>,
  entityType: "PROJECT" | "MISSION" | "TASK",
  entityId: string,
): void {
  assert(
    !resolution.requiresClarification,
    "Reference unexpectedly required clarification.",
  );

  const resolved =
    resolution.resolvedReferences.some(
      (reference) =>
        reference.entityType === entityType &&
        reference.entityId === entityId,
    );

  assert(
    resolved,
    `Expected ${entityType}:${entityId} reference was not resolved.`,
  );
}

async function main(): Promise<void> {
  // ==================================================
  // PROJECT
  // ==================================================

  const projectContext =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
        activeProjectId:
          "project-happy",
      },
      "isko update karo",
    );

  expectResolved(
    projectContext,
    "PROJECT",
    "project-happy",
  );

  // ==================================================
  // MISSION
  // ==================================================

  const missionContext =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
        activeMissionId:
          "mission-001",
      },
      "continue that mission",
    );

  expectResolved(
    missionContext,
    "MISSION",
    "mission-001",
  );

  // ==================================================
  // TASK
  // ==================================================

  const taskContext =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
        activeTaskId:
          "task-001",
      },
      "this task complete karo",
    );

  expectResolved(
    taskContext,
    "TASK",
    "task-001",
  );

  // ==================================================
  // UNKNOWN REFERENCE
  // ==================================================

  const unresolved =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
      },
      "isko update karo",
    );

  assert(
    unresolved.requiresClarification,
    "Unknown reference should require clarification.",
  );

  assert(
    unresolved.unresolvedReferences.includes(
      "referenced_entity",
    ),
    "Unknown reference should report referenced_entity.",
  );

  // ==================================================
  // AMBIGUOUS REFERENCE
  // ==================================================

  const ambiguous =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
        activeProjectId:
          "project-happy",
        activeMissionId:
          "mission-001",
      },
      "isko update karo",
    );

  assert(
    ambiguous.requiresClarification,
    "Multiple active candidates must not be guessed.",
  );

  assert(
    ambiguous.unresolvedReferences.includes(
      "ambiguous_entity",
    ),
    "Ambiguous reference must report ambiguous_entity.",
  );

  // ==================================================
  // WRONG ENTITY MUST NOT RESOLVE
  // ==================================================

  const missionOnly =
    resolveContext(
      {
        userId: "user-a",
        workspaceId: "workspace-a",
        activeMissionId:
          "mission-001",
      },
      "this project publish karo",
    );

  assert(
    missionOnly.requiresClarification,
    "Missing project must require clarification.",
  );

  // ==================================================
  // HINDI / HINGLISH EXPLICIT REFERENCES
  // ==================================================
  const hindiProject = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeProjectId: "project-happy" },
    "ye project update karo",
  );
  expectResolved(hindiProject, "PROJECT", "project-happy");

  const hindiMission = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeMissionId: "mission-001" },
    "woh mission continue karo",
  );
  expectResolved(hindiMission, "MISSION", "mission-001");

  const hindiTask = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeTaskId: "task-001" },
    "ye task complete karo",
  );
  expectResolved(hindiTask, "TASK", "task-001");

  const hindiUnknown = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a" },
    "woh wala kholo",
  );
  assert(
    hindiUnknown.requiresClarification,
    "Hindi demonstrative without active context must require clarification.",
  );

  const selectedTaskContext = resolveContext(
    {
      userId: "user-a",
      workspaceId: "workspace-a",
      activeMissionId: "mission-parent",
      activeTaskId: "task-selected",
    },
    "isko update karo",
  );
  expectResolved(selectedTaskContext, "TASK", "task-selected");

  const explicitParentMission = resolveContext(
    {
      userId: "user-a",
      workspaceId: "workspace-a",
      activeMissionId: "mission-parent",
      activeTaskId: "task-selected",
    },
    "woh mission update karo",
  );
  expectResolved(explicitParentMission, "MISSION", "mission-parent");


  // Devanagari explicit and generic references remain deterministic.
  const devanagariProject = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeProjectId: "project-happy" },
    "यह प्रोजेक्ट update करो",
  );
  expectResolved(devanagariProject, "PROJECT", "project-happy");

  const devanagariTask = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeTaskId: "task-devanagari" },
    "वो वाला टास्क complete karo",
  );
  expectResolved(devanagariTask, "TASK", "task-devanagari");

  const devanagariGeneric = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a", activeMissionId: "mission-parent", activeTaskId: "task-selected" },
    "इसको update karo",
  );
  expectResolved(devanagariGeneric, "TASK", "task-selected");

  const devanagariUnknown = resolveContext(
    { userId: "user-a", workspaceId: "workspace-a" },
    "उसे खोलो",
  );
  assert(devanagariUnknown.requiresClarification,
    "Unknown Devanagari pronoun must require clarification.");

  // ==================================================
  // OUTPUT
  // ==================================================

  console.log(
    "STEP 29 persisted entity reference resolution test: PASS",
  );

  console.log({
    resolvedReferencesStructured: true,
  });

  console.log({
    projectReferenceResolved: true,
    missionReferenceResolved: true,
    taskReferenceResolved: true,
    unknownReferenceBlocked: true,
    ambiguousReferenceBlocked: true,
    wrongEntityBlocked: true,
  });
}

main().catch(
  (error: unknown) => {
    console.error(error);
    process.exitCode = 1;
  },
);

