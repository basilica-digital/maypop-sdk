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
// The host-answer window is 5 s; shrink it so a silent host fails fast.
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms === 5_000 ? 20 : ms, ...args);
  timer.unref?.();
  return timer;
};
globalThis.fetch = async () =>
  new Response(JSON.stringify({ id: "viewer", username: "viewer" }));
const { maypop } = await import("@basilica-digital/maypop-sdk");

function connect() {
  const port = {
    sent: [],
    postMessage(m) {
      this.sent.push(m);
    },
    start() {},
    close() {},
  };
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: "http://api.test" },
      token: { token: "token", expiresIn: 3600, scopes: "identity:read" },
    },
    source: window,
    ports: [port],
  });
  return port;
}
const reply = (port, data) => port.onmessage({ data });
const lastRequest = (port) => port.sent.at(-1);

let port = connect();
await maypop.ready();

// Apps on hosts that predate purchases must degrade, not hang.
test("a host that never answers resolves unavailable", async () => {
  assert.deepEqual(await maypop.purchase("prod_1"), {
    status: "unavailable",
    reason: "unsupported",
  });
  assert.deepEqual(await maypop.products(), {
    status: "unavailable",
    reason: "unsupported",
  });
  assert.deepEqual(await maypop.owned(), {
    status: "unavailable",
    reason: "unsupported",
  });
});

// Price and seller come from Maypop's catalog, never from the app's message.
test("the purchase request carries only the product id", async () => {
  const done = maypop.purchase("prod_1");
  await new Promise((r) => realSetTimeout(r, 0));
  const request = lastRequest(port);
  assert.deepEqual(Object.keys(request).sort(), ["id", "product", "type"]);
  assert.equal(request.product, "prod_1");
  reply(port, {
    type: "maypop:purchase-result",
    id: request.id,
    result: { status: "cancelled" },
  });
  assert.deepEqual(await done, { status: "cancelled" });
});

// A buyer can take longer than the host-answer window to pay.
test("an open sheet outlives the host-answer window", async () => {
  const done = maypop.purchase("prod_1");
  await new Promise((r) => realSetTimeout(r, 0));
  const { id } = lastRequest(port);
  reply(port, { type: "maypop:purchase-open", id });
  await new Promise((r) => realSetTimeout(r, 60));
  reply(port, {
    type: "maypop:purchase-result",
    id,
    result: {
      status: "purchased",
      product: { id: "prod_1", sku: "pro", amount: 1 },
    },
  });
  assert.deepEqual(await done, {
    status: "purchased",
    product: { id: "prod_1", sku: "pro" },
  });
});

// A host that restarts mid-checkout may already have charged the buyer.
test("a re-init during an open sheet resolves pending", async () => {
  const done = maypop.purchase("prod_1");
  await new Promise((r) => realSetTimeout(r, 0));
  reply(port, { type: "maypop:purchase-open", id: lastRequest(port).id });
  port = connect();
  assert.deepEqual(await done, { status: "pending" });
});
