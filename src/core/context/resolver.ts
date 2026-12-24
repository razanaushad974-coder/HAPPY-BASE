import type {
  ContextItem,
  HappyContext,
  ContextResolution,
  ResolvedReference,
} from "./types";

function now(): string {
  return new Date().toISOString();
}

function item<T>(
  key: string,
  value: T,
  source: ContextItem<T>["source"],
  confidence: ContextItem<T>["confidence"],
): ContextItem<T> {
  return {
    key,
    value,
    source,
    confidence,
    updatedAt: now(),
  };
}

export interface ContextInput {
  userId?: string;
  workspaceId?: string;
  activeProjectId?: string;
  activeMissionId?: string;
  activeTaskId?: string;
  recentCommand?: string;
  language?: string;
  memorySummary?: string;
}

export function buildContext(
  input: ContextInput,
): HappyContext {
  return {
    userId: input.userId,
    workspaceId: input.workspaceId,

    activeProject: input.activeProjectId
      ? item(
          "activeProject",
          input.activeProjectId,
          "PROJECT",
          "HIGH",
        )
      : undefined,

    activeMission: input.activeMissionId
      ? item(
          "activeMission",
          input.activeMissionId,
          "MISSION",
          "HIGH",
        )
      : undefined,

    activeTask: input.activeTaskId
      ? item(
          "activeTask",
          input.activeTaskId,
          "TASK",
          "HIGH",
        )
      : undefined,

    recentCommand: input.recentCommand
      ? item(
          "recentCommand",
          input.recentCommand,
          "CONVERSATION",
          "HIGH",
        )
      : undefined,

    language: input.language
      ? item(
          "language",
          input.language,
          "USER",
          "HIGH",
        )
      : undefined,

    referencedEntities: input.memorySummary
      ? [
          item(
            "persistentMemory",
            input.memorySummary,
            "MEMORY",
            "HIGH",
          ),
        ]
      : [],

    collectedAt: now(),
  };
}

export function resolveContext(
  input: ContextInput,
  command: string,
): ContextResolution {
  const context = buildContext(input);
  const unresolvedReferences: string[] = [];
  const resolvedReferences: ResolvedReference[] = [];

  const text =
    command
      .trim()
      .toLowerCase();

  /*
   * Deterministic reference resolver.
   *
   * Resolution order:
   *
   * 1. Explicit entity phrase:
   *    "that mission"
   *    "this project"
   *    "that task"
   *
   * 2. Generic references:
   *    "isko"
   *    "usko"
   *    "ye wala"
   *    "yeh wala"
   *    "this"
   *    "that"
   *    "it"
   *
   * Generic references resolve only when exactly one
   * appropriate active entity exists.
   *
   * HAPPY must never guess between multiple candidates.
   */

  const resolveEntity =
    (
      token: string,
      entityType:
        | "PROJECT"
        | "MISSION"
        | "TASK",
      contextItem:
        | ContextItem<string>
        | undefined,
      source:
        | "ACTIVE_CONTEXT"
        | "PERSISTED_MEMORY",
    ): boolean => {
      if (!contextItem?.value) {
        return false;
      }

      resolvedReferences.push({
        token,
        entityType,
        entityId:
          contextItem.value,
        confidence:
          contextItem.confidence,
        source,
      });

      return true;
    };

  const resolveExplicit =
    (
      token: string,
      entityType:
        | "PROJECT"
        | "MISSION"
        | "TASK",
      contextItem:
        | ContextItem<string>
        | undefined,
    ): boolean =>
      resolveEntity(
        token,
        entityType,
        contextItem,
        "ACTIVE_CONTEXT",
      );

  const has =
    (value: string): boolean =>
      text.includes(value);

  /*
   * Explicit references first.
   */

  const explicitEntityPhrases = [
    { entityType: "MISSION" as const, contextItem: context.activeMission, phrases: ["that mission", "this mission", "ye mission", "yeh mission", "is mission", "iss mission", "is wala mission", "iss wala mission", "woh mission", "wo mission", "ye wala mission", "yeh wala mission", "woh wala mission", "wo wala mission", "यह मिशन", "ये मिशन", "इस मिशन", "वो मिशन", "यह वाला मिशन", "ये वाला मिशन", "वो वाला मिशन", "वह वाला मिशन"] },
    { entityType: "PROJECT" as const, contextItem: context.activeProject, phrases: ["that project", "this project", "ye project", "yeh project", "is project", "iss project", "is wala project", "iss wala project", "woh project", "wo project", "ye wala project", "yeh wala project", "woh wala project", "wo wala project", "यह प्रोजेक्ट", "ये प्रोजेक्ट", "इस प्रोजेक्ट", "वो प्रोजेक्ट", "यह वाला प्रोजेक्ट", "ये वाला प्रोजेक्ट", "वो वाला प्रोजेक्ट", "वह वाला प्रोजेक्ट"] },
    { entityType: "TASK" as const, contextItem: context.activeTask, phrases: ["that task", "this task", "ye task", "yeh task", "is task", "iss task", "is wala task", "iss wala task", "woh task", "wo task", "ye wala task", "yeh wala task", "woh wala task", "wo wala task", "यह टास्क", "ये टास्क", "इस टास्क", "वो टास्क", "यह वाला टास्क", "ये वाला टास्क", "वो वाला टास्क", "वह वाला टास्क"] },
  ];

  for (const entity of explicitEntityPhrases) {
    const matchedPhrase = entity.phrases.find((phrase) => has(phrase));
    if (!matchedPhrase) continue;
    if (!resolveExplicit(matchedPhrase, entity.entityType, entity.contextItem)) {
      unresolvedReferences.push(matchedPhrase);
    }
  }


  /*
   * Generic references.
   */

  const genericReferences = [
    "isko", "usko", "ise", "isey", "isse", "usse", "ussey",
    "unko", "unhe", "inhe", "ye wala", "yeh wala", "woh wala", "wo wala",
    "yeh", "ye", "woh", "wo", "yahi", "wahi",
    "इसको", "उसको", "इसे", "उसे", "इन्हें", "उन्हें", "इनको", "उनको",
    "यह", "ये", "वह", "वो", "यही", "वही",
    "that one", "this one", "that", "this", "it",
  ];

  /*
   * Explicit entity references have already been resolved above.
   *
   * Do not let the generic token detector see the
   * "this"/"that" portion of phrases such as:
   *
   *   "this project"
   *   "that mission"
   *   "this task"
   *
   * Otherwise the generic detector incorrectly adds
   * "ambiguous_entity" even after the explicit reference
   * was successfully resolved.
   */
  const genericDetectionText = text
    .replace(/\b(?:that|this|ye|yeh|woh|wo)(?:\s+wala)?\s+(?:mission|project|task)\b/gi, " ")
    .replace(/(?:यह|ये|वह|वो)(?:\s+वाला)?\s+(?:मिशन|प्रोजेक्ट|टास्क)/gu, " ");

  const containsGenericReference =
    genericReferences.some(
      (reference) => {
        const escaped =
          reference.replace(
            /[.*+?^${}()|[\]\\]/g,
            "\\$&",
          );

        return new RegExp(
          `(^|\\s)${escaped}(?=\\s|$|[,.!?])`,
          "i",
        ).test(
          genericDetectionText,
        );
      },
    );

  if (containsGenericReference) {
    // A selected task is the most specific active target; its parent
    // mission remains available for explicit "that mission" references.
    // A selected task is the most specific target. Its verified parent
    // mission is related context, not a competing candidate. Unrelated
    // project + mission selections remain ambiguous and must be clarified.
    const hasUnrelatedProjectAndMission =
      !context.activeTask && Boolean(context.activeProject && context.activeMission);
    const candidate = context.activeTask
      ? { entityType: "TASK" as const, item: context.activeTask }
      : hasUnrelatedProjectAndMission
        ? undefined
        : context.activeMission
          ? { entityType: "MISSION" as const, item: context.activeMission }
          : context.activeProject
            ? { entityType: "PROJECT" as const, item: context.activeProject }
            : undefined;

    if (candidate) {
      resolveEntity("generic-reference", candidate.entityType, candidate.item, "ACTIVE_CONTEXT");
    } else {
      unresolvedReferences.push(hasUnrelatedProjectAndMission ? "ambiguous_entity" : "referenced_entity");
    }
  }

  return {
    context,
    unresolvedReferences,
    resolvedReferences,
    requiresClarification:
      unresolvedReferences.length > 0,
  };
}


