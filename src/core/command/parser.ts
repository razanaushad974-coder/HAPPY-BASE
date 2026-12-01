import type {
  CommandMode,
  CommandParseResult,
  HappyCommand,
  CommandSource,
} from "./types";

function normalizeText(input: string): string {
  return input.trim().replace(/\s+/g, " ");
}

function containsAny(text: string, phrases: readonly string[]): boolean {
  return phrases.some((phrase) => text.includes(phrase));
}

function containsNegatedAction(text: string): boolean {
  const action = String.raw`(?:create|build|make|generate|design|update|edit|modify|revise|delete|remove|send|publish|execute|run|open|close|click|banao|bana|badlo|badal do|bhejo|bhejna|hatao|hatana|mitao|mitana|badalna|chalao|chalana|kholo|kholna|karo|karna|बनाओ|बना दो|बनाना|बदलो|बदल दो|बदलना|अपडेट|हटाओ|हटाना|मिटाओ|मिटाना|भेजो|भेजना|चलाओ|चलाना|खोलो|खोलना|बंद करो|करो|करना)`;
  const english = new RegExp(
    String.raw`\b(?:do not|don't|dont|never|must not|should not)\s+(?:\w+\s+){0,2}` + action + String.raw`\b`,
    "i",
  );
  const hinglishPrefix = new RegExp(
    String.raw`\b(?:mat|matt|nahi|nahin)\s+(?:\w+\s+){0,2}` + action + String.raw`\b`,
    "i",
  );
  const hinglishSuffix = new RegExp(
    String.raw`\b(?:create|build|make|generate|design|update|edit|modify|revise|delete|remove|send|publish|execute|run|open|close|click)\b(?:\s+\w+){0,2}\s+(?:mat|matt|nahi|nahin)\b`,
    "i",
  );
  const hindi = new RegExp(
    String.raw`(?:मत|नहीं|ना)\s*(?:[\p{L}]+\s*){0,2}` + action,
    "u",
  );

  return english.test(text) ||
    hinglishPrefix.test(text) ||
    hinglishSuffix.test(text) ||
    hindi.test(text);
}

/**
 * Lightweight bilingual intent routing for English, Hindi and Hinglish.
 * This classifies intent only; it never authorizes or executes an action.
 * Ambiguous or explicitly negated commands must be resolved by planning.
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
  const isEmpty = normalizedInput.length === 0;
  const isNegatedAction = !isEmpty && containsNegatedAction(normalizedInput);

  const command: HappyCommand = {
    id: crypto.randomUUID(),
    rawInput,
    normalizedInput,
    source,
    mode: isNegatedAction ? "PLAN" : detectMode(normalizedInput),
    createdAt: new Date().toISOString(),
  };

  const requiresClarification = isEmpty || isNegatedAction;

  return {
    command,
    confidence: isEmpty ? 0 : isNegatedAction ? 0.25 : 0.85,
    requiresClarification,
    clarificationReason: isEmpty
      ? "The command is empty."
      : isNegatedAction
        ? "The command contains an explicit action negation; confirm whether the action is being cancelled or prohibited."
        : undefined,
  };
}
