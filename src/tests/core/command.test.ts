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
  throw new Error(`Hinglish create intent failed: ${hinglishCreate.command.mode}`);
}

const hindiResearch = parseCommand("Mere product ke baare mein jaankari dhoondo");
if (hindiResearch.command.mode !== "RESEARCH") {
  throw new Error(`Hindi research intent failed: ${hindiResearch.command.mode}`);
}

const hinglishModify = parseCommand("Is design ko thoda sudharo");
if (hinglishModify.command.mode !== "MODIFY") {
  throw new Error(`Hinglish modify intent failed: ${hinglishModify.command.mode}`);
}

const hindiQuestion = parseCommand("HAPPY memory kaise kaam karti hai?");
if (hindiQuestion.command.mode !== "ASK") {
  throw new Error(`Hindi question intent failed: ${hindiQuestion.command.mode}`);
}

const control = parseCommand("Browser kholo");
if (control.command.mode !== "CONTROL") {
  throw new Error(`Hindi control intent failed: ${control.command.mode}`);
}

console.log("Command engine test: PASS");
console.log(result);
