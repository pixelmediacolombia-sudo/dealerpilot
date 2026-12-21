import assert from "node:assert/strict";
import { test } from "node:test";
import {
  checkLuckiPhotoSetDownloadable,
  clearLuckiPhotoProbeCache,
} from "./luckiPhotoReadiness.ts";

function images(count = 10) {
  return Array.from({ length: count }, (_, index) => ({
    url: `https://cdn.example.test/vehicle/photo-${index + 1}.jpg`,
  }));
}

function imageResponse() {
  return new Response(new Uint8Array([1, 2, 3]), {
    status: 200,
    headers: { "content-type": "image/jpeg" },
  });
}

test("Lucki photo preflight accepts a complete downloadable set", async () => {
  clearLuckiPhotoProbeCache();
  const result = await checkLuckiPhotoSetDownloadable(images(), {
    fetcher: async () => imageResponse(),
  });

  assert.equal(result.ready, true);
  assert.equal(result.totalPhotos, 10);
  assert.equal(result.downloadablePhotos, 10);
  assert.deepEqual(result.failedUrls, []);
});

test("Lucki photo preflight rejects a set with one unavailable photo", async () => {
  clearLuckiPhotoProbeCache();
  const result = await checkLuckiPhotoSetDownloadable(images(), {
    fetcher: async (url) => url.endsWith("photo-10.jpg")
      ? new Response(null, { status: 404 })
      : imageResponse(),
  });

  assert.equal(result.ready, false);
  assert.equal(result.downloadablePhotos, 9);
  assert.match(result.reason ?? "", /9 of 10/);
  assert.deepEqual(result.failedUrls, ["https://cdn.example.test/vehicle/photo-10.jpg"]);
});

test("Lucki photo preflight rejects fewer than ten source photos before probing", async () => {
  clearLuckiPhotoProbeCache();
  let calls = 0;
  const result = await checkLuckiPhotoSetDownloadable(images(9), {
    fetcher: async () => {
      calls++;
      return imageResponse();
    },
  });

  assert.equal(result.ready, false);
  assert.equal(result.downloadablePhotos, 0);
  assert.equal(calls, 0);
  assert.match(result.reason ?? "", /at least 10/);
});

test("Lucki photo preflight rejects non-image responses", async () => {
  clearLuckiPhotoProbeCache();
  const result = await checkLuckiPhotoSetDownloadable(images(), {
    fetcher: async (url) => url.endsWith("photo-1.jpg")
      ? new Response("not an image", { status: 200, headers: { "content-type": "text/html" } })
      : imageResponse(),
  });

  assert.equal(result.ready, false);
  assert.equal(result.downloadablePhotos, 9);
  assert.match(result.reason ?? "", /9 of 10/);
});

test("Lucki photo preflight stops an oversized stream without buffering the image", async () => {
  clearLuckiPhotoProbeCache();
  let pulls = 0;
  let cancelled = false;
  const oversized = new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array(1024 * 1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await checkLuckiPhotoSetDownloadable(images(), {
    fetcher: async (url) => url.endsWith("photo-1.jpg")
      ? new Response(oversized, { headers: { "content-type": "image/jpeg" } })
      : imageResponse(),
  });

  assert.equal(result.ready, false);
  assert.deepEqual(result.failedUrls, ["https://cdn.example.test/vehicle/photo-1.jpg"]);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 28, `stream pulled ${pulls} MB`);
});

test("Lucki photo preflight rejects an oversized content length before reading the body", async () => {
  clearLuckiPhotoProbeCache();
  let pulls = 0;
  let cancelled = false;
  const oversized = new ReadableStream({
    pull(controller) {
      pulls++;
      controller.enqueue(new Uint8Array([1]));
    },
    cancel() {
      cancelled = true;
    },
  });
  const result = await checkLuckiPhotoSetDownloadable(images(), {
    fetcher: async (url) => url.endsWith("photo-1.jpg")
      ? new Response(oversized, { headers: { "content-type": "image/jpeg", "content-length": String(26 * 1024 * 1024) } })
      : imageResponse(),
  });

  assert.equal(result.ready, false);
  assert.equal(cancelled, true);
  assert.ok(pulls <= 1, `stream pulled ${pulls} chunks`);
});

test("Lucki photo preflight evicts old probe results when the cache is full", async () => {
  clearLuckiPhotoProbeCache();
  let calls = 0;
  const fetcher = async () => {
    calls++;
    return imageResponse();
  };
  const batch = (n) => images().map((image) => ({ url: image.url.replace("/vehicle/", `/vehicle/${n}/`) }));
  for (let n = 0; n < 103; n++) {
    assert.equal((await checkLuckiPhotoSetDownloadable(batch(n), { fetcher })).ready, true);
  }
  assert.equal(calls, 1_030);
  assert.equal((await checkLuckiPhotoSetDownloadable(batch(0), { fetcher })).ready, true);
  assert.equal(calls, 1_040);
});
