import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { HappyOrchestrator } from "../../../core/orchestration/orchestrator";
import { InMemoryTenantPersistenceAdapter } from "../../../core/persistence/adapters/in-memory-tenant-adapter";

async function main(): Promise<void> {
  const testDirectory = join(process.cwd(), ".happy-durable-pipeline-fail-closed-test");
  const stateFile = join(testDirectory, "orchestration-state.json");
  if (existsSync(testDirectory)) rmSync(testDirectory, { recursive: true, force: true });

  const orchestrator = new HappyOrchestrator(
    stateFile,
    undefined,
    new InMemoryTenantPersistenceAdapter(),
  );

  const result = await orchestrator.run({
    id: "durable-pipeline-must-not-fallback",
    command: "remember this command",
    organizationId: "org-durable",
    workspaceId: "workspace-durable",
    userId: "user-durable",
    source: "TEXT",
    approved: false,
    createdAt: new Date().toISOString(),
  }, {
    authenticatedActorUserId: "user-durable",
    organizationId: "org-durable",
    workspaceId: "workspace-durable",
  });

  if (result.status !== "NOT_YET_CONNECTED" || result.currentStage !== "PERSIST") {
    throw new Error("Durable pipeline must fail closed until async pipeline composition is connected.");
  }
  if (result.persisted || result.evidenceIds.length !== 0) {
    throw new Error("A disconnected durable pipeline must not claim persistence or evidence.");
  }
  if (result.trace.stages.some((stage) => stage.stage !== "PERSIST")) {
    throw new Error("No pipeline stage may run before durable persistence composition is ready.");
  }
  if (existsSync(stateFile)) {
    throw new Error("Durable mode unexpectedly created a legacy JSON state file.");
  }

  if (existsSync(testDirectory)) rmSync(testDirectory, { recursive: true, force: true });
  console.log("Durable pipeline fail-closed regression: PASS");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
