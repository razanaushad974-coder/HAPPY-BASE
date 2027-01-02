import type {
  FounderCommand,
  FounderCommandMode,
  FounderCommandResult,
} from "./types";

function createCommandId(): string {
  return `fcmd_${crypto.randomUUID()}`;
}

function hasAnyWord(value: string, words: readonly string[]): boolean {
  const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return new RegExp(`(^|[^\\p{L}\\p{N}_])(?:${escaped.join("|")})(?=$|[^\\p{L}\\p{N}_])`, "iu").test(value);
}

function detectMode(text: string): FounderCommandMode {
  const value = text.toLowerCase();

  // Risk-bearing intents take precedence over informational/build intents.
  // A mixed command must never hide a destructive action behind "verify",
  // "research", or another lower-risk verb.
  if (hasAnyWord(value, ["deploy", "production", "live", "rollout", "ship"])) return "DEPLOY";
  if (hasAnyWord(value, ["publish", "release"])) return "PUBLISH";
  if (hasAnyWord(value, ["delete", "remove", "erase", "destroy", "drop", "mitao", "hatao", "delete karo", "हटाओ", "मिटाओ", "डिलीट"])) return "MODIFY";
  if (
    hasAnyWord(value, ["control", "manage", "open", "close", "start", "stop", "launch", "kholo", "khol", "band", "chalu", "shuru", "rok", "खोलो", "खोल", "बंद", "चालू", "शुरू", "रोक"])
  ) return "CONTROL";
  if (hasAnyWord(value, ["automate", "automation", "automatic", "automatically"])) return "AUTOMATE";
  if (hasAnyWord(value, ["test", "testing"])) return "TEST";
  if (hasAnyWord(value, ["verify", "check", "validate"])) return "VERIFY";
  if (hasAnyWord(value, ["build", "create", "make", "bana", "banao", "बनाओ"])) return "BUILD";
  if (hasAnyWord(value, ["modify", "change", "edit", "update", "badlo", "badal do", "बदलो"])) return "MODIFY";
  if (hasAnyWord(value, ["research", "find", "analyze", "analyse", "search", "dhundo", "ढूंढो"])) return "RESEARCH";
  if (hasAnyWord(value, ["plan", "roadmap", "yojana", "योजना"])) return "PLAN";
  if (hasAnyWord(value, ["understand", "samajh", "समझो"])) return "UNDERSTAND";
  return "ASK";
}

export class FounderCommandEngine {
  create(rawText: string): FounderCommand {
    const normalizedText = rawText.trim();

    if (!normalizedText) throw new Error("Founder command cannot be empty.");

    const mode = detectMode(normalizedText);

    return {
      id: createCommandId(),
      rawText,
      normalizedText,
      mode,
      status: "RECEIVED",
      createdAt: new Date().toISOString(),
      createdBy: "FOUNDER",
      // Control-plane actions can affect external state. Require the later
      // persisted approval flow; this flag is intent metadata, not authority.
      requiresApproval:
        mode === "DEPLOY" ||
        mode === "PUBLISH" ||
        mode === "MODIFY" ||
        mode === "AUTOMATE" ||
        mode === "CONTROL",
    };
  }

  acknowledge(command: FounderCommand): FounderCommandResult {
    return {
      commandId: command.id,
      success: true,
      status: "RECEIVED",
      message: "Founder command received by HAPPY.",
      nextAction: "UNDERSTAND",
    };
  }
}
