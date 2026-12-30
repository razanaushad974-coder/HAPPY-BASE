import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const entrypoint = readFileSync("src/core/mission/aws-ecs-entrypoint.ts", "utf8");

// The production ECS entrypoint must provide the real, deliberately narrow
// AI execution engine. The worker factory correctly rejects a missing provider;
// without this wiring, the container starts and immediately fails closed.
assert.match(entrypoint, /import \{ createAiOnlyExecutionEngine \} from "\.\.\/execution\/ai-only-worker-engine"/);
assert.match(entrypoint, /createAwsEcsPostgresHappyWorker\(\{[\s\S]*?executionEngine:\s*createAiOnlyExecutionEngine\(\)/);
assert.doesNotMatch(entrypoint, /createAwsEcsPostgresHappyWorker\(\{[\s\S]*?provider:\s*undefined/);

// The PostgreSQL pool must close after graceful abort and all post-startup failures.
assert.match(entrypoint, /try\\s*\\{[\\s\\S]*?runAwsEcsPostgresHappyWorkerProcess\\([\\s\\S]*?finally\\s*\\{[\\s\\S]*?await runtime\\.close\\(\\)/);

console.log("AWS ECS entrypoint execution-engine composition: PASS");
