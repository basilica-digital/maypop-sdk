import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";

const streams = [];
class FakeEventSource {
  constructor(url) {
    this.url = url;
    streams.push(this);
  }
  close() {}
}

const listeners = new Map();
const window = { addEventListener: (type, fn) => listeners.set(type, fn) };
window.parent = window;
Object.assign(globalThis, {
  window,
  EventSource: FakeEventSource,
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
  const timer = realSetTimeout(fn, ms === 2_000 ? 1 : ms, ...args);
  timer.unref?.();
  return timer;
};
globalThis.fetch = async (url) =>
  String(url).endsWith("/app-api/me")
    ? Response.json({ id: "member", name: "Member" })
    : Response.json({});

const sdkUrl = import.meta.resolve("@basilica-digital/maypop-sdk");
globalThis.__kvApps = {};

async function bootWithGatedEngine(name) {
  const app = { events: [] };
  app.loaded = new Promise((resolve) => {
    app.load = resolve;
  });
  globalThis.__kvApps[name] = app;
  const apiBase = await mkdtemp(join(tmpdir(), `maypop-kv-poke-${name}-`));
  await mkdir(join(apiBase, "sdk"));
  await writeFile(
    join(apiBase, "sdk", "kv-v1.js"),
    `const app = globalThis.__kvApps[${JSON.stringify(name)}];
     await app.loaded;
     export function createKvEngine(host) {
       app.host = host;
       return {
         async start() { app.events.push("pull"); },
         poke() { app.events.push("poke"); },
         subscribe() { return () => {}; },
       };
     }`,
  );
  delete window.maypop;
  const { maypop } = await import(`${sdkUrl}?${name}`);
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: name, apiBase: pathToFileURL(apiBase).href },
      token: { token: name, expiresIn: 3600, scopes: "identity:read kv:read" },
    },
    source: window,
    ports: [{ postMessage() {}, start() {}, close() {} }],
  });
  await maypop.ready();
  app.maypop = maypop;
  app.streams = () => streams.filter((s) => s.url.includes(`kv-poke-${name}-`));
  return app;
}

async function until(predicate, what) {
  const deadline = Date.now() + 2_000;
  while (!predicate()) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${what}`);
    await new Promise((resolve) => realSetTimeout(resolve, 1));
  }
}

test("a stream that opens before the first pull adds no second pull", async () => {
  const app = await bootWithGatedEngine("open-first");
  await until(() => app.streams().length === 1, "the stream");
  app.streams()[0].onopen();
  app.load();
  await until(() => app.events.length > 0, "the first pull");
  await new Promise((resolve) => realSetTimeout(resolve, 10));
  assert.deepEqual(app.events, ["pull"]);
});

test("a stream that opens after the first pull pulls again", async () => {
  const app = await bootWithGatedEngine("pull-first");
  await until(() => app.streams().length === 1, "the stream");
  app.load();
  await until(() => app.events.includes("pull"), "the first pull");
  app.streams()[0].onopen();
  assert.deepEqual(app.events, ["pull", "poke"]);
});

test("a reconnected stream pulls again", async () => {
  const app = await bootWithGatedEngine("reconnect");
  app.load();
  await until(() => app.events.includes("pull"), "the first pull");
  app.streams()[0].onerror();
  await until(() => app.streams().length === 2, "the reconnect");
  app.streams()[1].onopen();
  assert.deepEqual(app.events, ["pull", "poke", "poke"]);
});

test("every writerefused listener hears every refusal when one listener throws", async (t) => {
  t.mock.method(console, "error", () => {});
  const app = await bootWithGatedEngine("refusal-bridge");
  app.load();
  await until(() => app.events.includes("pull"), "the engine");
  const heard = [];
  app.maypop.on("writerefused", () => {
    throw new Error("app bug");
  });
  app.maypop.on("writerefused", ({ key }) => heard.push(key));
  for (const key of ["a", "b"]) app.host.onWriteRefused({ key });
  assert.deepEqual(heard, ["a", "b"]);
});
