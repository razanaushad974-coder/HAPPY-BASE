import assert from "node:assert/strict";
import { readBoundedJsonRequest } from "../../../core/founder-os/bounded-json-request";

async function main(): Promise<void> {
  const valid = new Request("https://happy.test/api", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ organizationId: "org", label: "नमस्ते" }),
  });
  const parsed = await readBoundedJsonRequest(valid, 128);
  assert(parsed.ok, "A valid bounded JSON body must parse.");
  assert.deepEqual(parsed.value, { organizationId: "org", label: "नमस्ते" });

  const fragmentedText = new TextEncoder().encode('{"safe":true}');
  const fragmented = new Request("https://happy.test/api", {
    method: "POST",
    ...({
      duplex: "half",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of fragmentedText) controller.enqueue(new Uint8Array([byte]));
          controller.close();
        },
      }),
    } as RequestInit & { duplex: "half" }),
  });
  const fragmentedParsed = await readBoundedJsonRequest(fragmented, 32);
  assert(fragmentedParsed.ok, "JSON split into many small chunks must parse.");
  assert.deepEqual(fragmentedParsed.value, { safe: true });

  await assert.rejects(
    () => readBoundedJsonRequest(new Request("https://happy.test/api", { method: "POST", body: "{}" }), 0),
    /INVALID_REQUEST_BODY_LIMIT/,
  );

  const declaredOversize = new Request("https://happy.test/api", {
    method: "POST",
    headers: { "content-length": "129" },
    body: "{}",
  });
  assert.deepEqual(await readBoundedJsonRequest(declaredOversize, 128), {
    ok: false,
    reason: "TOO_LARGE",
  });

  const streamedOversize = new Request("https://happy.test/api", {
    method: "POST",
    ...({
      duplex: "half",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('"'.padEnd(65, "x")));
          controller.close();
        },
      }),
    } as RequestInit & { duplex: "half" }),
  });
  assert.deepEqual(await readBoundedJsonRequest(streamedOversize, 64), {
    ok: false,
    reason: "TOO_LARGE",
  });

  const malformed = new Request("https://happy.test/api", {
    method: "POST",
    body: "{invalid",
  });
  assert.deepEqual(await readBoundedJsonRequest(malformed, 128), {
    ok: false,
    reason: "INVALID_JSON",
  });

  const invalidUtf8 = new Request("https://happy.test/api", {
    method: "POST",
    ...({
      duplex: "half",
      body: new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0xc3, 0x28]));
          controller.close();
        },
      }),
    } as RequestInit & { duplex: "half" }),
  });
  assert.deepEqual(await readBoundedJsonRequest(invalidUtf8, 128), {
    ok: false,
    reason: "INVALID_JSON",
  });

  console.log("Founder bounded JSON request tests passed.");
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
