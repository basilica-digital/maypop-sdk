import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createKvEngine } from "../dist/kv-v1.js";

function offlineApp(t, dbName) {
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const { cookie, mutations } = JSON.parse(options.body);
    requests.push({ url, authorization: options.headers.Authorization });
    if (url.endsWith("/push")) {
      await beforeAnswer;
      if (offline) return new Response(null, { status: 503 });
      for (const mutation of mutations) {
        const id = `${mutation.clientID}:${mutation.id}`;
        received.push(id);
        if (!delivered.has(id)) applied.push(id);
        delivered.set(id, mutation);
      }
      if (losesNextResponse) {
        losesNextResponse = false;
        throw new TypeError("connection lost");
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
  let losesNextResponse = false;
  let beforeAnswer;
  const delivered = new Map();
  const requests = [];
  const received = [];
  const applied = [];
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
    requests,
    received,
    applied,
    goOnline() {
      offline = false;
    },
    holdUploads() {
      const { promise, resolve } = Promise.withResolvers();
      beforeAnswer = promise;
      return resolve;
    },
    loseNextResponse() {
      losesNextResponse = true;
    },
  };
}

function openWithoutToken(app) {
  const statuses = [];
  let token = "";
  const engine = createKvEngine({
    ...app.host,
    getToken: () => token,
    onSyncStatus: (status) => statuses.push(status),
  });
  return {
    engine,
    statuses,
    connect() {
      token = "fresh";
      app.goOnline();
      engine.reconnect();
    },
    async reports(status) {
      for (let i = 0; statuses.at(-1) !== status && i < 400; i++)
        await delay(10);
      assert.equal(statuses.at(-1), status);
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

test("a first sync that finds nothing new still counts as synced", {
  timeout: 2_000,
}, async (t) => {
  const { host } = offlineApp(t, "kv-synced-unchanged");
  const page = createKvEngine(host);
  t.after(() => page.close());
  await page.start();
  await page.synced();
  assert.deepEqual(await page.list(""), []);
});

test("a write made offline survives a restart and uploads exactly once on reconnect", {
  timeout: 10_000,
}, async (t) => {
  const app = offlineApp(t, "kv-offline-launch");
  const first = openWithoutToken(app);
  await first.engine.start();
  await first.engine.set("draft", "written offline");
  assert.equal(await first.engine.get("draft"), "written offline");
  await first.engine.close();

  const second = openWithoutToken(app);
  t.after(() => second.engine.close());
  await second.engine.start();
  assert.equal(await second.engine.get("draft"), "written offline");
  await second.reports("pending");
  assert.deepEqual(app.requests, []);

  second.connect();
  await second.reports("synced");
  assert.equal(app.applied.length, 1);
  assert.equal(await second.engine.get("draft"), "written offline");
  assert.ok(
    app.requests.every(({ authorization }) => authorization === "Bearer fresh"),
  );
});

test("an upload whose response is lost is retried as the same mutation", {
  timeout: 10_000,
}, async (t) => {
  const app = offlineApp(t, "kv-lost-response");
  const page = openWithoutToken(app);
  t.after(() => page.engine.close());
  await page.engine.start();
  await page.engine.set("draft", "once");
  app.loseNextResponse();
  page.connect();
  await page.reports("synced");
  for (let i = 0; app.received.length < 2 && i < 400; i++) await delay(10);
  assert.equal(new Set(app.received).size, 1);
  assert.equal(app.applied.length, 1);
});

test("a write is reported as unsent until the server confirms it", async (t) => {
  const app = offlineApp(t, "kv-sync-status");
  const page = openWithoutToken(app);
  t.after(() => page.engine.close());
  await page.engine.start();
  await page.reports("synced");
  const save = page.engine.set("draft", 1);
  assert.equal(page.statuses.at(-1), "pending");
  await save;
  await delay(50);
  assert.deepEqual(page.statuses, ["synced", "pending"]);
  page.connect();
  await page.reports("synced");
});

test("an upload the server fails goes back to unsent, and only a confirmed one is synced", {
  timeout: 10_000,
}, async (t) => {
  const app = offlineApp(t, "kv-sync-status-retry");
  const statuses = [];
  const engine = createKvEngine({
    ...app.host,
    onSyncStatus: (status) => statuses.push(status),
  });
  t.after(() => engine.close());
  const reports = async (status) => {
    for (let i = 0; statuses.at(-1) !== status && i < 400; i++) await delay(10);
    assert.equal(statuses.at(-1), status);
  };
  const failUpload = app.holdUploads();
  await engine.set("draft", 1);
  await reports("syncing");
  failUpload();
  await reports("pending");
  assert.ok(!statuses.includes("synced"), statuses.join());

  const finishUpload = app.holdUploads();
  app.goOnline();
  engine.reconnect();
  await reports("syncing");
  finishUpload();
  await reports("synced");
  assert.equal(app.applied.length, 1);
});
