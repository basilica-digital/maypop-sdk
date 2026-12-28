// @ts-nocheck -- Compiled for a service-worker global rather than a Window.
/**
 * Per-app-instance cache worker for `window.maypop`.
 *
 * Registered by the SDK (`v1.js`) from inside the sandboxed app iframe, at
 * the app's OWN origin (`{appId}.<apps suffix>` or `b-{bundleId}...`)
 * — never cross-origin, since service worker registration requires the
 * script to be same-origin with the registering document. Nothing serves
 * this path as a real file: `/_maypop-sw.js` is a reserved name the apps-host
 * dispatch answers directly (see `app_hosts.rs`), before bundle resolution.
 *
 * What it does: intercepts fetches to `/_upload/{cid}` — a path that ALSO
 * isn't a real route; the SW answers it entirely itself. `cid` is
 * content-addressed (its bytes never change), so a plain GET is cache-first,
 * exactly like the main frontend's `uploads-sw.js` does for its own
 * `/_uploads/{cid}`. A GET carrying a `Range` header (audio/video seeking)
 * is never cached — it's fetched fresh every time so native seek/scrub keeps
 * working — but it's still intercepted here, since nothing else would answer
 * it either.
 *
 * Fetching the underlying bytes needs a signed GCS URL, which needs a valid
 * app-session token — something only the PAGE has (the SDK's handshake with
 * the host). The page pushes `{ apiBase, token }` over to this worker
 * whenever it changes (`maypop:config`); if a fetch arrives before that ever
 * happened (the worker can be evicted and restarted independently of the
 * page), the worker pulls it on demand from whichever client is asking
 * (`maypop:request-config`).
 */
// Change the suffix on any change that should invalidate cached
// bytes (not every change needs to — this is about cache correctness, not
// script versioning). `CACHE_NAME_PREFIX` groups every version this worker
// has ever used, so `activate` can find and drop the superseded ones below.
const CACHE_NAME_PREFIX = "maypop-app-cache-";
const CACHE_NAME = `${CACHE_NAME_PREFIX}v2`;
const UPLOAD_CSP = "default-src 'none'; sandbox";
const SAFE_INLINE_IMAGE_TYPES = new Set([
  "image/png",
  "image/jpeg",
  "image/jpg",
  "image/webp",
  "image/gif",
  "image/avif",
  "image/bmp",
  "image/tiff",
  "image/x-icon",
  "image/vnd.microsoft.icon",
]);
const MEDIA_TOKEN = /^[0-9a-z+.-]+\/[0-9a-z+.-]+$/;
// INTENT(a file served from another revision is not stored under the requested one): `v` names a bundle revision, and the host answers with whichever revision is live, naming it in the ETag.
const BUNDLE_CACHE_NAME = `${CACHE_NAME_PREFIX}bundles-v1`;
const CURRENT_CACHES = new Set([CACHE_NAME, BUNDLE_CACHE_NAME]);
const BUNDLE_CACHE_MAX = 48;
const UPLOAD_PATH = /^\/_upload\/([^/]+)$/;
const MAYPOP_ROUTE_PATH = /^\/(?:__app\/[^/]+\/)?_maypop\//;
const BUNDLE_ASSET_PATH = /\.(?:m?js|css)$/i;
const ADMITTED_DOCUMENTS_MAX = 16;
// INTENT(an open document's admission lapses after the host's freshness window): the host lets open files go stale for at most 60 seconds.
const ADMISSION_MS = 60_000;
const ASSET_ATTRIBUTE = /\b(?:src|href)\s*=\s*["']([^"']+)["']/gi;

// INTENT(a cached file is only served to a document the host just served that references it): the host checks reach on every entry document.
const admittedDocuments = new Map();
let bundleCacheWork = Promise.resolve();

// { apiBase, token } | null — populated by the page, lost on worker restart.
let config = null;
// Per-restart cache of in-flight config pulls, keyed by client id, so two
// concurrent fetches from the same client share one round trip.
const configRequests = new Map();

self.addEventListener("install", (event) => {
  if (typeof event.addRoutes === "function") {
    // INTENT(platform routes bypass the worker via static routing without double fetching): Chrome's navigation preload is skipped for single-use auth and checkout callbacks.
    event.waitUntil(
      Promise.resolve(
        event.addRoutes([
          {
            condition: { urlPattern: { pathname: "/_maypop/*" } },
            source: "network",
          },
          {
            condition: { urlPattern: { pathname: "/__app/*/_maypop/*" } },
            source: "network",
          },
        ]),
      ).catch(() => {}),
    );
  }
  self.skipWaiting();
});
self.addEventListener("activate", (event) => {
  event.waitUntil(
    (async () => {
      // INTENT(a document loaded after the worker starts comes from the browser, not a worker refetch): the browser starts the navigation, so the partitioned asset cookie is attached.
      if (self.registration.navigationPreload) {
        await self.registration.navigationPreload.enable();
      }
      // Drop caches from a superseded version of this worker — otherwise a
      // CACHE_NAME bump (e.g. because cached bytes turned out to be wrong)
      // leaves the old, stale cache sitting in storage forever alongside the
      // new one. Mirrors `uploads-sw.js`'s same cleanup.
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter(
            (k) => k.startsWith(CACHE_NAME_PREFIX) && !CURRENT_CACHES.has(k),
          )
          .map((k) => caches.delete(k)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener("message", (event) => {
  const data = event.data;
  if (!data || typeof data !== "object") return;
  if (data.type === "maypop:config" && data.apiBase && data.token) {
    config = { apiBase: data.apiBase, token: data.token };
  }
});

/** Ask whichever client is making this request for fresh config. */
function pullConfig(clientId) {
  if (!clientId) return Promise.resolve(null);
  let pending = configRequests.get(clientId);
  if (pending) return pending;
  pending = self.clients.get(clientId).then(
    (client) =>
      new Promise((resolve) => {
        if (!client) return resolve(null);
        const channel = new MessageChannel();
        const timer = setTimeout(() => resolve(null), 5000);
        channel.port1.onmessage = (e) => {
          clearTimeout(timer);
          resolve(e.data?.apiBase && e.data?.token ? e.data : null);
        };
        client.postMessage({ type: "maypop:request-config" }, [channel.port2]);
      }),
  );
  configRequests.set(clientId, pending);
  pending.finally(() => configRequests.delete(clientId));
  return pending;
}

async function ensureConfig(clientId) {
  if (config) return config;
  const pulled = await pullConfig(clientId);
  if (pulled) config = pulled;
  return config;
}

/** Mint a signed download URL for `cid` via the app-api, using `cfg`'s token. */
async function signedUrlFor(cfg, cid) {
  const res = await fetch(
    `${cfg.apiBase}/app-api/drive/${encodeURIComponent(cid)}`,
    {
      headers: { Authorization: `Bearer ${cfg.token}` },
    },
  );
  if (!res.ok) throw new Error(`drive/${cid} -> ${res.status}`);
  const body = await res.json();
  return body.url;
}

function isActiveDocumentType(lower) {
  return (
    lower.includes("html") ||
    lower.includes("+xml") ||
    lower.endsWith("/xml") ||
    lower.includes("javascript") ||
    lower.includes("ecmascript") ||
    lower.startsWith("multipart/") ||
    lower.startsWith("message/") ||
    lower === "text/xsl" ||
    lower === "application/x-shockwave-flash"
  );
}

function isSafeInlineMedia(lower) {
  if (!MEDIA_TOKEN.test(lower) || isActiveDocumentType(lower)) return false;
  return (
    SAFE_INLINE_IMAGE_TYPES.has(lower) ||
    lower.startsWith("audio/") ||
    lower.startsWith("video/") ||
    lower.startsWith("font/")
  );
}

function hardenUploadResponse(response, isNavigate) {
  const headers = new Headers(response.headers);
  const rawType = (headers.get("content-type") ?? "").trim();
  const baseType = rawType.split(";")[0].trim().toLowerCase();

  let contentType = "application/octet-stream";
  let disposition = "attachment";
  if (!rawType) {
    contentType = "application/octet-stream";
    disposition = "attachment";
  } else if (baseType === "image/svg+xml") {
    contentType = "image/svg+xml";
    disposition = "attachment";
  } else if (isActiveDocumentType(baseType) || !MEDIA_TOKEN.test(baseType)) {
    contentType = "application/octet-stream";
    disposition = "attachment";
  } else if (!isNavigate && isSafeInlineMedia(baseType)) {
    contentType = rawType;
    disposition = "inline";
  } else {
    contentType = rawType;
    disposition = "attachment";
  }

  headers.set("Content-Type", contentType);
  headers.set("Content-Disposition", disposition);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", UPLOAD_CSP);

  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

async function handleUpload(event, cid) {
  const isRange = event.request.headers.has("range");
  const isNavigate = event.request.mode === "navigate";
  const cache = !isRange ? await caches.open(CACHE_NAME) : null;
  if (cache) {
    const cached = await cache.match(event.request);
    if (cached) return hardenUploadResponse(cached, isNavigate);
  }

  const cfg = await ensureConfig(event.clientId);
  if (!cfg) return new Response("no app session available", { status: 401 });

  let signedUrl: string;
  try {
    signedUrl = await signedUrlFor(cfg, cid);
  } catch {
    return new Response(`failed to resolve ${cid}`, { status: 502 });
  }

  const upstreamHeaders = {};
  const range = event.request.headers.get("range");
  if (range) upstreamHeaders.Range = range;
  const upstream = await fetch(signedUrl, { headers: upstreamHeaders });
  const hardened = hardenUploadResponse(upstream, isNavigate);

  // Never cache partial content — caching a byte range under the plain
  // request key would corrupt the next full-file read.
  if (isRange || upstream.status === 206 || !upstream.ok || !cache) {
    return hardened;
  }

  const cacheEntry = isNavigate
    ? hardenUploadResponse(hardened.clone(), false)
    : hardened.clone();
  cache.put(event.request, cacheEntry).catch(() => {}); // best-effort
  return hardened;
}

function isVersionedBundleUrl(url) {
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith("/app-api/")) return false;
  if (!BUNDLE_ASSET_PATH.test(url.pathname)) return false;
  return Boolean(url.searchParams.get("v"));
}

function isVersionedBundleAsset(request, url) {
  if (request.mode === "navigate" || request.headers.has("range")) return false;
  return isVersionedBundleUrl(url);
}

function noStore(response) {
  const cacheControl = response.headers.get("cache-control") ?? "";
  return /(?:^|[\s,])no-store(?:$|[\s,;])/i.test(cacheControl);
}

function isPublicEntryDocument(response) {
  if (response.status !== 200) return false;
  const type = response.headers.get("content-type") ?? "";
  const cacheControl = response.headers.get("cache-control") ?? "";
  return type.startsWith("text/html") && !/\bprivate\b/i.test(cacheControl);
}

function versionedUrlsIn(html, base) {
  const urls = new Set();
  for (const [, raw] of html.matchAll(ASSET_ATTRIBUTE)) {
    try {
      const url = new URL(raw.replaceAll("&amp;", "&"), base);
      if (isVersionedBundleUrl(url)) urls.add(url.href);
    } catch {}
  }
  return urls;
}

async function passThroughNavigation(event) {
  return (
    (await Promise.resolve(event.preloadResponse).catch(() => undefined)) ??
    (await fetch(event.request))
  );
}

async function handleDocument(event) {
  // INTENT(a private document is the browser preload, not a worker refetch): the worker's own fetch omits the partitioned asset cookie.
  const response = await passThroughNavigation(event);
  const clientId = event.resultingClientId;
  if (clientId && isPublicEntryDocument(response)) {
    const base = response.url || event.request.url;
    const urls = await response
      .clone()
      .text()
      .then((html) => versionedUrlsIn(html, base))
      .catch(() => new Set());
    admittedDocuments.set(clientId, {
      until: Date.now() + ADMISSION_MS,
      urls: Promise.resolve(urls),
      urlsSync: urls,
    });
    for (const oldest of admittedDocuments.keys()) {
      if (admittedDocuments.size <= ADMITTED_DOCUMENTS_MAX) break;
      admittedDocuments.delete(oldest);
    }
  }
  return response;
}

function currentAdmission(clientId) {
  const admission = admittedDocuments.get(clientId);
  if (!admission) return null;
  if (Date.now() >= admission.until) {
    admittedDocuments.delete(clientId);
    return null;
  }
  return admission;
}

function admittedNow(clientId, href) {
  return currentAdmission(clientId)?.urlsSync.has(href) ?? false;
}

async function admittedFor(clientId, href) {
  const admission = currentAdmission(clientId);
  if (!admission) return false;
  return (await admission.urls).has(href);
}

function servedRevisionMatches(response, url) {
  return response.headers.get("etag") === `"${url.searchParams.get("v")}"`;
}

// INTENT(an overlapping hit and miss keep the cache at its bound): every write and eviction runs one at a time.
function mutateBundleCache(event, work) {
  const run = bundleCacheWork.then(work).catch(() => {});
  bundleCacheWork = run;
  event.waitUntil(run);
}

async function trimBundleCache(cache) {
  const keys = await cache.keys();
  const excess = keys.length - BUNDLE_CACHE_MAX;
  // INTENT(the cache keeps the most recently used files once it is full): keys list in insertion order and a hit re-inserts.
  for (const key of keys.slice(0, Math.max(0, excess))) await cache.delete(key);
}

async function handleBundleAsset(event, url) {
  const cache = await caches.open(BUNDLE_CACHE_NAME);
  if (await admittedFor(event.clientId, url.href)) {
    const cached = await cache.match(event.request);
    if (cached) {
      const touched = cached.clone();
      mutateBundleCache(event, async () => {
        await cache.delete(event.request);
        await cache.put(event.request, touched);
        await trimBundleCache(cache);
      });
      return cached;
    }
  }
  const response = await fetch(event.request);
  if (
    response.status === 200 &&
    !noStore(response) &&
    servedRevisionMatches(response, url)
  ) {
    const stored = response.clone();
    mutateBundleCache(event, async () => {
      await cache.put(event.request, stored);
      await trimBundleCache(cache);
    });
  }
  return response;
}

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;
  const url = new URL(event.request.url);
  const match = url.pathname.match(UPLOAD_PATH);
  if (match) {
    event.respondWith(handleUpload(event, match[1]));
    return;
  }
  if (event.request.mode === "navigate") {
    if (url.origin === self.location.origin) {
      event.respondWith(
        MAYPOP_ROUTE_PATH.test(url.pathname)
          ? passThroughNavigation(event)
          : handleDocument(event),
      );
    }
    return;
  }
  if (isVersionedBundleAsset(event.request, url)) {
    // INTENT(a private document is the browser preload, not a worker refetch): a file the host did not admit stays with the browser, which still sends the asset cookie.
    if (!admittedNow(event.clientId, url.href)) return;
    event.respondWith(handleBundleAsset(event, url));
  }
});
