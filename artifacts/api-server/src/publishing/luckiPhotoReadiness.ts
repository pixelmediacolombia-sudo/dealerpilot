const PHOTO_PROBE_TIMEOUT_MS = 4_000;
const PHOTO_PROBE_SUCCESS_CACHE_MS = 10 * 60_000;
const PHOTO_PROBE_FAILURE_CACHE_MS = 2 * 60_000;
const MAX_PHOTO_BYTES = 25 * 1024 * 1024;
const MAX_CACHED_PHOTO_PROBES = 1_024;
const DEFAULT_CONCURRENCY = 4;

type PhotoFetcher = (input: string, init?: RequestInit) => Promise<Response>;

type ProbeCacheEntry = {
  ok: boolean;
  reason: string | null;
  expiresAt: number;
};

export type LuckiPhotoReadiness = {
  ready: boolean;
  totalPhotos: number;
  downloadablePhotos: number;
  failedUrls: string[];
  reason: string | null;
};

const photoProbeCache = new Map<string, ProbeCacheEntry>();

function cacheProbe(url: string, result: ProbeCacheEntry): ProbeCacheEntry {
  if (!photoProbeCache.has(url) && photoProbeCache.size >= MAX_CACHED_PHOTO_PROBES) {
    const now = Date.now();
    for (const [key, entry] of photoProbeCache) {
      if (entry.expiresAt <= now) photoProbeCache.delete(key);
    }
    while (photoProbeCache.size >= MAX_CACHED_PHOTO_PROBES) {
      const oldest = photoProbeCache.keys().next().value;
      if (oldest === undefined) break;
      photoProbeCache.delete(oldest);
    }
  }
  photoProbeCache.set(url, result);
  return result;
}

async function countPhotoBytes(response: Response): Promise<number> {
  if (!response.body) return 0;
  const reader = response.body.getReader();
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return bytes;
      bytes += value.byteLength;
      if (bytes > MAX_PHOTO_BYTES) {
        await reader.cancel();
        return bytes;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

function uniquePhotoUrls(images: Array<{ url: string }>): string[] {
  return [...new Set(images.map((image) => image.url.trim()).filter(Boolean))];
}

async function probePhotoUrl(
  url: string,
  fetcher: PhotoFetcher,
  timeoutMs: number,
): Promise<ProbeCacheEntry> {
  const cached = photoProbeCache.get(url);
  if (cached && cached.expiresAt > Date.now()) return cached;
  if (cached) photoProbeCache.delete(url);

  if (!/^https?:\/\//i.test(url)) {
    const result = { ok: false, reason: "photo URL is not absolute HTTP(S)", expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS };
    return cacheProbe(url, result);
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs * 3 + 900);
  let response: Response | null = null;
  let lastError: unknown = null;
  const retryDelaysMs = [0, 300, 600];
  try {
    for (let attempt = 0; attempt < retryDelaysMs.length; attempt++) {
      if (retryDelaysMs[attempt]! > 0) {
        await new Promise((resolve) => setTimeout(resolve, retryDelaysMs[attempt]!));
      }
      try {
        response = await fetcher(url, {
          method: "GET",
          redirect: "follow",
          signal: controller.signal,
          headers: {
            "User-Agent": "Mozilla/5.0 (compatible; DealerPilotBot/1.0)",
            "Accept": "image/avif,image/webp,image/apng,image/*,*/*;q=0.8",
          },
        });
        lastError = null;
      } catch (error) {
        lastError = error;
      }

      if (!lastError && response?.ok) break;
      const retryableStatus = response != null && [429, 502, 503, 504].includes(response.status);
      if (attempt < retryDelaysMs.length - 1 && (lastError || retryableStatus)) continue;
      break;
    }

    if (lastError) throw lastError;
    if (!response) throw new Error("photo request returned no response");
    if (!response.ok) {
      const result = {
        ok: false,
        reason: `photo returned HTTP ${response.status}`,
        expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS,
      };
      return cacheProbe(url, result);
    }

    const contentType = response.headers.get("content-type")?.toLowerCase() ?? "";
    if (contentType && !contentType.startsWith("image/")) {
      const result = {
        ok: false,
        reason: `photo returned invalid content type ${contentType}`,
        expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS,
      };
      return cacheProbe(url, result);
    }

    const contentLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_PHOTO_BYTES) {
      const result = {
        ok: false,
        reason: `photo exceeds ${MAX_PHOTO_BYTES / (1024 * 1024)} MB download limit`,
        expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS,
      };
      return cacheProbe(url, result);
    }

    const bytes = await countPhotoBytes(response);
    if (bytes === 0) {
      const result = { ok: false, reason: "photo response was empty", expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS };
      return cacheProbe(url, result);
    }
    if (bytes > MAX_PHOTO_BYTES) {
      const result = {
        ok: false,
        reason: `photo exceeds ${MAX_PHOTO_BYTES / (1024 * 1024)} MB download limit`,
        expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS,
      };
      return cacheProbe(url, result);
    }

    const result = { ok: true, reason: null, expiresAt: Date.now() + PHOTO_PROBE_SUCCESS_CACHE_MS };
    return cacheProbe(url, result);
  } catch (error) {
    const reason = error instanceof Error && error.name === "AbortError"
      ? `photo download timed out after ${timeoutMs}ms`
      : `photo download failed: ${error instanceof Error ? error.message : String(error)}`;
    const result = { ok: false, reason, expiresAt: Date.now() + PHOTO_PROBE_FAILURE_CACHE_MS };
    return cacheProbe(url, result);
  } finally {
    if (response?.body && !response.bodyUsed) {
      void response.body.cancel().catch(() => {});
    }
    controller.abort();
    clearTimeout(timeout);
  }
}

async function mapWithConcurrency<T, R>(
  values: T[],
  concurrency: number,
  worker: (value: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(values.length);
  let nextIndex = 0;
  const run = async () => {
    while (true) {
      const index = nextIndex++;
      if (index >= values.length) return;
      results[index] = await worker(values[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, values.length) }, run));
  return results;
}

/**
 * Lucki-only preflight for the exact failure observed in Marketplace:
 * inventory can contain ten rows while one or more source URLs cannot be
 * downloaded by the publisher. This deliberately does not run for Alpha.
 */
export async function checkLuckiPhotoSetDownloadable(
  images: Array<{ url: string }>,
  options: {
    fetcher?: PhotoFetcher;
    timeoutMs?: number;
    concurrency?: number;
  } = {},
): Promise<LuckiPhotoReadiness> {
  const totalPhotos = images.length;
  const urls = uniquePhotoUrls(images);
  if (totalPhotos < 10) {
    return {
      ready: false,
      totalPhotos,
      downloadablePhotos: 0,
      failedUrls: urls,
      reason: `Lucki requires all source photos and at least 10 photos; only ${totalPhotos} photo(s) are present`,
    };
  }

  const fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const probeResults = await mapWithConcurrency(
    urls,
    options.concurrency ?? DEFAULT_CONCURRENCY,
    (url) => probePhotoUrl(url, fetcher, options.timeoutMs ?? PHOTO_PROBE_TIMEOUT_MS),
  );
  const failedUrls = urls.filter((_, index) => !probeResults[index]?.ok);
  const downloadablePhotos = images.filter((image) => {
    const index = urls.indexOf(image.url.trim());
    return index >= 0 && probeResults[index]?.ok;
  }).length;

  if (downloadablePhotos !== totalPhotos) {
    return {
      ready: false,
      totalPhotos,
      downloadablePhotos,
      failedUrls,
      reason: `Lucki photo preflight failed: ${downloadablePhotos} of ${totalPhotos} source photos are downloadable`,
    };
  }

  return { ready: true, totalPhotos, downloadablePhotos, failedUrls: [], reason: null };
}

export function clearLuckiPhotoProbeCache(): void {
  photoProbeCache.clear();
}
