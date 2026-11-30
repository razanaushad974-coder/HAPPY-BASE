import type {
  CommandMode,
  CommandParseResult,
  HappyCommand,
  CommandSource,
} from "./types";

function normalizeText(input: string): string {
  return input.trim().replace(/\\s+/g, " ");
}

function containsAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => text.includes(phrase));
}

/**
 * Lightweight bilingual intent routing for English, Hindi and Hinglish.
 * This classifies intent only; it never authorizes or executes an action.
 * Ambiguous commands must still be resolved by planning and approval layers.
 */
function detectMode(input: string): CommandMode {
  const text = input.toLocaleLowerCase("en");

  if (containsAny(text, [
    "research", "find out", "search", "compare", "look up",
    "dhundo", "dhoondo", "khojo", "pata karo", "jaankari",
    "जानकारी", "खोज", "ढूंढ", "तुलना", "पता करो",
  ])) return "RESEARCH";

  if (containsAny(text, [
    "create", "build", "make", "generate", "design",
    "banao", "bana do", "taiyar karo", "tayyar karo",
    "बनाओ", "बना दो", "तैयार करो", "निर्माण करो",
  ])) return "CREATE";

  if (containsAny(text, [
    "change", "update", "edit", "modify", "revise",
    "badlo", "badal do", "sudhar", "theek karo",
    "बदलो", "बदल दो", "सुधार", "ठीक करो", "अपडेट",
  ])) return "MODIFY";

  if (containsAny(text, [
    "automate", "every day", "every week", "schedule",
    "roz", "har din", "har hafte", "schedule karo",
    "स्वचालित", "रोज", "हर दिन", "हर हफ्ते", "शेड्यूल",
  ])) return "AUTOMATE";

  if (containsAny(text, [
    "open ", "close ", "click ", "navigate ", "browser control",
    "app control", "kholo", "khol do", "band karo", "click karo",
    "खोलो", "खोल दो", "बंद करो", "क्लिक करो",
  ])) return "CONTROL";

  if (containsAny(text, [
    "do ", "execute", "send", "publish", "delete",
    "kar do", "karo", "chalao", "bhejo", "hatao",
    "कर दो", "करो", "चलाओ", "भेजो", "हटाओ", "निष्पादित",
  ])) return "EXECUTE";

  if (
    text.endsWith("?") ||
    containsAny(text, [
      "what ", "why ", "how ", "when ", "where ", "who ",
      "kya ", "kyun ", "kaise ", "kab ", "kahan ", "kaun ",
      "क्या", "क्यों", "कैसे", "कब", "कहाँ", "कौन",
    ])
  ) return "ASK";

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
