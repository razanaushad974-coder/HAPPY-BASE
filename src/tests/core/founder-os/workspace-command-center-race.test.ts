import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const source = readFileSync("src/app/workspace/workspace-command-center.tsx", "utf8");
const understandStart = source.indexOf("  async function understand(");
const createStart = source.indexOf("  async function createMission()");
const renderStart = source.indexOf("\n  return (", createStart);
assert.ok(understandStart >= 0 && createStart > understandStart && renderStart > createStart);

const understand = source.slice(understandStart, createStart);
const createMission = source.slice(createStart, renderStart);

assert.match(source, /const requestVersionRef = useRef\(0\)/);
assert.match(source, /previousTenantKey\.current !== tenantKey|previousTenantKey\.current === tenantKey/);
assert.match(source, /requestVersionRef\.current \+= 1/);
assert.match(understand, /const requestVersion = \+\+requestVersionRef\.current/);
assert.match(understand, /if \(requestVersion !== requestVersionRef\.current\) return/);
assert.match(understand, /if \(requestVersion === requestVersionRef\.current\) setLoading\(false\)/);
assert.match(createMission, /const requestVersion = \+\+requestVersionRef\.current/);
assert.match(createMission, /if \(requestVersion !== requestVersionRef\.current\) return/);
assert.match(createMission, /if \(requestVersion === requestVersionRef\.current\) setLoading\(false\)/);
assert.match(createMission, /if \(requestVersion === requestVersionRef\.current\) \{/,
  "A stale mission-creation response must not update the newly selected tenant's UI.");

console.log("Workspace command context-race contract: PASS");
