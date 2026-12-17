import assert from "node:assert/strict";
import { test } from "node:test";

const listeners = new Map();
const acks = [];
const window = {
  addEventListener(type, fn) {
    const previous = listeners.get(type);
    listeners.set(type, (event) => {
      previous?.(event);
      fn(event);
    });
  },
  postMessage: (message) => acks.push(message),
};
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
  value: { language: "pt-BR" },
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
  return new Response("{}", { status: 500 });
};
const { maypop } = await import("@basilica-digital/maypop-sdk");

test("only a changed parent language overrides the browser base language", () => {
  assert.equal(maypop.language, "pt");
  const seen = [];
  const off = maypop.on("languagechange", () => seen.push(maypop.language));
  const send = (language, source = window) =>
    listeners.get("message")({
      source,
      data: { type: "maypop:language", language },
      ports: [],
    });
  send("es", {});
  send("invalid");
  send("EN-us");
  send("en");
  off();
  send("fr");
  assert.deepEqual(seen, ["en"]);
  assert.equal(maypop.language, "fr");
  assert.equal(document.documentElement.lang, undefined);
});

const preview = (source = window) =>
  listeners.get("message")({
    data: {
      type: "maypop:preview",
      context: { appId: "app", apiBase: "http://api.test" },
    },
    source,
    ports: [],
  });

test("a preview from a window other than the parent is ignored", () => {
  preview({});
  assert.deepEqual(acks, []);
  assert.equal(maypop.preview, false);
});

test("a live thumbnail's preview makes the app ready and read-only without a session", async () => {
  preview();
  await maypop.ready();
  assert.deepEqual(acks, [{ type: "maypop:ready", preview: true }]);
  assert.equal(maypop.preview, true);
  assert.equal(maypop.user, null);
  assert.equal(maypop.mode, "read-only");
  assert.equal(maypop.app.id, "app");

  assert.equal(await maypop.kv.get("score"), null);
  await assert.rejects(maypop.kv.set("score", 1), { code: "maypop/read-only" });
  assert.deepEqual(await maypop.drive.list(), []);
  assert.deepEqual(await maypop.drive.listPage(), {
    files: [],
    nextCursor: null,
    hasMore: false,
  });
  await assert.rejects(maypop.drive.read("notes.txt"), {
    code: "maypop/read-only",
  });
  await assert.rejects(
    maypop.ai.chat({ messages: [{ role: "user", content: "hi" }] }),
    { code: "maypop/read-only" },
  );
  for (const call of [
    () => maypop.drive.url("cid"),
    () => maypop.drive.imageUrl("cid"),
    () => maypop.mcp.servers(),
    () => maypop.multiplayer.join(),
    () => maypop.multiplayer.connect(),
    () => maypop.share({ path: "/item/1" }),
  ]) {
    await assert.rejects(call(), { code: "maypop/read-only" });
  }
  assert.deepEqual(fetched, []);

  preview();
  assert.equal(acks.length, 2);
});

test("a KV subscriber in a live thumbnail renders the empty store instead of loading forever", async () => {
  const seen = [];
  const off = maypop.kv.subscribe("", (rows) => seen.push(rows));
  await maypop.ready();
  await new Promise((resolve) => setImmediate(resolve));
  assert.deepEqual(seen, [[]]);
  off();
});

test("a real init after the preview makes the app wait for its session again", async () => {
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: "http://api.test" },
      token: { token: "token", expiresIn: 3600, scopes: "identity:read" },
      me: { id: "member-1", username: "ada", isAnonymous: false },
    },
    source: window,
    ports: [{ postMessage() {}, start() {}, close() {} }],
  });
  await maypop.ready();
  assert.equal(maypop.preview, false);
  assert.equal(maypop.user.id, "member-1");
});
