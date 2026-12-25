import { FounderCommandEngine } from "@/core/founder/command-engine";

function main(): void {
  const engine = new FounderCommandEngine();
  const command = engine.create("HAPPY, API Making System bana do");

  if (!command.id.startsWith("fcmd_")) throw new Error("Founder command ID was not generated.");
  if (command.mode !== "BUILD") throw new Error(`Expected BUILD mode, received ${command.mode}.`);
  if (command.createdBy !== "FOUNDER") throw new Error("Command creator must be FOUNDER.");

  const result = engine.acknowledge(command);
  if (!result.success || result.nextAction !== "UNDERSTAND") {
    throw new Error("Founder command must be acknowledged and enter UNDERSTAND first.");
  }

  for (const input of ["Open the browser", "Browser kholo", "ब्राउज़र खोलो", "App band karo"]) {
    const detected = engine.create(input);
    if (detected.mode !== "CONTROL") throw new Error(`Founder CONTROL intent failed for "${input}": ${detected.mode}`);
    if (!detected.requiresApproval) throw new Error(`CONTROL command must require persisted approval: "${input}"`);
  }

  for (const input of ["Delete this project", "file hatao", "डेटा मिटाओ"]) {
    const detected = engine.create(input);
    if (detected.mode !== "MODIFY" || !detected.requiresApproval) {
      throw new Error(`Destructive command must be classified as approval-gated MODIFY: "${input}"`);
    }
  }

  for (const input of [
    "Verify and delete this file",
    "Check this folder then remove it",
    "Analyze and open the browser",
    "Research this then start the worker",
    "डेटा जांचो और मिटाओ",
    "फाइल समझो फिर हटाओ",
  ]) {
    const detected = engine.create(input);
    const expected = /delete|remove|मिटाओ|हटाओ/i.test(input) ? "MODIFY" : "CONTROL";
    if (detected.mode !== expected || !detected.requiresApproval) {
      throw new Error(`Mixed high-risk intent must retain approval gate for "${input}": ${detected.mode}`);
    }
  }

  const delivery = engine.create("Prepare the delivery plan");
  if (delivery.mode === "DEPLOY") throw new Error("The word delivery must not be misclassified as deployment.");

  const deploy = engine.create("Deploy the staging build");
  if (deploy.mode !== "DEPLOY" || !deploy.requiresApproval) throw new Error("Deployment must require approval.");

  console.log("Founder command test: PASS");
  console.log({ commandIdGenerated: true, mode: command.mode, controlApprovalGate: true, destructiveIntentGate: true, deploymentGate: true, deliveryFalsePositiveRejected: true });
}

try { main(); } catch (error) { console.error(error); process.exit(1); }
