import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

const workerSource = readFileSync(
  new URL("../dist/app-cache-sw.js", import.meta.url),
  "utf8",
);
const ORIGIN = "https://app-1.apps.test";
const BUNDLE_CACHE = "maypop-app-cache-bundles-v1";

class FakeCache {
  entries = new Map();
  slowPuts = new Set();
  async match(request) {
    return this.entries.get(new URL(request.url ?? request).href)?.clone();
  }
  async put(request, response) {
    const href = new URL(request.url ?? request).href;
    await new Promise((resolve) =>
      setTimeout(resolve, this.slowPuts.has(href) ? 20 : 0),
    );
    this.entries.set(new URL(request.url ?? request).href, response);
  }
  async delete(request) {
    await Promise.resolve();
    return this.entries.delete(new URL(request.url ?? request).href);
  }
  async keys() {
    await Promise.resolve();
    return [...this.entries.keys()].map((url) => new Request(url));
  }
}

const entryHtml = (paths) =>
  `<!doctype html>${paths
    .map((path) =>
      path.includes(".css")
        ? `<link rel="stylesheet" href="${path}">`
        : `<script src="${path}"></script>`,
    )
    .join("")}`;

function startWorker({
  assetCacheControl = "public, max-age=0",
  documentCacheControl = "no-store",
  servedRevision = (url) => url.searchParams.get("v"),
  workerNavigation = "served",
  uploads = {},
} = {}) {
  const handlers = {};
  const stores = new Map();
  const network = [];
  let pages = 0;
  let navigateFetches = 0;
  let navigationPreload = false;
  let lastDocument = "";
  const caches = {
    async open(name) {
      if (!stores.has(name)) stores.set(name, new FakeCache());
      return stores.get(name);
    },
    async keys() {
      return [...stores.keys()];
    },
    async delete(name) {
      return stores.delete(name);
    },
    async match() {},
  };
  const self = {
    location: new URL(`${ORIGIN}/_maypop-sw.js`),
    addEventListener: (type, fn) => {
      handlers[type] = fn;
    },
    skipWaiting() {},
    clients: { claim: async () => {}, get: async () => null },
    registration: {
      navigationPreload: {
        async enable() {
          navigationPreload = true;
        },
      },
    },
  };
  let nextDocument = "";
  let now = 1_000_000;
  const clock = { now: () => now };
  vm.runInNewContext(workerSource, {
    self,
    Date: clock,
    caches,
    URL,
    Headers,
    Request,
    Response,
    MessageChannel,
    setTimeout,
    clearTimeout,
    fetch: async (request) => {
      const url = new URL(request.url ?? request);
      if (url.pathname.startsWith("/app-api/drive/")) {
        const cid = decodeURIComponent(
          url.pathname.slice("/app-api/drive/".length),
        );
        return new Response(
          JSON.stringify({ url: `https://cdn.example/${cid}` }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (url.origin === "https://cdn.example") {
        const cid = url.pathname.slice(1);
        const fixture = uploads[cid];
        if (!fixture) return new Response("missing", { status: 404 });
        return new Response(fixture.body ?? "payload", {
          status: fixture.status ?? 200,
          headers: fixture.headers ?? {},
        });
      }
      if (request.mode === "navigate") {
        navigateFetches += 1;
        if (workerNavigation === "no-cookie") {
          return new Response('{"code":"not_found"}', {
            status: 404,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(nextDocument, {
          headers: {
            "content-type": "text/html; charset=utf-8",
            "cache-control": documentCacheControl,
          },
        });
      }
      network.push(url.href);
      return new Response(`bytes of ${url.href}`, {
        headers: {
          "cache-control": assetCacheControl,
          etag: `"${servedRevision(url) ?? ""}"`,
        },
      });
    },
  });

  async function dispatch(request, ids) {
    const pending = [];
    let answer;
    handlers.fetch({
      request,
      ...ids,
      respondWith: (response) => {
        answer = response;
      },
      waitUntil: (work) => pending.push(work),
    });
    const response = await answer;
    await Promise.all(pending);
    return response;
  }

  async function navigate(paths, options = {}) {
    const clientId = `page-${++pages}`;
    nextDocument = entryHtml(paths);
    const request = {
      url: `${ORIGIN}/`,
      method: "GET",
      mode: "navigate",
      headers: new Headers(),
    };
    const headers = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": documentCacheControl,
    };
    const preloadResponse =
      options.preload || navigationPreload
        ? Promise.resolve(new Response(nextDocument, { headers }))
        : undefined;
    lastDocument =
      (await (
        await dispatch(request, {
          resultingClientId: clientId,
          preloadResponse,
        })
      )?.text()) ?? "";
    return clientId;
  }

  async function install({ supportRoutes = true } = {}) {
    const pending = [];
    const routes = [];
    const event = {
      waitUntil: (work) => pending.push(work),
    };
    if (supportRoutes) {
      event.addRoutes = async (rules) => {
        const list = Array.isArray(rules) ? rules : [rules];
        routes.push(...structuredClone(list));
      };
    }
    handlers.install(event);
    await Promise.all(pending);
    return routes;
  }

  async function activate() {
    const pending = [];
    handlers.activate({
      waitUntil: (work) => pending.push(work),
    });
    await Promise.all(pending);
  }

  async function navigatePath(path, paths = [], options = {}) {
    const clientId = `page-${++pages}`;
    nextDocument = entryHtml(paths);
    const request = {
      url: new URL(path, ORIGIN).href,
      method: "GET",
      mode: "navigate",
      headers: new Headers(),
    };
    const headers = {
      "content-type": "text/html; charset=utf-8",
      "cache-control": documentCacheControl,
    };
    const preloadResponse =
      options.preload || navigationPreload
        ? Promise.resolve(
            options.preloadResponse ?? new Response(nextDocument, { headers }),
          )
        : undefined;
    const response = await dispatch(request, {
      resultingClientId: clientId,
      preloadResponse,
    });
    lastDocument = (await response?.text()) ?? "";
    return { clientId, response };
  }

  const open = (path, clientId, init = {}) =>
    dispatch(new Request(new URL(path, ORIGIN), init), { clientId });

  const configure = (apiBase, token) => {
    handlers.message({
      data: { type: "maypop:config", apiBase, token },
    });
  };

  const navigateUpload = (cid, clientId = "page-1") =>
    dispatch(
      {
        url: `${ORIGIN}/_upload/${cid}`,
        method: "GET",
        mode: "navigate",
        headers: new Headers(),
      },
      { clientId },
    );

  const bundleCache = () => stores.get(BUNDLE_CACHE);
  const cachedCount = () => bundleCache()?.entries.size ?? 0;
  const advance = (ms) => {
    now += ms;
  };
  return {
    install,
    activate,
    navigate,
    navigatePath,
    navigateUpload,
    configure,
    open,
    stores,
    network,
    cachedCount,
    bundleCache,
    advance,
    get navigateFetches() {
      return navigateFetches;
    },
    get lastDocument() {
      return lastDocument;
    },
  };
}

async function openPage(worker, paths) {
  const page = await worker.navigate(paths);
  for (const path of paths) await (await worker.open(path, page)).text();
  return page;
}

test("a repeat open reads versioned app JS and CSS without the network", async () => {
  const worker = startWorker();
  const paths = ["/app.js?v=cid-1", "/assets/app.css?v=cid-1"];
  await openPage(worker, paths);
  await openPage(worker, paths);
  assert.deepEqual(worker.network, [
    `${ORIGIN}/app.js?v=cid-1`,
    `${ORIGIN}/assets/app.css?v=cid-1`,
  ]);
});

test("a new content hash fetches the new bytes", async () => {
  const worker = startWorker();
  await openPage(worker, ["/app.js?v=cid-1"]);
  await openPage(worker, ["/app.js?v=cid-2"]);
  assert.equal(worker.network.length, 2);
});

test("a file served from another revision is not stored under the requested one", async () => {
  const worker = startWorker({ servedRevision: () => "cid-published-since" });
  await openPage(worker, ["/app.js?v=cid-1"]);
  await openPage(worker, ["/app.js?v=cid-1"]);
  assert.equal(worker.network.length, 2);
  assert.equal(worker.cachedCount(), 0);
});

// INTENT(a cached file is only served to a document the host just served that references it): a file the host did not admit stays with the browser.
test("a cached file is only served to a document the host just served that references it", async () => {
  const worker = startWorker();
  await openPage(worker, ["/app.js?v=cid-1"]);
  const signIn = await worker.navigate([]);
  assert.equal(await worker.open("/app.js?v=cid-1", signIn), undefined);
  assert.equal(
    worker.network.length,
    1,
    "an unreferenced file stays with the browser",
  );
  assert.equal(
    await worker.open("/app.js?v=cid-1", "never-navigated"),
    undefined,
  );
  assert.equal(
    worker.network.length,
    1,
    "an unknown client stays with the browser",
  );
});

// INTENT(an open document's admission lapses after the host's freshness window): the worker stops answering once that window has passed.
test("an open document's admission lapses after the host's freshness window", async () => {
  const worker = startWorker();
  await openPage(worker, ["/app.js?v=cid-1"]);
  const page = await openPage(worker, ["/app.js?v=cid-1"]);
  assert.equal(worker.network.length, 1);
  worker.advance(61_000);
  assert.equal(await worker.open("/app.js?v=cid-1", page), undefined);
  assert.equal(worker.network.length, 1);
});

// INTENT(a private app's entry document admits nothing from the cache): the worker does not fetch that document's versioned files.
test("a private app's entry document admits nothing from the cache", async () => {
  const worker = startWorker({ documentCacheControl: "private, no-store" });
  const page = await worker.navigate(["/app.js?v=cid-1"]);
  assert.equal(await worker.open("/app.js?v=cid-1", page), undefined);
  assert.equal(worker.network.length, 0);
});

test("a document loaded after the worker starts comes from the browser, not a worker refetch", async () => {
  const worker = startWorker({
    documentCacheControl: "private, no-store",
    workerNavigation: "no-cookie",
  });
  await worker.activate();
  const page = await worker.navigate(["/assets/app.js?v=cid-1"]);
  assert.equal(worker.navigateFetches, 0);
  assert.match(worker.lastDocument, /\/assets\/app\.js\?v=cid-1/);
  assert.equal(await worker.open("/assets/app.js?v=cid-1", page), undefined);
  assert.equal(worker.network.length, 0);
});

test("a private document is the browser preload, not a worker refetch", async () => {
  const worker = startWorker({ documentCacheControl: "private, no-store" });
  const page = await worker.navigate(["/assets/app.js?v=cid-1"], {
    preload: true,
  });
  assert.equal(worker.navigateFetches, 0);
  assert.equal(await worker.open("/assets/app.js?v=cid-1", page), undefined);
  assert.equal(worker.network.length, 0);
});

test("the entry document, app-api, unversioned and cross-origin URLs stay on the network", async () => {
  const worker = startWorker();
  const page = await worker.navigate([]);
  for (const path of [
    "/",
    "/index.html?v=cid-1",
    "/app-api/kv.js?v=cid-1",
    "/app.js",
    "/app.js?v=",
    "https://cdn.example/lib.js?v=cid-1",
  ]) {
    assert.equal(await worker.open(path, page), undefined, path);
  }
});

test("a range read of a versioned file is not answered from the cache", async () => {
  const worker = startWorker();
  const page = await openPage(worker, ["/app.js?v=cid-1"]);
  const ranged = await worker.open("/app.js?v=cid-1", page, {
    headers: { range: "bytes=0-10" },
  });
  assert.equal(ranged, undefined);
});

test("a private app's no-store files are fetched on every open", async () => {
  const worker = startWorker({ assetCacheControl: "private, no-store" });
  await openPage(worker, ["/app.js?v=cid-1"]);
  await openPage(worker, ["/app.js?v=cid-1"]);
  assert.equal(worker.network.length, 2);
});

test("the cache keeps the most recently used files once it is full", async () => {
  const worker = startWorker();
  const files = Array.from({ length: 49 }, (_, i) => `/f${i}.js?v=${i}`);
  const page = await worker.navigate(files);
  for (const path of files.slice(0, 48)) await worker.open(path, page);
  await worker.open(files[0], page);
  await worker.open(files[48], page);
  const before = worker.network.length;
  await worker.open(files[0], page);
  assert.equal(worker.network.length, before, "recently used file kept");
  await worker.open(files[1], page);
  assert.equal(
    worker.network.length,
    before + 1,
    "least recently used dropped",
  );
});

test("an overlapping hit and miss keep the cache at its bound", async () => {
  const worker = startWorker();
  const files = Array.from({ length: 49 }, (_, i) => `/f${i}.js?v=${i}`);
  const page = await worker.navigate(files);
  for (const path of files.slice(0, 48)) await worker.open(path, page);
  worker.bundleCache().slowPuts.add(`${ORIGIN}${files[47]}`);
  await Promise.all([
    worker.open(files[47], page),
    worker.open(files[48], page),
  ]);
  assert.equal(worker.cachedCount(), 48);
});

test("platform routes bypass the worker via static routing without double fetching", async () => {
  const worker = startWorker();
  const routes = await worker.install();
  assert.deepEqual(routes, [
    {
      condition: { urlPattern: { pathname: "/_maypop/*" } },
      source: "network",
    },
    {
      condition: { urlPattern: { pathname: "/__app/*/_maypop/*" } },
      source: "network",
    },
  ]);

  await worker.activate();
  for (const path of [
    "/_maypop/auth/callback?code=once&state=123",
    "/_maypop/checkout/return?status=ok&state=123",
    "/__app/notes/_maypop/mcp-connect/return?state=123",
  ]) {
    const { clientId } = await worker.navigatePath(path, ["/app.js?v=cid-1"]);
    assert.equal(
      worker.navigateFetches,
      0,
      `preload satisfies ${path} without a duplicate worker fetch`,
    );
    assert.equal(
      await worker.open("/app.js?v=cid-1", clientId),
      undefined,
      `platform route ${path} does not admit bundle files into cache`,
    );
  }
});

test("upload responses neutralize active content and force attachment on navigate", async () => {
  const worker = startWorker({
    uploads: {
      html: {
        body: "<script>alert(1)</script>",
        headers: { "content-type": "text/html; charset=utf-8" },
      },
      js: {
        body: "alert(1)",
        headers: { "content-type": "application/javascript" },
      },
      svg: {
        body: "<svg xmlns='http://www.w3.org/2000/svg'/>",
        headers: { "content-type": "image/svg+xml" },
      },
      png: {
        body: "pngbytes",
        headers: { "content-type": "image/png" },
      },
      pdf: {
        body: "%PDF-1.4",
        headers: { "content-type": "application/pdf" },
      },
    },
  });
  worker.configure("https://api.example", "tok-1");

  for (const cid of ["html", "js"]) {
    const nav = await worker.navigateUpload(cid);
    assert.equal(nav.headers.get("content-type"), "application/octet-stream");
    assert.equal(nav.headers.get("content-disposition"), "attachment");
    assert.equal(nav.headers.get("x-content-type-options"), "nosniff");
    assert.equal(
      nav.headers.get("content-security-policy"),
      "default-src 'none'; sandbox",
    );
  }

  const svgSubresource = await worker.open("/_upload/svg", "page-1");
  assert.equal(svgSubresource.headers.get("content-type"), "image/svg+xml");
  assert.equal(svgSubresource.headers.get("content-disposition"), "attachment");
  assert.equal(svgSubresource.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    svgSubresource.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );

  const pngSubresource = await worker.open("/_upload/png", "page-1");
  assert.equal(pngSubresource.headers.get("content-type"), "image/png");
  assert.equal(pngSubresource.headers.get("content-disposition"), "inline");
  assert.equal(pngSubresource.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    pngSubresource.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );

  const pngNav = await worker.navigateUpload("png");
  assert.equal(pngNav.headers.get("content-type"), "image/png");
  assert.equal(pngNav.headers.get("content-disposition"), "attachment");
  assert.equal(pngNav.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    pngNav.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );

  const pdfSubresource = await worker.open("/_upload/pdf", "page-1");
  assert.equal(pdfSubresource.headers.get("content-type"), "application/pdf");
  assert.equal(pdfSubresource.headers.get("content-disposition"), "attachment");
  assert.equal(pdfSubresource.headers.get("x-content-type-options"), "nosniff");
  assert.equal(
    pdfSubresource.headers.get("content-security-policy"),
    "default-src 'none'; sandbox",
  );
});

test("activate drops superseded v1 upload cache entries", async () => {
  const worker = startWorker();
  worker.stores.set("maypop-app-cache-v1", new FakeCache());
  await worker.activate();
  assert.equal(worker.stores.has("maypop-app-cache-v1"), false);
});
