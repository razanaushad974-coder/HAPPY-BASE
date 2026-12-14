import type {
  CommandMode,
  CommandParseResult,
  HappyCommand,
  CommandSource,
} from "./types";

function normalizeText(input: string): string {
  return input
    .trim()
    .replace(/\s+/g, " ");
}

function detectMode(input: string): CommandMode {
  const text = input.toLocaleLowerCase("en-IN");

  if (
    /\\b(research|find out|search|compare|investigate|look up|pata karo|jaankari|jankari|khojo|dhoondo|talash karo)\\b/.test(text)
  ) return "RESEARCH";

  if (
    /\\b(create|build|make|generate|design|draft|write|banao|bana do|bana|taiyar karo|likho|tayar karo)\\b/.test(text)
  ) return "CREATE";

  if (
    /\\b(change|update|edit|modify|revise|improve|fix|badlo|badal do|sudharo|theek karo|update karo)\\b/.test(text)
  ) return "MODIFY";

  if (
    /\\b(automate|every day|every week|daily|weekly|schedule|automatically|automation|har din|roz|pratidin|schedule karo)\\b/.test(text)
  ) return "AUTOMATE";

  if (
    /\\b(open|close|start|stop|control|launch|run|kholo|khol do|band karo|chalu karo|rok do|control karo)\\b/.test(text)
  ) return "CONTROL";

  if (
    /\\b(do it|execute|send|publish|delete|submit|perform|carry out|chalao|bhejo|publish karo|delete karo|kar do|jama karo)\\b/.test(text)
  ) return "EXECUTE";

  if (
    text.endsWith("?") ||
    /\\b(what|why|how|when|where|who|which|kya|kyun|kyu|kaise|kab|kahan|kidhar|kaun|kaunsa|kaunsi)\\b/.test(text)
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
