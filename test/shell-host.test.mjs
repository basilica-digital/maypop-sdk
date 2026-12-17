import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

import { FakeStyleSheet, fakePage } from "./fake-dom.mjs";

const HOST_JS = await readFile(
  new URL("../dist/host.js", import.meta.url),
  "utf8",
);
const APP = "0b6f8d1e-3c1a-4a51-9f7e-2d4c8b0e9a11";

/** Answers any property read or call with itself: the page parts the boot path touches but these tests don't read. */
const inert = new Proxy(() => {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => "" : inert),
  set: () => true,
  apply: () => inert,
  construct: () => inert,
});

function element(extra = {}) {
  return new Proxy(
    {
      hidden: false,
      textContent: "",
      children: [],
      append(c) {
        this.children.push(c);
      },
      ...extra,
    },
    { get: (t, k) => (k in t ? t[k] : inert) },
  );
}

/**
 * Runs the built shell host in a page with `fetch` given. Returns the status
 * line, what the app frame's port received, and a way to send it messages.
 */
function shellPage({ fetch, nativeView, config = {}, dom, framed = true }) {
  let statusDisplay = nativeView ? "none" : "flex";
  const status = element({
    style: {
      setProperty(name, value, priority) {
        if (name === "display" && priority === "important")
          statusDisplay = value;
      },
    },
  });
  Object.defineProperty(status, "display", { get: () => statusDisplay });
  let reloads = 0;
  const assignedUrls = [];
  const update = element({ hidden: true });
  const timers = [];
  const port = {
    onmessage: null,
    sent: [],
    postMessage(m) {
      this.sent.push(m);
    },
  };
  const messages = [];
  const navigations = [];
  const frame = element({
    contentWindow: { postMessage: (message) => messages.push(message) },
    addEventListener() {},
  });
  Object.defineProperty(frame, "src", {
    set: (value) => navigations.push(value),
  });
  const elements = { status, app: frame, update, ...dom?.elements };
  const document = new Proxy(
    {
      getElementById: (id) => elements[id] ?? null,
      createElement: () => ({}),
      querySelector: () => null,
      querySelectorAll: () => [],
      ...(dom && {
        createElement: dom.document.createElement,
        createElementNS: dom.document.createElementNS,
        documentElement: dom.document.documentElement,
        body: dom.document.body,
      }),
    },
    { get: (t, k) => (k in t ? t[k] : inert) },
  );
  const window = {
    __MAYPOP_SHELL__: {
      apiBase: "https://api.maypop.example",
      mount: "",
      maypopOrigin: "https://maypop.example",
      appId: APP,
      ...config,
    },
    MutationObserver: dom?.MutationObserver,
    CSSStyleSheet: dom && FakeStyleSheet,
    location: {
      href: "https://app.example/_maypop/shell",
      search: "",
      origin: "https://app.example",
      reload: () => reloads++,
      assign: (url) => assignedUrls.push(String(url)),
    },
    document,
    navigator: { userAgent: "test" },
    top: {},
    ReactNativeWebView: nativeView,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener() {},
    getComputedStyle: () => ({ paddingTop: "0" }),
    screen: { width: 390, height: 844 },
    innerHeight: 844,
    history: { replaceState() {} },
    setTimeout: (callback, ms) => timers.push({ callback, ms }),
    clearTimeout() {},
    setInterval: () => 0,
    MessageChannel: class {
      port1 = port;
      port2 = {};
    },
    fetch,
    console: { error() {}, warn() {}, log() {} },
    URL,
    URLSearchParams,
    Response,
    Promise,
    JSON,
  };
  window.window = window;
  window.self = window;
  if (!framed) window.top = window;
  vm.runInNewContext(HOST_JS, window);
  return {
    status,
    port,
    update,
    timers,
    window,
    messages,
    navigations,
    assignedUrls,
    reloads: () => reloads,
  };
}

const settle = () => new Promise((r) => setTimeout(r, 20));

function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

// A web tab opened onto the shell address has no cookie, so the shell's
// access request is refused. The page must link to the app in Maypop, not
// ask the person to scan a code.
test("the shell on the web without a session links to the app in Maypop", async () => {
  const { status } = shellPage({
    fetch: async (url) =>
      String(url).includes("/_maypop/session/access")
        ? new Response(null, { status: 401 })
        : new Response(null, { status: 404 }),
  });
  await settle();
  assert.equal(status.hidden, false);
  assert.doesNotMatch(status.textContent, /scan/i);
  assert.equal(status.children.length, 1);
  assert.equal(status.children[0].href, `https://maypop.example/app/${APP}`);
});

// INTENT(a cold native shell opens exactly once after a late session handover): Android can run the hosted shell before its native fetch bridge exists.
test("a cold native shell opens exactly once after a late session handover", async () => {
  const page = shellPage({
    fetch: async () => new Response(null, { status: 401 }),
    nativeView: { postMessage() {} },
  });
  await settle();
  assert.deepEqual(page.navigations, []);

  let handover;
  const minted = new Promise((resolve) => {
    handover = resolve;
  });
  page.window.__maypopLanguage = "pt";
  page.window.__maypopSession = handover;
  page.window.fetch = async (url) =>
    url === "/_maypop/session/access"
      ? json(await minted)
      : json({ contentCid: "live" });
  page.timers.shift()?.callback();
  await settle();
  assert.deepEqual(page.navigations, []);
  const session = { sessionId: "s", token: "t", expiresIn: 3600, appId: APP };
  page.window.__maypopSession(session);
  page.window.__maypopSession(session);
  await settle();

  assert.deepEqual(page.navigations, ["/?v=live&shell=1"]);
  page.window.__maypopSetLanguage("es");
  const languages = page.messages.filter((m) => m.type === "maypop:language");
  assert.equal(languages[0].language, "pt");
  assert.equal(languages.at(-1).language, "es");
});

test("a native session refusal after a late bridge never opens the app or retries", async () => {
  const page = shellPage({
    fetch: async () => new Response(null, { status: 401 }),
    nativeView: { postMessage() {} },
  });
  await settle();
  let requests = 0;
  page.window.__maypopSession = () => {};
  page.window.fetch = async () => {
    requests++;
    return new Response(null, { status: 403 });
  };
  page.timers.shift()?.callback();
  await settle();
  assert.equal(requests, 1);
  assert.deepEqual(page.navigations, []);
  assert.deepEqual(page.timers, []);
});

async function advanceTimers(page, duration) {
  let elapsed = 0;
  while (page.timers.length && elapsed + page.timers[0].ms <= duration) {
    const timer = page.timers.shift();
    elapsed += timer.ms;
    timer.callback();
    await new Promise((resolve) => setImmediate(resolve));
  }
}

// INTENT(an expired native bridge wait shows a working reload link): the native stylesheet hides the shell status even when its text changes.
test("an expired native bridge wait shows a working reload link", async () => {
  const page = shellPage({
    fetch: async () => new Response(null, { status: 401 }),
    nativeView: { postMessage() {} },
  });
  await settle();
  await advanceTimers(page, 10_000);
  await settle();

  assert.deepEqual(page.navigations, []);
  assert.equal(page.status.hidden, false);
  assert.notEqual(page.status.display, "none");
  assert.match(page.status.textContent, /could not open/i);
  const retry = page.status.children[0];
  assert.ok(retry);
  assert.equal(retry.href, page.window.location.href);
  retry.onclick({ preventDefault() {} });
  assert.equal(page.reloads(), 1);
});

test("a bridge arriving during the last wait interval still opens the native app", async () => {
  const page = shellPage({
    fetch: async () => new Response(null, { status: 401 }),
    nativeView: { postMessage() {} },
  });
  await settle();
  await advanceTimers(page, 9_900);
  await settle();

  page.window.__maypopSession = () => {};
  page.window.fetch = async (url) =>
    url === "/_maypop/session/access"
      ? json({ sessionId: "s", token: "t", expiresIn: 3600, appId: APP })
      : json({ contentCid: "live" });
  await advanceTimers(page, 100);
  await settle();

  assert.deepEqual(page.navigations, ["/?v=live&shell=1"]);
  assert.deepEqual(page.status.children, []);
});

// The native app view hides the shell's status line and recovers from a
// refused session itself: its tap on the shell's own access request reports
// `access-lost`. A refresh the server refuses must go through that request,
// and the app must hear `maypop:revoked`, or the person stays on a dead app.
test("a refused refresh in the native app view reaches the native host", async () => {
  const toNative = [];
  const server = async (url) => {
    if (String(url).includes("/_maypop/session/access")) {
      return new Response(null, { status: 401 });
    }
    return new Response(null, { status: 404 });
  };
  // Modelled on the native app view's tap: the first access request gets
  // the session the view minted, later ones go to the server.
  let answered = false;
  const tap = async (input, init) => {
    const url = String(input);
    if (!url.includes("/_maypop/session/access")) return server(input, init);
    if (!answered) {
      answered = true;
      return json({
        sessionId: "s",
        token: "t",
        expiresIn: 3600,
        scopes: [],
        appId: APP,
        appName: "App",
      });
    }
    const res = await server(input, init);
    if (res.status >= 400 && res.status < 500) {
      toNative.push({ type: "access-lost" });
    }
    return res;
  };
  const { status, port } = shellPage({
    fetch: tap,
    nativeView: { postMessage: (m) => toNative.push(JSON.parse(m)) },
  });
  await settle();
  assert.equal(
    typeof port.onmessage,
    "function",
    "the shell offered the app its port",
  );

  port.onmessage({ data: { type: "maypop:refresh" } });
  await settle();
  assert.deepEqual(toNative, [{ type: "access-lost" }]);
  assert.deepEqual(JSON.parse(JSON.stringify(port.sent)), [
    { type: "maypop:revoked" },
  ]);
  // Nothing the view hides is offered as the way out.
  assert.doesNotMatch(status.textContent, /expired|scan/i);
});

// The shell loads the app at the revision it read during boot, and the update
// check must compare later polls with that one. A revision published between
// boot and the first poll has to raise the "new version" banner, not become
// the baseline.
test("an update published right after boot shows the banner on the first poll", async () => {
  const revisions = ["cid-loaded", "cid-published"];
  const { update, timers } = shellPage({
    fetch: async (url) => {
      const path = String(url);
      if (path.includes("/_maypop/session/access")) {
        return json({
          sessionId: "s",
          token: "t",
          expiresIn: 3600,
          scopes: [],
          appId: APP,
          appName: "App",
        });
      }
      if (path.includes("/_maypop/revision"))
        return json({ contentCid: revisions.shift() ?? "cid-published" });
      return new Response(null, { status: 404 });
    },
  });
  await settle();
  const firstPoll = timers.find((timer) => timer.ms === 5_000);
  assert.ok(firstPoll, "the update check schedules its first poll");
  firstPoll.callback();
  await settle();
  assert.equal(update.hidden, false);
});

// On iOS and Android every product is digital and stays off Maypop's own
// checkout: a purchase in the native app view must answer `platform` at
// once, without opening anything, rather than leave the app on the SDK's
// silent-host timeout.
test("a purchase in the native app view answers unavailable for the platform", async () => {
  const { port } = shellPage({
    fetch: async (url) =>
      String(url).includes("/_maypop/session/access")
        ? json({
            sessionId: "s",
            token: "t",
            expiresIn: 3600,
            scopes: [],
            appId: APP,
            appName: "App",
          })
        : new Response(null, { status: 404 }),
    nativeView: { postMessage() {} },
  });
  await settle();
  port.onmessage({ data: { type: "maypop:ready" } });
  port.onmessage({
    data: { type: "maypop:purchase", id: "p1", product: "pro" },
  });
  assert.deepEqual(JSON.parse(JSON.stringify(port.sent)), [
    {
      type: "maypop:purchase-result",
      id: "p1",
      result: { status: "unavailable", reason: "platform" },
    },
  ]);
});

test("an AI limit and a topic follow in the native app view reach the native host", async () => {
  const toNative = [];
  const { port } = shellPage({
    fetch: async (url) =>
      String(url).includes("/_maypop/session/access")
        ? json({
            sessionId: "s",
            token: "t",
            expiresIn: 3600,
            scopes: [],
            appId: APP,
            appName: "App",
          })
        : new Response(null, { status: 404 }),
    nativeView: { postMessage: (m) => toNative.push(JSON.parse(m)) },
  });
  await settle();
  const follow = { id: 1, topic: "news", status: "saved" };
  port.onmessage({ data: { type: "maypop:ai-limit" } });
  port.onmessage({ data: { type: "maypop:topic-follow", ...follow } });
  port.onmessage({ data: { type: "maypop:ready" } });
  port.onmessage({ data: { type: "maypop:ai-limit" } });
  port.onmessage({ data: { type: "maypop:topic-follow", ...follow } });
  assert.deepEqual(toNative, [
    { type: "ai-limit" },
    { type: "topic-follow", ...follow },
    { type: "ai-limit" },
    { type: "topic-follow", ...follow },
  ]);
});

const BADGE_URL =
  "https://maypop.ai/?utm_source=maypop_badge&utm_medium=published_app&utm_campaign=made_with_maypop&utm_content=tide-pools";

function badgeShell({ showBadge, nativeView, framed = false }) {
  const dom = fakePage();
  dom.elements = {
    install: dom.document.createElement("div"),
    update: dom.document.createElement("div"),
  };
  dom.elements.install.hidden = true;
  dom.elements.update.hidden = true;
  shellPage({
    fetch: async () => new Response(null, { status: 401 }),
    nativeView,
    config: { showBadge, badgeUrl: BADGE_URL },
    dom,
    framed,
  });
  return dom;
}

test("the shell shows the badge only when the app's config asks for it", () => {
  const shown = badgeShell({ showBadge: true }).badge();
  assert.ok(shown);
  assert.equal(
    shown.shadow.find((node) => node.tagName === "a").href,
    BADGE_URL,
  );
  assert.equal(badgeShell({ showBadge: false }).badge(), null);
  assert.equal(
    badgeShell({ showBadge: true, nativeView: { postMessage() {} } }).badge(),
    null,
  );
});

test("a shell framed by another page leaves the badge to that page", () => {
  assert.ok(badgeShell({ showBadge: true, framed: false }).badge());
  assert.equal(badgeShell({ showBadge: true, framed: true }).badge(), null);
});

test("the shell's badge steps aside while the install card is up", () => {
  const dom = badgeShell({ showBadge: true });
  const host = dom.badge();
  assert.match(host.style.cssText, /display: block/);
  dom.elements.install.hidden = false;
  dom.flush();
  assert.match(host.style.cssText, /display: none/);
  dom.elements.install.hidden = true;
  dom.flush();
  assert.match(host.style.cssText, /display: block/);
});

test("the shell on the web falls back to a guest session for public apps and refreshes via guest-session", async () => {
  const postedToFrame = [];
  let guestCalls = 0;
  let guestRefused = false;
  const page = shellPage({
    fetch: async (url) => {
      const path = String(url);
      if (path.includes("/_maypop/session/access")) {
        return new Response(null, { status: 401 });
      }
      if (path.includes("/_maypop/guest-session")) {
        guestCalls += 1;
        if (guestRefused) return new Response(null, { status: 403 });
        return json({
          sessionId: "guest-s",
          appId: APP,
          appName: "Public App",
          token: {
            token: `guest-tok-${guestCalls}`,
            expiresIn: 300,
            scopes: "identity:read kv:read kv:write-trial",
          },
          signInRequired: true,
        });
      }
      if (path.includes("/_maypop/revision")) {
        return json({ contentCid: "cid-pub" });
      }
      return new Response(null, { status: 404 });
    },
  });
  page.window.document.getElementById("app").contentWindow.postMessage = (
    msg,
  ) => postedToFrame.push(msg);

  await settle();
  assert.equal(guestCalls, 1);
  assert.deepEqual(page.navigations, ["/?v=cid-pub&shell=1"]);
  assert.equal(page.status.children.length, 0);

  page.port.onmessage({ data: { type: "maypop:ready" } });
  page.port.onmessage({ data: { type: "maypop:refresh" } });
  await settle();
  assert.equal(guestCalls, 2);
  assert.deepEqual(JSON.parse(JSON.stringify(page.port.sent)), [
    {
      type: "maypop:token",
      token: "guest-tok-2",
      expiresIn: 300,
      scopes: "identity:read kv:read kv:write-trial",
      signInRequired: true,
    },
  ]);

  guestRefused = true;
  page.port.onmessage({ data: { type: "maypop:refresh" } });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(page.port.sent.at(-1))), {
    type: "maypop:revoked",
  });
  assert.equal(page.status.hidden, false);
});

test("the shell propagates signInRequired changes on guest refresh and routes maypop:sign-in to Maypop", async () => {
  let guestCalls = 0;
  const page = shellPage({
    fetch: async (url) => {
      const path = String(url);
      if (path.includes("/_maypop/session/access")) {
        return new Response(null, { status: 401 });
      }
      if (path.includes("/_maypop/guest-session")) {
        guestCalls += 1;
        return json({
          sessionId: "guest-s",
          appId: APP,
          appName: "Public App",
          token: {
            token: `guest-tok-${guestCalls}`,
            expiresIn: 300,
            scopes:
              guestCalls === 1
                ? "identity:read kv:read kv:write-trial"
                : "identity:read kv:read",
          },
          signInRequired: guestCalls === 1,
        });
      }
      if (path.includes("/_maypop/revision")) {
        return json({ contentCid: "cid-pub" });
      }
      return new Response(null, { status: 404 });
    },
  });

  await settle();
  page.port.onmessage({ data: { type: "maypop:ready" } });
  page.port.onmessage({ data: { type: "maypop:sign-in" } });
  assert.deepEqual(page.assignedUrls, [`https://maypop.example/app/${APP}`]);

  page.port.onmessage({ data: { type: "maypop:refresh" } });
  await settle();
  assert.deepEqual(JSON.parse(JSON.stringify(page.port.sent)), [
    {
      type: "maypop:token",
      token: "guest-tok-2",
      expiresIn: 300,
      scopes: "identity:read kv:read",
      signInRequired: false,
    },
  ]);
});

test("the shell retries a transient guest refresh failure after 15s before the token expires", async () => {
  let guestCalls = 0;
  const page = shellPage({
    fetch: async (url) => {
      const path = String(url);
      if (path.includes("/_maypop/session/access")) {
        return new Response(null, { status: 401 });
      }
      if (path.includes("/_maypop/guest-session")) {
        guestCalls += 1;
        if (guestCalls === 2) return new Response(null, { status: 503 });
        return json({
          sessionId: "guest-s",
          appId: APP,
          appName: "Public App",
          token: {
            token: `guest-tok-${guestCalls}`,
            expiresIn: 300,
            scopes: "identity:read kv:read",
          },
          signInRequired: false,
        });
      }
      if (path.includes("/_maypop/revision")) {
        return json({ contentCid: "cid-pub" });
      }
      return new Response(null, { status: 404 });
    },
  });

  await settle();
  page.port.onmessage({ data: { type: "maypop:ready" } });

  const scheduled = page.timers.find((t) => t.ms === 240_000);
  assert.ok(scheduled, "schedules proactive guest refresh at 240s");
  await scheduled.callback();

  const shortRetry = page.timers.find((t) => t.ms === 15_000);
  assert.ok(shortRetry, "schedules 15s retry after transient 503");
  await shortRetry.callback();

  assert.equal(guestCalls, 3);
  assert.deepEqual(JSON.parse(JSON.stringify(page.port.sent)), [
    {
      type: "maypop:token",
      token: "guest-tok-3",
      expiresIn: 300,
      scopes: "identity:read kv:read",
      signInRequired: false,
    },
  ]);
});
