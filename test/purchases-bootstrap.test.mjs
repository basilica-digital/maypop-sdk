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
  const timer = realSetTimeout(fn, ms === 5_000 ? 20 : ms, ...args);
  timer.unref?.();
  return timer;
};
// The identity load fails, so `maypop.ready()` rejects.
globalThis.fetch = async () =>
  new Response(JSON.stringify({ error: "forbidden" }), { status: 403 });
const { maypop } = await import("@basilica-digital/maypop-sdk");
listeners.get("message")({
  data: {
    type: "maypop:init",
    context: { appId: "app", apiBase: "http://api.test" },
    token: { token: "token", expiresIn: 3600, scopes: "identity:read" },
  },
  source: window,
  ports: [{ postMessage() {}, start() {}, close() {} }],
});
await assert.rejects(maypop.ready());

// A failed identity load must not turn the purchase calls into rejections
// (useMaypopOwned would stay loading forever).
test("purchase calls still resolve when the identity load fails", async () => {
  assert.deepEqual(await maypop.purchase("prod_1"), {
    status: "unavailable",
    reason: "unsupported",
  });
  assert.deepEqual(await maypop.owned(), {
    status: "unavailable",
    reason: "unsupported",
  });
});
