import { parseCommand } from "@/core/command/parser";

const result = parseCommand("Create a website for my business");

if (result.command.mode !== "CREATE") {
  throw new Error(
    `Command parser failed. Expected CREATE, received ${result.command.mode}`,
  );
}

if (result.command.normalizedInput !== "Create a website for my business") {
  throw new Error("Command normalization failed.");
}

const empty = parseCommand("   ");

if (!empty.requiresClarification) {
  throw new Error("Empty command should require clarification.");
}


const hinglishCreate = parseCommand("Mere business ke liye website banao");
if (hinglishCreate.command.mode !== "CREATE") {
  throw new Error(`Hinglish CREATE intent failed: ${hinglishCreate.command.mode}`);
}

const hindiResearch = parseCommand("Mere liye competitor ki jankari nikalo");
if (hindiResearch.command.mode !== "RESEARCH") {
  throw new Error(`Hindi RESEARCH intent failed: ${hindiResearch.command.mode}`);
}

const hinglishModify = parseCommand("Is design ko theek karo");
if (hinglishModify.command.mode !== "MODIFY") {
  throw new Error(`Hinglish MODIFY intent failed: ${hinglishModify.command.mode}`);
}

const hindiExecute = parseCommand("Report client ko bhejo");
if (hindiExecute.command.mode !== "EXECUTE") {
  throw new Error(`Hindi EXECUTE intent failed: ${hindiExecute.command.mode}`);
}

const hinglishAutomate = parseCommand("Har din report generate karo");
if (hinglishAutomate.command.mode !== "AUTOMATE") {
  throw new Error(`Hinglish AUTOMATE intent failed: ${hinglishAutomate.command.mode}`);
}

const devanagariCreate = parseCommand("Mere liye website बनाओ");
if (devanagariCreate.command.mode !== "CREATE") {
  throw new Error(`Devanagari CREATE intent failed: ${devanagariCreate.command.mode}`);
}

const devanagariResearch = parseCommand("Competitor को ढूंढो");
if (devanagariResearch.command.mode !== "RESEARCH") {
  throw new Error(`Devanagari RESEARCH intent failed: ${devanagariResearch.command.mode}`);
}

const devanagariModify = parseCommand("Is file ko ठीक करो");
if (devanagariModify.command.mode !== "MODIFY") {
  throw new Error(`Devanagari MODIFY intent failed: ${devanagariModify.command.mode}`);
}

const devanagariExecute = parseCommand("Report भेजो");
if (devanagariExecute.command.mode !== "EXECUTE") {
  throw new Error(`Devanagari EXECUTE intent failed: ${devanagariExecute.command.mode}`);
}

const controlEnglish = parseCommand("Open the browser");
if (controlEnglish.command.mode !== "CONTROL") {
  throw new Error(`English CONTROL intent failed: ${controlEnglish.command.mode}`);
}

const controlHinglish = parseCommand("Browser kholo");
if (controlHinglish.command.mode !== "CONTROL") {
  throw new Error(`Hinglish CONTROL intent failed: ${controlHinglish.command.mode}`);
}

const controlHindi = parseCommand("ब्राउज़र खोलो");
if (controlHindi.command.mode !== "CONTROL") {
  throw new Error(`Devanagari CONTROL intent failed: ${controlHindi.command.mode}`);
}

const devanagariAutomate = parseCommand("हर दिन report banao");
if (devanagariAutomate.command.mode !== "AUTOMATE") {
  throw new Error(`Devanagari AUTOMATE intent failed: ${devanagariAutomate.command.mode}`);
}

console.log("Command engine Hindi/Hinglish intent tests: PASS");
console.log("Command engine test: PASS");
console.log(result);
