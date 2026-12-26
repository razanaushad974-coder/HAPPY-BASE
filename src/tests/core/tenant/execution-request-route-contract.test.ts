import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const route = readFileSync("src/app/api/execution/requests/route.ts", "utf8");

assert.match(route, /function canonicalJson\(value: unknown\): string \| null/);
assert.match(route, /Object\.keys\(item\)\.sort\(\)/);
assert.match(route, /canonicalJson\(persisted\.input\) !== canonicalJson\(input\)/,
  "Idempotency replay must compare the complete persisted input with the submitted input.");
assert.match(route, /canonicalJson\(persistedRecord\.executionRequest\.targetReference \?\? null\) !== canonicalJson\(targetReference \?\? null\)/,
  "Idempotency replay must compare the persisted target reference.");
assert.match(route, /dispatch: "NOT_DISPATCHED"/,
  "Creating an execution request must never imply that work was dispatched.");

console.log("Execution request route replay-envelope contract: PASS");
