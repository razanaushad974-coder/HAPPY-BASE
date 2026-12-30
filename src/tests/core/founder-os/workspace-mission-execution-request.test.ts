import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const board = readFileSync("src/app/workspace/workspace-mission-board.tsx", "utf8");
const route = readFileSync("src/app/api/execution/requests/route.ts", "utf8");

assert.ok(board.includes('fetch("/api/execution/requests"'));
assert.ok(board.includes('"Idempotency-Key"'));
assert.ok(board.includes("useRef<{ fingerprint: string; key: string } | null>(null)"));
assert.ok(board.includes("idempotencyRef.current.fingerprint !== serializedBody"));
assert.ok(board.includes("key: \"workspace-task:\" + crypto.randomUUID()"));
assert.ok(board.includes('"Idempotency-Key": idempotencyRef.current.key'));
assert.ok(board.includes("body: serializedBody"));
assert.ok(board.includes("idempotencyRef.current = null"));
assert.ok(board.includes("EXECUTION_REQUEST_RESPONSE_UNVERIFIED"));
assert.ok(board.includes("missionId,"));
assert.ok(board.includes("taskId: task.id"));
assert.ok(board.includes("action: task.action"));
assert.ok(board.includes("targetReference: task.targetReference ?? null"));
assert.ok(board.includes("capability,"));
assert.ok(board.includes("input: task.executionInput"));
assert.ok(board.includes("task.executionInput"));
assert.ok(board.includes("TASK_EXECUTION_CONTRACT_MISSING"));
assert.ok(board.includes('mission.status === "READY"'));
assert.ok(board.includes('task.status === "READY" || task.status === "PENDING"'));
assert.ok(board.includes('task.dependencyIds.every((dependencyId) => graph.tasks.some((candidate) => candidate.id === dependencyId && candidate.status === "COMPLETED"))'));
assert.ok(board.includes('payload.dispatch !== "NOT_DISPATCHED"'));
assert.ok(board.includes('requestStatus?.approvalStatus !== "PENDING"'));
assert.ok(board.includes('window.setInterval(() => void poll(), 15_000)'));
assert.ok(board.includes('window.clearInterval(timer)'));
assert.ok(board.includes('if (!active || inFlight) return'));
assert.ok(route.includes('dispatch: "NOT_DISPATCHED"'));
assert.ok(route.includes("canonicalJson(persisted.input) !== canonicalJson(input)"));
assert.ok(route.includes("persisted.action !== action"));

console.log("Workspace mission-to-execution-request contract: PASS");
