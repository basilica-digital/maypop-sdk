import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

// INTENT(links an app builds on its own domain open it on Maypop with the path in the address): an app on its own domain (the native app view, a standalone tab) builds share links with `maypop.link.to()`; without a base from the shell that call fails, and apps fall back to their own `location`.

const HOST_JS = await readFile(
  new URL("../dist/host.js", import.meta.url),
  "utf8",
);
const APP = "0b6f8d1e-3c1a-4a51-9f7e-2d4c8b0e9a11";
const APP_ORIGIN = `https://${APP}.apps.maypop.example`;

const inert = new Proxy(() => {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => "" : inert),
  set: () => true,
  apply: () => inert,
  construct: () => inert,
});

function element(extra = {}) {
  return new Proxy(
    { hidden: false, textContent: "", append() {}, ...extra },
    { get: (t, k) => (k in t ? t[k] : inert) },
  );
}

async function shellInit(origin = APP_ORIGIN, extra = {}) {
  const inits = [];
  const frame = element({
    contentWindow: { postMessage: (message) => inits.push(message) },
    addEventListener() {},
  });
  const elements = { status: element({ style: inert }), app: frame };
  const page = {
    __MAYPOP_SHELL__: {
      apiBase: "https://api.maypop.example",
      mount: "",
      maypopOrigin: "https://maypop.example",
      appId: APP,
    },
    location: {
      href: `${origin}/_maypop/shell`,
      search: "",
      origin,
      reload() {},
    },
    document: new Proxy(
      {
        getElementById: (id) => elements[id] ?? null,
        createElement: () => ({}),
        querySelector: () => null,
        querySelectorAll: () => [],
      },
      { get: (t, k) => (k in t ? t[k] : inert) },
    ),
    navigator: { userAgent: "test" },
    top: {},
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    getComputedStyle: () => ({ paddingTop: "0" }),
    screen: { width: 390, height: 844 },
    innerHeight: 844,
    history: { replaceState() {} },
    setTimeout: () => 0,
    clearTimeout() {},
    setInterval: () => 0,
    MessageChannel: class {
      port1 = { postMessage() {} };
      port2 = {};
    },
    fetch: async (url) =>
      String(url).includes("/_maypop/session/access")
        ? new Response(
            JSON.stringify({
              sessionId: "s",
              token: "t",
              expiresIn: 3600,
              scopes: "identity:read",
              appId: APP,
              appName: "App",
            }),
            { headers: { "content-type": "application/json" } },
          )
        : new Response(null, { status: 404 }),
    console: { error() {}, warn() {}, log() {} },
    URL,
    URLSearchParams,
    Response,
    Promise,
    JSON,
    ...extra,
  };
  page.window = page;
  page.self = page;
  vm.runInNewContext(HOST_JS, page);
  await new Promise((r) => setTimeout(r, 20));
  const init = inits.find((m) => m.type === "maypop:init");
  assert.ok(init, "the shell sent the app its init message");
  return init;
}

const shared = [];
const copied = [];
const listeners = new Map();
const window = {
  addEventListener: (type, fn) => listeners.set(type, fn),
};
window.parent = window;

function frameAt(href) {
  const { origin, hash } = new URL(href);
  Object.defineProperty(globalThis, "location", {
    configurable: true,
    value: { hash, origin, href },
  });
}

async function appWith(init, href = `${APP_ORIGIN}/`) {
  frameAt(href);
  if (!globalThis.window) {
    Object.defineProperties(globalThis, {
      document: {
        configurable: true,
        value: {
          addEventListener() {},
          documentElement: { dataset: {}, style: {} },
          visibilityState: "visible",
        },
      },
      navigator: {
        configurable: true,
        value: {
          share(data) {
            shared.push(data);
            return Promise.resolve();
          },
          clipboard: {
            writeText(text) {
              copied.push(text);
              return Promise.resolve();
            },
          },
        },
      },
      window: { configurable: true, value: window },
    });
    const realSetTimeout = globalThis.setTimeout;
    globalThis.setTimeout = (fn, ms, ...args) => {
      const timer = realSetTimeout(fn, ms, ...args);
      timer.unref?.();
      return timer;
    };
    globalThis.fetch = async () =>
      new Response(JSON.stringify({ id: "viewer", username: "v" }), {
        headers: { "Content-Type": "application/json" },
      });
  }
  const { maypop } = await import("@basilica-digital/maypop-sdk");
  listeners.get("message")({
    data: JSON.parse(JSON.stringify(init)),
    source: window,
    ports: [{ postMessage() {}, start() {}, close() {}, onmessage: null }],
  });
  await maypop.ready();
  return maypop;
}

const MAYPOP_FRAME = `${APP_ORIGIN}/index.html?v=bafy123&reload=0`;
const inMaypop = (appUrl) => ({
  type: "maypop:init",
  context: { appId: APP, apiBase: "https://api.maypop.example", appUrl },
  token: { token: "t", expiresIn: 3600, scopes: "identity:read" },
});

test("links an app builds on its own domain open it on Maypop with the path in the address", async () => {
  const maypop = await appWith(await shellInit());

  assert.equal(maypop.link.to(), `https://maypop.example/app/${APP}`);
  assert.equal(maypop.link.to("/"), `https://maypop.example/app/${APP}`);
  for (const path of ["", null, "//evil", "https://evil.example/"]) {
    assert.throws(() => maypop.link.to(path), { code: "maypop/invalid-path" });
  }

  assert.equal(
    maypop.link.to("/challenge/2026-12-22/23745"),
    `https://maypop.example/app/${APP}/p/challenge/2026-12-22/23745`,
  );
  assert.equal(
    maypop.link.to("/challenge/7?invite=abc#round-2"),
    `https://maypop.example/app/${APP}/p/challenge/7?invite=abc#round-2`,
  );
  assert.equal(
    maypop.link.to("/../../../settings"),
    `https://maypop.example/app/${APP}/p/settings`,
  );
});

test("links an app builds on its slug host open it there by its fragment", async () => {
  const slugHost = "https://factory.apps.maypop.example";
  const maypop = await appWith(
    await shellInit(slugHost),
    `${slugHost}/?v=bafy123&shell=1`,
  );

  assert.equal(maypop.link.to(), `${slugHost}/`);
  assert.equal(maypop.link.to("/"), `${slugHost}/`);
  assert.equal(maypop.link.to("/level/2"), `${slugHost}/#/level/2`);
});

test("an app on its slug host inside the Maypop phone app links to its Maypop page", async () => {
  const init = await shellInit("https://factory.apps.maypop.example", {
    ReactNativeWebView: { postMessage() {} },
  });
  assert.equal(init.context.appUrl, "https://maypop.example/app/factory");
});

test("an app sharing its own location shares the Maypop link with its path in the address", async () => {
  const appUrl = "https://maypop.example/app/3d-factory";
  const maypop = await appWith(inMaypop(appUrl), MAYPOP_FRAME);
  assert.equal(maypop.link.to(), appUrl);

  shared.length = 0;
  await navigator.share({
    title: "My factory",
    text: `Look at my factory ${MAYPOP_FRAME}. Also see https://example.com/index.html?v=1`,
    url: MAYPOP_FRAME,
  });
  assert.deepEqual(shared, [
    {
      title: "My factory",
      text: `Look at my factory ${appUrl}. Also see https://example.com/index.html?v=1`,
      url: appUrl,
    },
  ]);

  frameAt(`${MAYPOP_FRAME}&seed=42#/level/2`);
  copied.length = 0;
  await navigator.clipboard.writeText(`Beat me! ${location.href}`);
  assert.deepEqual(copied, [`Beat me! ${appUrl}/p/level/2?seed=42`]);

  const frameOrigin = new URL(MAYPOP_FRAME).origin;
  copied.length = 0;
  await navigator.clipboard.writeText(
    `Play ${frameOrigin} with me! ${frameOrigin}.`,
  );
  assert.deepEqual(copied, [`Play ${appUrl} with me! ${appUrl}.`]);

  frameAt(`${MAYPOP_FRAME}#scores`);
  copied.length = 0;
  await navigator.clipboard.writeText(location.href);
  assert.deepEqual(copied, [`${appUrl}#scores`]);
});

test("an app sharing its own location on its standalone host shares that host cleanly", async () => {
  for (const host of [
    "https://factory.apps.maypop.example",
    "https://games.example.com",
  ]) {
    await appWith(
      inMaypop(`${host}/`),
      `${host}/index.html?v=bafy&shell=1#/level/2`,
    );
    shared.length = 0;
    copied.length = 0;
    await navigator.share({
      url: location.href,
      text: `Play ${location.href}`,
    });
    await navigator.clipboard.writeText(`${host}/board?v=bafy&reload=0&seed=7`);
    assert.deepEqual(shared, [
      { url: `${host}/#/level/2`, text: `Play ${host}/#/level/2` },
    ]);
    assert.deepEqual(copied, [`${host}/board?seed=7`]);
  }
});
