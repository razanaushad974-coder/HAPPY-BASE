import { createAwsEcsPostgresHappyWorker, runAwsEcsPostgresHappyWorkerProcess } from "./aws-ecs-postgres-happy-worker";
import { createProductionAwsEcsPostgresWorkerRuntime } from "./aws-ecs-postgres-worker-runtime";
import { loadAwsEcsWorkerEnvironment } from "./aws-ecs-worker-environment";
import { createAiOnlyExecutionEngine } from "../execution/ai-only-worker-engine";

/** Staging-only composition: capabilities, DB login, and environment are pinned by the trusted config loader. */
async function main(): Promise<void> {
  const configuration = loadAwsEcsWorkerEnvironment();
  const runtime = await createProductionAwsEcsPostgresWorkerRuntime(configuration.runtime);
  try {
    const worker = createAwsEcsPostgresHappyWorker({
      runtime,
      // The ECS profile is deliberately AI-only. Pass the real HAPPY
      // ExecutionEngine explicitly; the worker factory rejects missing or
      // ambiguous execution providers rather than silently running a no-op.
      executionEngine: createAiOnlyExecutionEngine(),
      leaseMilliseconds: configuration.leaseMilliseconds,
    });

    const result = await runAwsEcsPostgresHappyWorkerProcess({
      worker,
      idleDelayMilliseconds: configuration.idleDelayMilliseconds,
      maximumTenantScopesPerPoll: configuration.maximumTenantScopesPerPoll,
      maximumConsecutiveFailures: 8,
    });

    if (result.reason !== "ABORTED") {
      process.exitCode = 1;
      console.error("HAPPY_ECS_WORKER_STOPPED", result.reason);
    }
  } finally {
    // Release PostgreSQL pool sockets on graceful shutdown and on every
    // post-startup composition/worker failure; otherwise ECS can hang during
    // task termination or retain connections after the worker has stopped.
    await runtime.close();
  }
}

main().catch((error: unknown) => {
  // Do not print raw error messages, connection strings, tokens, or secrets.
  const category = error instanceof Error ? error.name : "UNKNOWN";
  const message = error instanceof Error ? error.message : "";
  // Only emit stable uppercase error codes; never print arbitrary exception
  // text that could contain credentials, connection strings, or secret data.
  const safeCode = /^[A-Z0-9_:-]{1,160}$/.test(message) ? message : category;
  console.error("HAPPY_ECS_WORKER_FAILED_CLOSED", category, safeCode);
  process.exitCode = 1;
});
