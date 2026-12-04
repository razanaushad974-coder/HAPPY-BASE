export type BoundedJsonRequestResult =
  | { ok: true; value: unknown }
  | { ok: false; reason: "TOO_LARGE" | "INVALID_JSON" };

/**
 * Reads and parses JSON with a hard byte ceiling enforced while streaming.
 * A single fixed-size buffer avoids retaining attacker-controlled chunk arrays.
 */
export async function readBoundedJsonRequest(
  request: Pick<Request, "headers" | "body">,
  maxBytes: number,
): Promise<BoundedJsonRequestResult> {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new Error("INVALID_REQUEST_BODY_LIMIT");
  }

  const declaredLength = request.headers.get("content-length");
  if (declaredLength && /^\d+$/.test(declaredLength) &&
      Number(declaredLength) > maxBytes) {
    return { ok: false, reason: "TOO_LARGE" };
  }

  if (!request.body) return { ok: false, reason: "INVALID_JSON" };

  const buffer = new Uint8Array(maxBytes);
  const reader = request.body.getReader();
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (value.byteLength > maxBytes - totalBytes) {
        await reader.cancel().catch(() => undefined);
        return { ok: false, reason: "TOO_LARGE" };
      }
      buffer.set(value, totalBytes);
      totalBytes += value.byteLength;
    }
  } catch {
    return { ok: false, reason: "INVALID_JSON" };
  } finally {
    reader.releaseLock();
  }

  try {
    const decoded = new TextDecoder("utf-8", { fatal: true })
      .decode(buffer.subarray(0, totalBytes));
    return { ok: true, value: JSON.parse(decoded) as unknown };
  } catch {
    return { ok: false, reason: "INVALID_JSON" };
  }
}
