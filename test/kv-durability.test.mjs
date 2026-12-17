import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createKvEngine } from "../dist/kv-v1.js";

function offlineApp(t, dbName) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { cookie, mutations } = JSON.parse(options.body);
    if (url.endsWith("/push")) {
      if (offline) return new Response(null, { status: 503 });
      for (const mutation of mutations) {
        delivered.set(`${mutation.clientID}:${mutation.id}`, mutation);
      }
      return new Response(null, { status: 200 });
    }
    const changes = [...delivered.values()].slice(cookie ?? 0);
    return Response.json({
      cookie: delivered.size || null,
      lastMutationIDChanges: Object.fromEntries(
        changes.map(({ clientID, id }) => [clientID, id]),
      ),
      patch: changes.map(({ name, args: { key, value } }) =>
        name === "del"
          ? { op: "del", key }
          : {
              op: "put",
              key,
              value: { value, author: "member", updatedAt: "" },
            },
      ),
    });
  });
  const globals = {
    location: { origin: "https://app.example" },
    requestIdleCallback() {},
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }

  let offline = true;
  const delivered = new Map();
  const host = {
    dbName,
    apiBase: "https://api.example",
    getToken: () => "test",
    refreshToken: async () => {},
    getMemberId: () => "member",
  };
  return {
    host,
    delivered,
    goOnline() {
      offline = false;
    },
  };
}

// INTENT(KV writes survive closing before the deferred browser flush): Keep idle work pending until the first client closes.
test("KV writes survive closing before the deferred browser flush", async (t) => {
  const { host, delivered, goOnline } = offlineApp(t, "kv-close-before-idle");
  const page = createKvEngine(host);
  await Promise.all([
    page.set("draft", { title: "Keep me" }),
    page.delete("old-draft"),
  ]);
  await page.close();

  goOnline();
  const reopened = createKvEngine(host);
  t.after(() => reopened.close());
  await reopened.start();
  assert.deepEqual(await reopened.get("draft"), { title: "Keep me" });
  for (let attempt = 0; delivered.size < 2 && attempt < 100; attempt++) {
    await delay(10);
  }
  assert.deepEqual(
    [...delivered.values()].map(({ name, args }) => ({ name, args })),
    [
      { name: "set", args: { key: "draft", value: { title: "Keep me" } } },
      { name: "del", args: { key: "old-draft" } },
    ],
  );
});

// INTENT(KV writes survive closing from their subscription notification): Close from the notification while the app still has an outstanding save promise.
test("KV writes survive closing from their subscription notification", {
  timeout: 2_000,
}, async (t) => {
  const { host } = offlineApp(t, "kv-close-from-subscription");
  const page = createKvEngine(host);
  const closed = new Promise((resolve) => {
    page.subscribe("draft", (entries) => {
      if (
        entries.some(({ key, value }) => key === "draft" && value === "saved")
      ) {
        resolve(page.close());
      }
    });
  });
  const save = page.set("draft", "saved");
  await closed;
  await save;

  const reopened = createKvEngine(host);
  t.after(() => reopened.close());
  assert.equal(await reopened.get("draft"), "saved");
});

// INTENT(an unrelated failed KV write does not hide a subscriber's initial snapshot): A quota failure on another key cannot silence a subscriber to saved data.
test("an unrelated failed KV write does not hide a subscriber's initial snapshot", {
  timeout: 2_000,
}, async (t) => {
  const { host } = offlineApp(t, "kv-subscribe-during-quota-failure");
  const page = createKvEngine(host);
  t.after(() => page.close());
  await page.set("existing", "visible");

  const put = IDBObjectStore.prototype.put;
  let failNextPut = true;
  t.mock.method(IDBObjectStore.prototype, "put", function (...args) {
    if (failNextPut) {
      failNextPut = false;
      throw new DOMException("Test quota exceeded", "QuotaExceededError");
    }
    return put.apply(this, args);
  });

  const failure = assert.rejects(page.set("unrelated", "new"), {
    name: "QuotaExceededError",
  });
  const snapshot = new Promise((resolve) =>
    page.subscribe("existing", resolve),
  );
  await failure;
  assert.deepEqual(
    (await snapshot).map(({ key, value }) => ({ key, value })),
    [{ key: "existing", value: "visible" }],
  );
});

test("a new subscriber's first list holds an entry that is being saved", async (t) => {
  const { host } = offlineApp(t, "kv-subscribe-during-save");
  const page = createKvEngine(host);
  t.after(() => page.close());
  const firstList = () =>
    new Promise((resolve) =>
      page.subscribe("", (rows) => resolve(rows.map(({ value }) => value))),
    );

  const save = page.set("sample", "first");
  assert.deepEqual(await firstList(), ["first"]);
  await save;

  const overwrite = page.set("sample", "second");
  assert.deepEqual(await firstList(), ["second"]);
  await overwrite;
});

test("a save that fails on the device is not listed as saved", async (t) => {
  const { host } = offlineApp(t, "kv-subscribe-failed-save");
  const page = createKvEngine(host);
  t.after(() => page.close());
  const lists = [];
  page.subscribe("", (rows) => lists.push(rows.map(({ key }) => key)));
  await page.set("kept", 1);

  t.mock.method(IDBObjectStore.prototype, "put", () => {
    throw new DOMException("Test quota exceeded", "QuotaExceededError");
  });
  await assert.rejects(page.set("lost", 2), { name: "QuotaExceededError" });
  await delay(20);
  assert.deepEqual(lists.at(-1), ["kept"]);
});
