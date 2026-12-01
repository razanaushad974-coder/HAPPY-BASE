import { parseCommand } from "@/core/command/parser";

const result = parseCommand("Create a website for my business");

if (result.command.mode !== "CREATE") {
  throw new Error(
    "Command parser failed. Expected CREATE, received " + result.command.mode,
  );
}

if (result.command.normalizedInput !== "Create a website for my business") {
  throw new Error("Command normalization failed.");
}

const cases = [
  ["ye wala banao", "CREATE"],
  ["isko update karo", "MODIFY"],
  ["mere liye research karo", "RESEARCH"],
  ["browser kholo", "CONTROL"],
  ["har din report bhejna", "AUTOMATE"],
  ["file delete kar do", "EXECUTE"],
  ["mujhe batao kya hua?", "ASK"],
  ["इसका डिज़ाइन बनाओ", "CREATE"],
  ["इसे बदल दो", "MODIFY"],
  ["जानकारी खोजो", "RESEARCH"],
  ["ब्राउज़र खोलो", "CONTROL"],
  ["हर दिन रिपोर्ट भेजो", "AUTOMATE"],
  ["यह क्या है?", "ASK"],
] as const;

for (const [input, expected] of cases) {
  const parsed = parseCommand(input);
  if (parsed.command.mode !== expected) {
    throw new Error(
      'Intent routing failed for "' + input + '". Expected ' +
      expected + ", received " + parsed.command.mode + ".",
    );
  }
}

const normalized = parseCommand("  HAPPY   ko   complete   karo  ");
if (normalized.command.normalizedInput !== "HAPPY ko complete karo") {
  throw new Error("Whitespace normalization failed.");
}

const negatedCases = [
  "don't delete the file",
  "do not send the report",
  "file delete mat karna",
  "report mat bhejo",
  "फाइल मत हटाओ",
  "फाइल मत हटाना",
  "फाइल मत मिटाना",
  "फाइल मत बदलना",
  "रिपोर्ट नहीं भेजना",
] as const;

for (const input of negatedCases) {
  const parsed = parseCommand(input);
  if (
    parsed.command.mode !== "PLAN" ||
    !parsed.requiresClarification ||
    !parsed.clarificationReason?.includes("negation")
  ) {
    throw new Error(
      'Negated action must fail closed for "' + input + '".',
    );
  }
}

const empty = parseCommand("   ");
if (!empty.requiresClarification) {
  throw new Error("Empty command should require clarification.");
}

console.log("Command engine English/Hindi/Hinglish tests: PASS");
