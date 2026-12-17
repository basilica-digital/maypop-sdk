import assert from "node:assert/strict";
import { test } from "node:test";

const listeners = new Map();
const window = { addEventListener: (type, fn) => listeners.set(type, fn) };
window.parent = window;
Object.assign(globalThis, {
  window,
  document: {
    addEventListener() {},
    documentElement: { dataset: {}, style: {} },
    visibilityState: "visible",
  },
  location: { hash: "" },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {},
});
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  timer.unref?.();
  return timer;
};
const fetched = [];
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  return new Response(JSON.stringify({ error: "down" }), { status: 500 });
};
const { maypop } = await import("@basilica-digital/maypop-sdk");

const ME = {
  id: "member-1",
  username: "ada",
  role: "writer",
  avatarUrl: null,
  connected: true,
  isAnonymous: false,
  scopes: "identity:read kv:write",
};

test("an init from a window other than the parent cannot take over the app", () => {
  const replies = [];
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: "http://opened-page.test" },
      token: { token: "forged", expiresIn: 3600, scopes: ME.scopes },
    },
    source: {},
    ports: [{ postMessage: (m) => replies.push(m), start() {}, close() {} }],
  });
  assert.deepEqual(replies, []);
});

test("an init carrying me makes the app ready without asking for it", async () => {
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: "http://api.test" },
      token: { token: "token", expiresIn: 3600, scopes: ME.scopes },
      me: ME,
    },
    source: window,
    ports: [{ postMessage() {}, start() {}, close() {} }],
  });
  await maypop.ready();
  assert.deepEqual(maypop.user, ME);
  assert.deepEqual(
    fetched.filter((url) => url.endsWith("/app-api/me")),
    [],
  );
});
