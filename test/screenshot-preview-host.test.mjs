import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const listeners = new Map();
const window = {
  addEventListener(type, fn) {
    listeners.set(type, [...(listeners.get(type) ?? []), fn]);
  },
  postMessage(data) {
    queueMicrotask(() => {
      for (const fn of listeners.get("message") ?? []) {
        fn({ source: window, data, ports: [] });
      }
    });
  },
};
window.self = window;
window.top = window;
window.parent = window;
Object.assign(globalThis, {
  window,
  document: {
    addEventListener() {},
    documentElement: { dataset: {}, style: {} },
    visibilityState: "visible",
  },
  location: {
    hash: "",
    origin: "https://b-cid.apps.test",
    href: "https://b-cid.apps.test/",
  },
});
const fetched = [];
globalThis.fetch = async (url) => {
  fetched.push(String(url));
  return new Response("{}", { status: 404 });
};

const previewHost = readFileSync(
  new URL(
    "../../backend/services/screenshot-worker/src/preview-host.js",
    import.meta.url,
  ),
  "utf8",
);
const delivery = { tick: null, cleared: false };
globalThis.setInterval = (fn) => {
  delivery.tick = fn;
  return 1;
};
globalThis.clearInterval = () => {
  delivery.cleared = true;
};
new Function(previewHost)();
for (let i = 0; i < 1000; i++) delivery.tick();
await new Promise((resolve) => setImmediate(resolve));
const { maypop } = await import("@basilica-digital/maypop-sdk");

test("a screenshot of a top-level app whose SDK loads late renders read-only instead of waiting on a guest session", async () => {
  delivery.tick();
  await Promise.race([
    maypop.ready(),
    new Promise((_, reject) =>
      setTimeout(
        () => reject(new Error("preview never delivered")),
        1000,
      ).unref(),
    ),
  ]);
  assert.equal(maypop.preview, true);
  assert.equal(maypop.mode, "read-only");
  assert.equal(await maypop.kv.get("plans"), null);
  await assert.rejects(maypop.kv.set("plans", []), {
    code: "maypop/read-only",
  });
  assert.deepEqual(fetched, []);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(window.__maypopPreviewHost, "ready");
  assert.equal(delivery.cleared, true);
  assert.equal(window.confirm("Delete?"), false);
});
