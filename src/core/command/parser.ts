import type {
  CommandMode,
  CommandParseResult,
  HappyCommand,
  CommandSource,
} from "./types";

function normalizeText(input: string): string {
  return input
    .trim()
    .replace(/\\s+/g, " ");
}

function hasAnyPhrase(input: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => {
    const escaped = phrase.replace(/[.*+?^${}()|[\\]\\\\]/g, "\\\\$&");
    return new RegExp(`(^|[^\\p{L}\\p{N}_])${escaped}(?=$|[^\\p{L}\\p{N}_])`, "u").test(input);
  });
}

function detectMode(input: string): CommandMode {
  const text = input.toLowerCase();

  if (hasAnyPhrase(text, [
    "research", "find out", "search", "compare", "dhundo", "dhundho",
    "pata karo", "talash karo", "compare karo", "jaanch karo", "jankari nikalo",
  ])) {
    return "RESEARCH";
  }

  if (hasAnyPhrase(text, [
    "create", "build", "make", "generate", "banao", "bana do", "banaye",
    "taiyar karo", "tayyar karo", "design karo", "website bana", "app bana",
  ])) {
    return "CREATE";
  }

  if (hasAnyPhrase(text, [
    "change", "update", "edit", "modify", "badlo", "badal do", "sudhar do",
    "theek karo", "update karo", "edit karo", "modify karo",
  ])) {
    return "MODIFY";
  }

  if (hasAnyPhrase(text, [
    "automate", "every day", "every week", "schedule", "automatic",
    "har din", "roz", "har hafte", "schedule karo", "automatic chalao",
  ])) {
    return "AUTOMATE";
  }

  if (hasAnyPhrase(text, [
    "execute", "send", "publish", "delete", "chalao", "run karo", "bhejo",
    "publish karo", "deploy karo", "delete karo", "hatao", "execute karo",
  ])) {
    return "EXECUTE";
  }

  if (
    text.endsWith("?") ||
    hasAnyPhrase(text, ["what", "why", "how", "kya", "kyun", "kaise", "क्यों", "कैसे", "क्या"])
  ) {
    return "ASK";
  }

  return "PLAN";
}

export function parseCommand(
  rawInput: string,
  source: CommandSource = "TEXT",
): CommandParseResult {
  const normalizedInput = normalizeText(rawInput);

  const command: HappyCommand = {
    id: crypto.randomUUID(),
    rawInput,
    normalizedInput,
    source,
    mode: detectMode(normalizedInput),
    createdAt: new Date().toISOString(),
  };

  const requiresClarification = normalizedInput.length === 0;

  return {
    command,
    confidence: requiresClarification ? 0 : 0.85,
    requiresClarification,
    clarificationReason: requiresClarification
      ? "The command is empty."
      : undefined,
  };
}
