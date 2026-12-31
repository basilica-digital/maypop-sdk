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
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  timer.unref?.();
  return timer;
};
globalThis.fetch = async () =>
  new Response(JSON.stringify({ id: "viewer", username: "viewer" }));
const { maypop } = await import("@basilica-digital/maypop-sdk");
const shares = [];
const port = {
  postMessage(message) {
    if (message.type !== "maypop:share") return;
    shares.push(message);
    queueMicrotask(() =>
      port.onmessage({ data: { type: "maypop:share-done", id: message.id } }),
    );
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

test("a share carries its title and text to the host", async () => {
  await maypop.share({
    path: "/day/3",
    title: " Tides ",
    text: " High at noon ",
  });
  assert.equal(shares.length, 1);
  const { path, title, text } = shares[0];
  assert.deepEqual(
    { path, title, text },
    { path: "/day/3", title: "Tides", text: "High at noon" },
  );
});

test("a share carries its post, and a malformed post is refused before sharing", async () => {
  shares.length = 0;
  const blocks = [{ type: "stats", items: [{ label: "Points", value: 412 }] }];
  await maypop.share({
    post: { title: " 412 ", caption: " Beat that ", blocks },
  });
  for (const [post, message] of [
    [{ caption: "Beat that" }, /needs a title/],
    [{ title: "a".repeat(121) }, /post\.title is at most 120/],
    [{ title: "412", capton: "Beat that" }, /unknown field "capton"/],
  ]) {
    await assert.rejects(() => maypop.share({ post }), {
      code: "maypop/invalid-post",
      message,
    });
  }
  assert.deepEqual(
    shares.map(({ post }) => post),
    [{ title: "412", caption: "Beat that", blocks }],
  );
});

test("a share without a path, or with the root path, asks the host for the main screen", async () => {
  shares.length = 0;
  await maypop.share();
  await maypop.share({ title: "Play" });
  await maypop.share({ path: undefined });
  await maypop.share({ path: "/" });
  assert.deepEqual(
    shares.map(({ path }) => path),
    ["/", "/", "/", "/"],
  );
  assert.equal(shares[1].title, "Play");
});

test("a malformed share is refused instead of sharing the main screen", async () => {
  shares.length = 0;
  const paths = [
    "",
    null,
    7,
    "//evil",
    "/\\evil",
    "/a\nb",
    "https://evil.example/",
  ];
  for (const opts of [null, "/item/42", ...paths.map((path) => ({ path }))]) {
    await assert.rejects(
      () => maypop.share(opts),
      { code: "maypop/invalid-path" },
      JSON.stringify(opts),
    );
  }
  assert.deepEqual(shares, []);
});
