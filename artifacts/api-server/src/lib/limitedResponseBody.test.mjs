import assert from "node:assert/strict";
import { test } from "node:test";
import { readLimitedResponseBuffer, ResponseBodyTooLargeError } from "./limitedResponseBody.ts";

test("limited response reader accepts a body at the byte limit", async () => {
  const result = await readLimitedResponseBuffer(new Response(new Uint8Array([1, 2, 3])), 3);
  assert.deepEqual([...result], [1, 2, 3]);
});

test("limited response reader cancels an oversized stream", async () => {
  let pulls = 0;
  let cancelled = false;
  const body = new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    readLimitedResponseBuffer(new Response(body), 2_048),
    ResponseBodyTooLargeError,
  );
  assert.equal(cancelled, true);
  assert.ok(pulls <= 4, `stream pulled ${pulls} chunks`);
});

test("limited response reader rejects oversized content length before reading", async () => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  await assert.rejects(
    readLimitedResponseBuffer(new Response(body, { headers: { "content-length": "3" } }), 2),
    ResponseBodyTooLargeError,
  );
  assert.equal(cancelled, true);
});
