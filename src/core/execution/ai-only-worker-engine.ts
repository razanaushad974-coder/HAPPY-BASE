import { AIExecutionAdapter } from "./ai-execution-adapter";
import { ExecutionEngine } from "./engine";
import { ExecutionAdapterRegistry } from "./registry";

/**
 * Creates a deliberately narrow worker engine. It registers only AI; every
 * other execution capability resolves to NOT_YET_CONNECTED. Database-side
 * claim filtering and the worker principal/tenant-grant allowlists must also
 * be restricted to AI before this engine is started in a worker process.
 */
export function createAiOnlyExecutionEngine(): ExecutionEngine {
  const registry = new ExecutionAdapterRegistry();
  registry.register(new AIExecutionAdapter());
  return new ExecutionEngine(registry);
}
