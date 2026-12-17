import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createKvEngine } from "../dist/kv-v1.js";
import { fakePage } from "./fake-dom.mjs";

function controlledDeadlines(t) {
  const { setTimeout, clearTimeout } = globalThis;
  const waiting = new Set();
  t.mock.method(globalThis, "setTimeout", (fn, ms, ...args) => {
    if (!(ms >= 3_000 && ms <= 8_000)) return setTimeout(fn, ms, ...args);
    const deadline = { fn };
    waiting.add(deadline);
    return deadline;
  });
  t.mock.method(globalThis, "clearTimeout", (timer) => {
    if (!waiting.delete(timer)) clearTimeout(timer);
  });
  return {
    expire() {
      for (const deadline of waiting) {
        waiting.delete(deadline);
        deadline.fn();
      }
    },
  };
}

function controlledStorage(t) {
  let mode = "working";
  const { transaction } = IDBDatabase.prototype;
  t.mock.method(IDBDatabase.prototype, "transaction", function (...args) {
    const tx = transaction.apply(this, args);
    if (args[1] !== "readwrite" || mode === "working") return tx;
    const store = tx.objectStore(args[0]);
    const keepOpen = () => {
      if (mode === "held") store.get("hold").onsuccess = keepOpen;
      else if (mode === "failing") {
        store.add(1, "taken");
        store.add(1, "taken");
      }
    };
    store.get("hold").onsuccess = keepOpen;
    return tx;
  });
  const storage = {
    hold() {
      mode = "held";
    },
    release() {
      mode = "working";
    },
    fail() {
      mode = "failing";
    },
  };
  t.after(storage.release);
  return storage;
}

const ANSWERS = {
  named: (rejected) => Response.json({ rejected: [...rejected, ...rejected] }),
  lost(_, attempt) {
    if (attempt === 1) throw new TypeError("connection lost");
    return Response.json({ rejected: [] });
  },
  "cut short": () => new Response('{"rejected":[{"clientID'),
  "answered as a duplicate": () => Response.json({ rejected: [] }),
};

function refusingServer(t, answer = "named") {
  const acks = {};
  const server = { junk: [], pulls: "working", pushes: 0 };
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/pull")) {
      server.onPull?.();
      if (server.pulls === "failing")
        return new Response("conflict", { status: 409 });
      return Response.json({
        cookie: Object.values(acks).reduce((sum, id) => sum + id, 1),
        lastMutationIDChanges: { ...acks },
        patch: [],
      });
    }
    const rejected = body.mutations
      .filter(({ clientID, id }) => id > (acks[clientID] ?? 0))
      .map(({ clientID, id }) => ({ clientID, id, reason: "not_allowed" }));
    for (const { clientID, id } of body.mutations) acks[clientID] = id;
    server.pushes++;
    await server.beforeAnswer;
    return ANSWERS[answer]([...server.junk, ...rejected], server.pushes);
  });
  return server;
}

function appPage(t) {
  const page = fakePage();
  page.document.visibilityState = "visible";
  const globals = {
    document: page.document,
    location: { origin: "https://app.example" },
    requestIdleCallback() {},
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }
  const alerts = (node) =>
    node.getAttribute("role") === "alert"
      ? [node.allText]
      : [...node.childNodes, ...(node.shadow ? [node.shadow] : [])].flatMap(
          alerts,
        );
  return { page, alerts: () => alerts(page.document.documentElement) };
}

function openApp(t, onWriteRefused = () => {}) {
  const refusals = [];
  const engine = createKvEngine({
    dbName: t.name,
    apiBase: "https://api.example",
    getToken: () => "test",
    refreshToken: async () => {},
    getMemberId: () => "member",
    getLanguage: () => "en",
    onWriteRefused(refusal) {
      refusals.push(refusal);
      onWriteRefused(refusal);
    },
  });
  t.after(() => engine.close());
  return { engine, refusals };
}

async function until(predicate, what) {
  for (let i = 0; i < 800; i++) {
    if (await predicate()) return;
    await delay(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a refused write stops looking saved and the person and app are told", async (t) => {
  const server = refusingServer(t);
  server.junk = [null, "junk"];
  const { alerts } = appPage(t);
  const { engine, refusals } = openApp(t);

  await engine.set("household/1", { name: "Rivera" }, "person");
  await until(() => refusals.length, "the refusal");

  assert.deepEqual(refusals, [
    {
      key: "household/1",
      action: "set",
      value: { name: "Rivera" },
      reason: "not-allowed",
    },
  ]);
  assert.equal(await engine.get("household/1"), null);
  assert.equal(alerts().length, 1);
});

test("a write the app makes by itself is refused without a notice", async (t) => {
  refusingServer(t);
  const { alerts } = appPage(t);
  const { engine, refusals } = openApp(t);
  await engine.set("presence/me", 1, "app");
  await until(() => refusals.length, "the refusal");
  assert.deepEqual(alerts(), []);
});

test("the app hears of a refusal only after its save resolved", async (t) => {
  const deadlines = controlledDeadlines(t);
  const storage = controlledStorage(t);
  refusingServer(t);
  appPage(t);
  const order = [];
  const { engine, refusals } = openApp(t, () => order.push("refused"));
  await engine.get("ready");

  storage.hold();
  const save = engine
    .set("household/1", 1, "person")
    .then(() => order.push("saved"));
  await until(
    async () => (await engine.get("household/1")) === null,
    "the rollback",
  );
  for (let i = 0; i < 10; i++) {
    deadlines.expire();
    await delay(5);
  }
  assert.deepEqual(order, []);

  storage.release();
  await save;
  await until(() => refusals.length, "the refusal");
  assert.deepEqual(order, ["saved", "refused"]);
});

test("a refused entry leaves every list before the event, whatever other saves and subscribers do", async (t) => {
  const storage = controlledStorage(t);
  const server = refusingServer(t);
  appPage(t);
  const consoleError = t.mock.method(console, "error", () => {});
  const lists = [];
  let listAtRefusal;
  const { engine, refusals } = openApp(t, () => {
    listAtRefusal ??= lists.at(-1);
  });
  engine.subscribe("", () => {
    throw new Error("app bug");
  });
  engine.subscribe("", (rows) => lists.push(rows.map(({ key }) => key)));

  let answer;
  server.beforeAnswer = new Promise((resolve) => {
    answer = resolve;
  });
  t.after(() => answer());
  await engine.set("a", 1, "person");
  await until(() => lists.at(-1)?.includes("a"), "the optimistic entry");
  storage.hold();
  const other = assert.rejects(engine.set("b", 2, "person"));
  answer();
  await until(() => refusals.length, "the refusal");
  assert.equal(refusals[0].key, "a");
  assert.deepEqual(listAtRefusal, []);

  storage.fail();
  await other;
  assert.deepEqual(lists.at(-1), []);
  assert.ok(consoleError.mock.callCount() > 0);
});

test("a refused value is gone from the list at the event, even while a newer save of its key is slow", async (t) => {
  const storage = controlledStorage(t);
  const server = refusingServer(t);
  appPage(t);
  const lists = [];
  let listAtRefusal;
  const { engine, refusals } = openApp(t, () => {
    listAtRefusal ??= lists.at(-1);
  });
  engine.subscribe("", (rows) => lists.push(rows.map(({ value }) => value)));

  let answer;
  server.beforeAnswer = new Promise((resolve) => {
    answer = resolve;
  });
  t.after(() => answer());
  await engine.set("a", "refused", "person");
  await until(() => lists.at(-1)?.includes("refused"), "the optimistic entry");
  let newer;
  server.onPull = () => {
    storage.hold();
    newer ??= engine.set("a", "newer", "person");
  };
  answer();
  await until(() => newer !== undefined, "the rollback to start");
  await delay(50);
  assert.notEqual(listAtRefusal?.includes("refused"), true);

  server.onPull = undefined;
  storage.release();
  await newer;
  await until(() => refusals.length, "the refusal");
  assert.equal(listAtRefusal.includes("refused"), false);
});

test("a notice that cannot be drawn does not stop the rollback or the event", async (t) => {
  refusingServer(t);
  const { page } = appPage(t);
  t.mock.method(console, "error", () => {});
  page.document.createElement = () => {
    throw new Error("blocked");
  };
  const { engine, refusals } = openApp(t);
  await engine.set("a", 1, "person");
  await until(() => refusals.length, "the refusal");
  assert.equal(await engine.get("a"), null);
});

for (const answer of ["lost", "cut short", "answered as a duplicate"])
  test(`a refused write whose answer was ${answer} still comes off the screen`, async (t) => {
    const deadlines = controlledDeadlines(t);
    const server = refusingServer(t, answer);
    appPage(t);
    const { engine, refusals } = openApp(t);
    await engine.set("a", 1, "person");
    await until(async () => {
      deadlines.expire();
      return server.pushes && (await engine.get("a")) === null;
    }, "the rollback");
    assert.deepEqual(refusals, []);
  });

test("a refusal whose rollback cannot land is still announced, and the notice stays until it does", async (t) => {
  const deadlines = controlledDeadlines(t);
  const server = refusingServer(t);
  const { alerts } = appPage(t);
  const { engine, refusals } = openApp(t);
  server.pulls = "failing";
  await engine.set("a", 1, "person");
  await until(() => {
    deadlines.expire();
    return refusals.length;
  }, "the refusal");
  deadlines.expire();
  assert.equal(alerts().length, 1);

  server.pulls = "working";
  await until(() => {
    deadlines.expire();
    return !alerts().length;
  }, "the notice to leave");
  assert.equal(await engine.get("a"), null);
  assert.equal(refusals.length, 1);
});
