import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

import { FakeStyleSheet, fakePage } from "./fake-dom.mjs";
import { installStandaloneBridge } from "./standalone-bridge.mjs";

const sdkUrl = import.meta.resolve("@basilica-digital/maypop-sdk");
const rows = [{ key: "item/1", value: { title: "hello" } }];
const viewer = { id: "guest-1", username: null };
const fixtures = new Map();
globalThis.standaloneGuestFixtures = fixtures;

async function createRuntimeEnv(
  name,
  { topLevel, mount, fetchImpl, href, standaloneBridge = false, bridgeAppUrl },
) {
  const apiDir = await mkdtemp(join(tmpdir(), "maypop-standalone-"));
  await mkdir(join(apiDir, "sdk"));
  fixtures.set(name, { rows });
  await writeFile(
    join(apiDir, "sdk", "kv-v1.js"),
    `const fixture = globalThis.standaloneGuestFixtures.get(${JSON.stringify(name)});
     export function createKvEngine() {
       return {
         async start() {},
         async list() { return fixture.rows; },
         subscribe(prefix, cb) {
           cb(fixture.rows.filter(({ key }) => key.startsWith(prefix)));
           return () => {};
         },
       };
     }`,
  );
  const page = fakePage();
  const listeners = new Map();
  const timers = [];
  const parentMessages = [];
  const assignedUrls = [];
  const window = {
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type);
      if (!list) return;
      const idx = list.indexOf(fn);
      if (idx >= 0) list.splice(idx, 1);
    },
    postMessage: (data, origin, transfer = []) => {
      queueMicrotask(() => {
        for (const fn of [...(listeners.get("message") ?? [])]) {
          fn({ source: window, origin, data, ports: transfer });
        }
      });
    },
    __maypopMount: mount,
    ...(standaloneBridge ? { __maypopStandaloneBridge: true } : {}),
  };
  window.self = window;
  window.top = topLevel ? window : {};
  window.parent = topLevel
    ? window
    : { postMessage: (msg) => parentMessages.push(msg) };

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realMessageChannel = globalThis.MessageChannel;
  const openPorts = [];
  const realTimers = new Set();
  globalThis.MessageChannel = function TrackedMessageChannel() {
    const channel = new realMessageChannel();
    openPorts.push(channel.port1, channel.port2);
    return channel;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 5000) {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    }
    const handle = realSetTimeout(() => {
      realTimers.delete(handle);
      fn(...args);
    }, ms);
    realTimers.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object" && "cleared" in handle) {
      handle.cleared = true;
      return;
    }
    realTimers.delete(handle);
    realClearTimeout(handle);
  };

  Object.assign(globalThis, {
    window,
    addEventListener: window.addEventListener,
    removeEventListener: window.removeEventListener,
    document: Object.assign(page.document, {
      readyState: "complete",
      addEventListener() {},
      removeEventListener() {},
    }),
    CSSStyleSheet: FakeStyleSheet,
    location: {
      hash: href ? new URL(href).hash : "",
      ...(href
        ? {
            href,
            origin: new URL(href).origin,
            pathname: new URL(href).pathname,
          }
        : {}),
      assign: (url) => assignedUrls.push(String(url)),
    },
    fetch: (url, options) =>
      fetchImpl(String(url), options, pathToFileURL(apiDir).href),
  });
  const shared = [];
  const copied = [];
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {
      share: async (data) => void shared.push(data),
      clipboard: { writeText: async (text) => void copied.push(text) },
    },
  });

  if (bridgeAppUrl !== undefined) installStandaloneBridge(mount, bridgeAppUrl);

  const { maypop } = await import(`${sdkUrl}?standalone-${name}`);
  const dispatchListener = (type, event) => {
    for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
  };
  return {
    maypop,
    aiLimitNotices: () =>
      page.document.documentElement.childNodes.filter(
        (node) => node.tagName === "maypop-ai-limit",
      ),
    listeners: {
      get: (type) => (event) => dispatchListener(type, event),
    },
    timers,
    parentMessages,
    assignedUrls,
    shared,
    copied,
    apiBase: pathToFileURL(apiDir).href,
    restore() {
      for (const handle of realTimers) realClearTimeout(handle);
      realTimers.clear();
      for (const p of openPorts) {
        try {
          p.close();
        } catch {}
      }
      globalThis.MessageChannel = realMessageChannel;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}

test("top-level standalone app bootstraps guest session, initializes KV, and refreshes tokens", async () => {
  const requests = [];
  let guestCalls = 0;
  const env = await createRuntimeEnv("top-level-use", {
    topLevel: true,
    mount: "/__app/kv-showoff",
    fetchImpl: async (url, options, apiBase) => {
      requests.push({
        url,
        method: options?.method,
        credentials: options?.credentials,
      });
      if (url === "/__app/kv-showoff/_maypop/guest-session") {
        guestCalls += 1;
        return Response.json({
          sessionId: "sess-1",
          appId: "app-use",
          appName: "KV Showoff",
          apiBase,
          context: { appId: "app-use", apiBase, kvPullIntervalMs: 1000 },
          token: {
            token: guestCalls === 1 ? "tok-1" : "tok-2",
            expiresIn: 300,
            scopes:
              guestCalls === 1
                ? "identity:read kv:read kv:write-trial"
                : "identity:read kv:read",
          },
          signInRequired: guestCalls === 1,
        });
      }
      if (url.endsWith("/app-api/me")) {
        return Response.json(viewer);
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    const updates = [];
    const unsubscribe = env.maypop.kv.subscribe("item/", (items) =>
      updates.push(items),
    );
    await env.maypop.ready();

    assert.equal(env.maypop.app.id, "app-use");
    assert.equal(env.maypop.mode, "read-write");
    assert.equal(env.maypop.signInRequired, true);
    assert.equal(env.maypop.user.id, viewer.id);
    assert.deepEqual(requests[0], {
      url: "/__app/kv-showoff/_maypop/guest-session",
      method: "POST",
      credentials: "same-origin",
    });

    const deadline = Date.now() + 1000;
    while (!updates.length && Date.now() < deadline) await delay(5);
    assert.deepEqual(updates, [rows]);

    let modeChanges = 0;
    env.maypop.on("modechange", () => {
      modeChanges += 1;
    });
    const refreshTimer = env.timers.find((t) => !t.cleared && t.ms === 240_000);
    assert.ok(
      refreshTimer,
      "schedules proactive guest token refresh before expiry",
    );
    refreshTimer.fn();
    await delay(20);

    assert.equal(guestCalls, 2);
    assert.equal(env.maypop.mode, "read-only");
    assert.equal(env.maypop.signInRequired, false);
    assert.equal(modeChanges, 1);
    unsubscribe();
  } finally {
    env.restore();
  }
});

test("embedded iframe does not call standalone guest bootstrap and waits for parent maypop:init", async () => {
  const requests = [];
  const env = await createRuntimeEnv("embedded-iframe", {
    topLevel: false,
    mount: "",
    fetchImpl: async (url) => {
      requests.push(url);
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 500 });
    },
  });

  try {
    await delay(20);
    assert.deepEqual(requests, []);
    assert.deepEqual(env.parentMessages, [{ type: "maypop:hello" }]);
    assert.equal(env.maypop.app, null);

    env.listeners.get("message")({
      source: window.parent,
      ports: [{ close() {}, postMessage() {} }],
      data: {
        type: "maypop:init",
        context: { appId: "embedded-app", apiBase: env.apiBase },
        token: {
          token: "parent-tok",
          expiresIn: 300,
          scopes: "identity:read kv:read",
        },
      },
    });
    await env.maypop.ready();
    assert.equal(env.maypop.app.id, "embedded-app");
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/app-api\/me$/);
  } finally {
    env.restore();
  }
});

test("standalone guest signIn and trial writes navigate to the trusted Maypop app URL", async () => {
  const appUrl = "https://maypop.example/app/app-use";
  const env = await createRuntimeEnv("standalone-sign-in", {
    topLevel: true,
    mount: "",
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        return Response.json({
          sessionId: "sess-sign-in",
          appId: "app-use",
          appName: "KV Showoff",
          apiBase,
          context: { appId: "app-use", apiBase, appUrl },
          token: {
            token: "tok-1",
            expiresIn: 300,
            scopes: "identity:read kv:read kv:write-trial",
          },
          signInRequired: true,
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    env.maypop.signIn();
    assert.deepEqual(env.assignedUrls, [appUrl]);

    env.listeners.get("pointerdown")?.();
    await assert.rejects(
      () => env.maypop.kv.set("item/2", { title: "nope" }),
      (error) => error?.code === "maypop/sign-in-required",
    );
    assert.deepEqual(env.assignedUrls, [appUrl, appUrl]);
  } finally {
    env.restore();
  }
});

test("a guest on a direct standalone slug link shares that link cleanly and still signs in on Maypop", async () => {
  const appUrl = "https://maypop.example/app/app-use";
  const host = "https://night-shift.apps.maypop.example";
  const env = await createRuntimeEnv("standalone-slug-share", {
    topLevel: true,
    mount: "",
    href: `${host}/index.html?v=bafy&reload=0&room=42#/level/2`,
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        return Response.json({
          sessionId: "sess-slug",
          appId: "app-use",
          appName: "Night Shift",
          apiBase,
          context: { appId: "app-use", apiBase, appUrl },
          token: { token: "tok-1", expiresIn: 300, scopes: "identity:read" },
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    assert.equal(env.maypop.link.to("/level/3"), `${host}/#/level/3`);
    await navigator.share({
      url: location.href,
      text: `Play ${location.href}!`,
    });
    await navigator.clipboard.writeText(
      `Beat me ${location.href} https://example.com/index.html?v=1`,
    );
    const clean = `${host}/?room=42#/level/2`;
    assert.deepEqual(env.shared, [{ url: clean, text: `Play ${clean}!` }]);
    assert.deepEqual(env.copied, [
      `Beat me ${clean} https://example.com/index.html?v=1`,
    ]);
    env.maypop.signIn();
    assert.deepEqual(env.assignedUrls, [appUrl]);
  } finally {
    env.restore();
  }
});

test("refused standalone guest bootstrap settles readiness with forbidden and does not retry", async () => {
  let guestCalls = 0;
  const env = await createRuntimeEnv("standalone-forbidden", {
    topLevel: true,
    mount: "",
    fetchImpl: async (url) => {
      if (url === "/_maypop/guest-session") {
        guestCalls += 1;
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await assert.rejects(
      () => env.maypop.ready(),
      (error) => error?.code === "maypop/forbidden",
    );
    await assert.rejects(
      () => env.maypop.kv.list(),
      (error) => error?.code === "maypop/forbidden",
    );
    assert.equal(guestCalls, 1);
    assert.deepEqual(
      env.timers.filter((t) => !t.cleared),
      [],
    );
  } finally {
    env.restore();
  }
});

test("transient 503 during standalone guest bootstrap settles readiness and recovers on scheduled retry", async () => {
  let guestCalls = 0;
  let healthy = false;
  const env = await createRuntimeEnv("standalone-503-recovery", {
    topLevel: true,
    mount: "",
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        guestCalls += 1;
        if (!healthy) return new Response(null, { status: 503 });
        return Response.json({
          sessionId: "sess-recovered",
          appId: "app-recovered",
          appName: "KV Showoff",
          apiBase,
          context: { appId: "app-recovered", apiBase, kvPullIntervalMs: 1000 },
          token: {
            token: "tok-recovered",
            expiresIn: 300,
            scopes: "identity:read kv:read",
          },
          signInRequired: false,
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 404 });
    },
  });

  try {
    const updates = [];
    const unsubscribe = env.maypop.kv.subscribe("item/", (items) =>
      updates.push(items),
    );
    await assert.rejects(
      () => env.maypop.ready(),
      (error) => error?.code === "maypop/error" && error?.status === 503,
    );
    assert.equal(guestCalls, 4);

    const retryTimer = env.timers.find((t) => !t.cleared && t.ms === 5000);
    assert.ok(retryTimer, "schedules a backoff retry after transient 503");

    healthy = true;
    retryTimer.fn();
    await delay(20);

    await env.maypop.ready();
    assert.equal(env.maypop.app.id, "app-recovered");
    const deadline = Date.now() + 1000;
    while (!updates.length && Date.now() < deadline) await delay(5);
    assert.deepEqual(updates, [rows]);
    unsubscribe();
  } finally {
    env.restore();
  }
});

test("embedded maypop:token updates signInRequired when provided and preserves it when omitted", async () => {
  const env = await createRuntimeEnv("embedded-token-signin-flag", {
    topLevel: false,
    mount: "",
    fetchImpl: async (url) => {
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 404 });
    },
  });

  try {
    const port = { onmessage: null, close() {}, postMessage() {} };
    env.listeners.get("message")({
      source: window.parent,
      ports: [port],
      data: {
        type: "maypop:init",
        context: { appId: "embedded-app", apiBase: env.apiBase },
        token: {
          token: "tok-1",
          expiresIn: 300,
          scopes: "identity:read kv:read kv:write-trial",
        },
        signInRequired: true,
      },
    });
    await env.maypop.ready();
    assert.equal(env.maypop.signInRequired, true);

    port.onmessage({
      data: {
        type: "maypop:token",
        token: "tok-2",
        expiresIn: 300,
        scopes: "identity:read kv:read kv:write-trial",
      },
    });
    assert.equal(env.maypop.signInRequired, true);

    port.onmessage({
      data: {
        type: "maypop:token",
        token: "tok-3",
        expiresIn: 300,
        scopes: "identity:read kv:read",
        signInRequired: false,
      },
    });
    assert.equal(env.maypop.signInRequired, false);
    assert.equal(env.maypop.mode, "read-only");
  } finally {
    env.restore();
  }
});

test("standalone SDK skips duplicate guest-session fetch when serve-time bridge is active", async () => {
  const requests = [];
  const env = await createRuntimeEnv("standalone-bridged", {
    topLevel: true,
    mount: "",
    standaloneBridge: true,
    fetchImpl: async (url) => {
      requests.push(url);
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 500 });
    },
  });

  try {
    await delay(20);
    env.listeners.get("online")?.();
    await delay(20);
    assert.deepEqual(requests, []);

    const replies = [];
    const port = {
      onmessage: null,
      close() {},
      postMessage: (msg) => replies.push(msg),
    };
    env.listeners.get("message")({
      source: window.parent,
      ports: [port],
      data: {
        type: "maypop:init",
        context: { appId: "bridged-app", apiBase: env.apiBase },
        token: {
          token: "bridged-tok",
          expiresIn: 300,
          scopes: "identity:read kv:read kv:write-trial",
        },
        signInRequired: true,
      },
    });
    await env.maypop.ready();

    assert.equal(env.maypop.app.id, "bridged-app");
    assert.equal(env.maypop.standalone, true);
    assert.equal(env.maypop.signInRequired, true);
    assert.deepEqual(replies, [{ type: "maypop:ready" }]);
    assert.equal(requests.length, 1);
    assert.match(requests[0], /\/app-api\/me$/);
  } finally {
    env.restore();
  }
});

test("bridged 403 guest session rejects readiness with maypop/forbidden after a single POST", async () => {
  let guestCalls = 0;
  const env = await createRuntimeEnv("standalone-bridged-403", {
    topLevel: true,
    mount: "",
    href: "https://private-app.maypop.dev/index.html",
    bridgeAppUrl: "https://maypop.example/app/private-app",
    fetchImpl: async (url) => {
      if (url === "/_maypop/guest-session") {
        guestCalls += 1;
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await assert.rejects(
      () => env.maypop.ready(),
      (error) => error?.code === "maypop/forbidden" && error?.status === 403,
    );
    assert.equal(guestCalls, 1);
  } finally {
    env.restore();
  }
});

test("direct UUID host with both bridge and SDK wrappers rewrites share and clipboard links to the canonical Maypop URL", async () => {
  const appId = "2f1c9b4e-8d7a-4c3b-9e5f-1a2b3c4d5e6f";
  const canonicalUrl = "https://maypop.example/app/kv-showoff";
  const href = `https://${appId}.maypop.dev/index.html?v=bafy&reload=0&seed=42#/level/2`;
  let guestCalls = 0;
  const env = await createRuntimeEnv("standalone-uuid-both-wrappers", {
    topLevel: true,
    mount: "",
    href,
    bridgeAppUrl: canonicalUrl,
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        guestCalls += 1;
        return Response.json({
          sessionId: "sess-uuid",
          appId,
          appName: "KV Showoff",
          apiBase,
          appUrl: canonicalUrl,
          context: { appId, apiBase, appUrl: canonicalUrl },
          token: { token: "tok-uuid", expiresIn: 300, scopes: "identity:read" },
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    assert.equal(guestCalls, 1);

    await navigator.share({
      url: location.href,
      text: `Play ${location.href}!`,
    });
    await navigator.clipboard.writeText(`Copy ${location.href}`);

    const expected = `${canonicalUrl}?seed=42&launchPath=%2Flevel%2F2`;
    assert.deepEqual(env.shared, [
      { url: expected, text: `Play ${expected}!` },
    ]);
    assert.deepEqual(env.copied, [`Copy ${expected}`]);
  } finally {
    env.restore();
  }
});

test("a direct app without a port or context flag reports standalone and supports sharing, navigation, products, ownership and purchase through the app's own checkout step", async () => {
  const appId = "2f1c9b4e-8d7a-4c3b-9e5f-1a2b3c4d5e6f";
  const targetId = "11111111-2222-4333-8444-555555555555";
  const missingId = "66666666-7777-4888-8999-aaaaaaaaaaaa";
  let ownedSkus = [];
  let releaseOpen;
  const docListeners = new Map();

  const env = await createRuntimeEnv("standalone-direct-fallbacks", {
    topLevel: true,
    mount: "",
    href: "https://kv-showoff.maypop.dev/index.html?v=cid1",
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        return Response.json({
          sessionId: "sess-direct",
          appId,
          appName: "KV Showoff",
          apiBase,
          appUrl: "https://maypop.example/app/kv-showoff",
          context: {
            appId,
            apiBase,
            appUrl: "https://maypop.example/app/kv-showoff",
          },
          token: {
            token: "tok-direct",
            expiresIn: 300,
            scopes: "identity:read",
          },
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(viewer);
      if (url === "/_maypop/checkout/start") {
        assert.equal(JSON.parse(_options.body).productId, "product-1");
        return Response.json({
          checkoutUrl:
            "https://kv-showoff.maypop.dev/_maypop/checkout/open?state=nonce",
        });
      }
      if (url.endsWith("/app-api/products")) {
        return Response.json({
          status: "available",
          products: [
            {
              id: "product-1",
              sku: "pro",
              name: "Pro",
              kind: "one_time",
              amount: 499,
              currency: "usd",
              displayPrice: "$4.99",
            },
          ],
        });
      }
      if (url.endsWith("/app-api/owned")) {
        return Response.json({ skus: ownedSkus });
      }
      if (url.endsWith(`/app-api/apps/${targetId}/resolve`)) {
        await new Promise((resolve) => {
          releaseOpen = resolve;
        });
        return Response.json({ url: "https://target-app.maypop.dev/" });
      }
      if (url.endsWith(`/app-api/apps/${missingId}/resolve`)) {
        return new Response(null, { status: 404 });
      }
      return new Response(null, { status: 404 });
    },
  });

  globalThis.document.visibilityState = "visible";
  globalThis.document.addEventListener = (type, fn) => {
    if (!docListeners.has(type)) docListeners.set(type, []);
    docListeners.get(type).push(fn);
  };

  try {
    await env.maypop.ready();
    assert.equal(env.maypop.standalone, true);

    await env.maypop.share({ path: "/level/7", title: "Level 7" });
    assert.deepEqual(env.shared, [
      { title: "Level 7", url: "https://kv-showoff.maypop.dev/#/level/7" },
    ]);

    navigator.share = async () => {
      const err = new Error("aborted");
      err.name = "AbortError";
      throw err;
    };
    await env.maypop.share({ path: "/level/8" });
    assert.deepEqual(env.copied, []);

    navigator.share = async () => {
      throw new Error("blocked");
    };
    await env.maypop.share({ path: "/level/9" });
    assert.deepEqual(env.copied, ["https://kv-showoff.maypop.dev/#/level/9"]);

    await assert.rejects(
      () => env.maypop.group.openSettings("members"),
      (error) => error?.code === "maypop/unsupported",
    );

    await assert.rejects(
      () => env.maypop.apps.open("not-a-uuid"),
      (error) => error?.code === "maypop/app-not-found",
    );
    await assert.rejects(
      () => env.maypop.apps.open(missingId),
      (error) => error?.code === "maypop/app-not-found",
    );

    const firstOpen = env.maypop.apps.open(targetId);
    await delay(10);
    await assert.rejects(
      () => env.maypop.apps.open(targetId),
      (error) => error?.code === "maypop/error",
    );
    releaseOpen();
    await firstOpen;
    assert.deepEqual(env.assignedUrls, ["https://target-app.maypop.dev/"]);

    const catalog = await env.maypop.products();
    assert.deepEqual(catalog, {
      status: "available",
      products: [
        {
          id: "product-1",
          sku: "pro",
          name: "Pro",
          kind: "one_time",
          amount: 499,
          currency: "usd",
          display: "$4.99",
        },
      ],
    });

    const initialOwned = await env.maypop.owned();
    assert.deepEqual(initialOwned, { status: "available", skus: [] });

    let ownedChanges = 0;
    const unsub = env.maypop.on("ownedchange", () => {
      ownedChanges += 1;
    });
    ownedSkus = ["pro"];
    env.listeners.get("focus")({ type: "focus" });
    await delay(20);
    assert.equal(ownedChanges, 1);

    for (const fn of docListeners.get("visibilitychange") ?? []) {
      fn({ type: "visibilitychange" });
    }
    await delay(20);
    assert.equal(ownedChanges, 1);
    assert.deepEqual(await env.maypop.purchase("pro"), { status: "pending" });
    assert.equal(
      env.assignedUrls.at(-1),
      "https://kv-showoff.maypop.dev/_maypop/checkout/open?state=nonce",
    );
    unsub();
  } finally {
    env.restore();
  }
});

for (const [served, bridgeAppUrl] of [
  ["by a bridge-injected page", "https://maypop.example/app/kv-showoff"],
  ["by a page without the bridge", undefined],
]) {
  test(`running out of AI credits shows one notice ${served}`, async () => {
    const env = await createRuntimeEnv(`ai-limit-${bridgeAppUrl ?? "sdk"}`, {
      topLevel: true,
      mount: "",
      href: "https://kv-showoff.maypop.dev/board",
      bridgeAppUrl,
      fetchImpl: async (url, _options, apiBase) => {
        if (url === "/_maypop/guest-session") {
          const appUrl = "https://maypop.example/app/kv-showoff";
          return Response.json({
            context: { appId: "app-1", apiBase, appUrl },
            token: {
              token: "tok",
              expiresIn: 300,
              scopes: "identity:read ai:use",
            },
            me: viewer,
          });
        }
        if (url.endsWith("/app-api/me")) return Response.json(viewer);
        return Response.json(
          { error: "out of credits", code: "quota_exceeded" },
          { status: 402 },
        );
      },
    });
    try {
      await env.maypop.ready();
      for (const prompt of ["one", "two"]) {
        await assert.rejects(() =>
          env.maypop.ai.chat({ messages: [{ role: "user", content: prompt }] }),
        );
      }
      await delay(20);
      assert.equal(env.aiLimitNotices().length, 1);
    } finally {
      env.restore();
    }
  });
}
