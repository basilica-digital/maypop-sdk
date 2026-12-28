import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createKvEngine } from "../dist/kv-v1.js";
import { fakePage } from "./fake-dom.mjs";

const MIB = 1024 * 1024;
const CUT_EMOJI = "😀".slice(0, 1);

const refusal = (status, code) =>
  Response.json({ error: "refused", code }, { status });
const bare = (status) => new Response("<html>Blocked</html>", { status });

function kvServer(t) {
  const lastIds = {};
  const entries = {};
  const server = {
    entries,
    applied: [],
    pushes: [],
    answer: () => undefined,
    loses: () => false,
  };
  t.mock.method(globalThis, "fetch", async (url, { body }) => {
    const { cookie, mutations } = JSON.parse(body);
    if (url.endsWith("/pull")) {
      const version = Object.values(lastIds).reduce((sum, id) => sum + id, 1);
      if (cookie === version)
        return Response.json({ cookie, lastMutationIDChanges: {}, patch: [] });
      return Response.json({
        cookie: version,
        lastMutationIDChanges: { ...lastIds },
        patch: [
          { op: "clear" },
          ...Object.entries(entries).map(([key, value]) => ({
            op: "put",
            key,
            value: { value, author: "member", updatedAt: "" },
          })),
        ],
      });
    }
    const push = {
      body,
      bytes: Buffer.byteLength(body),
      names: mutations.map(({ name }) => name),
    };
    server.pushes.push(push);
    const answer = await server.answer(push);
    if (answer) return answer;
    if (push.bytes > 2 * MIB) return bare(413);
    if (body.includes("\\ud83d")) return bare(400);
    const rejected = [];
    for (const { clientID, id, name, args } of mutations) {
      const last = lastIds[clientID] ?? 0;
      if (id <= last) continue;
      assert.equal(id, last + 1, "the queue arrives in order");
      lastIds[clientID] = id;
      if (name === "set") {
        entries[args.key] = args.value;
        server.applied.push(args.key);
      } else rejected.push({ clientID, id, reason: "invalid" });
    }
    if (server.loses(push)) throw new TypeError("connection lost");
    return Response.json({ rejected });
  });
  return server;
}

function appPage(t) {
  const { document } = fakePage();
  document.visibilityState = "visible";
  document.removeEventListener = () => {};
  const globals = {
    document,
    location: { origin: "https://app.example" },
    requestIdleCallback() {},
  };
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, { configurable: true, value });
    t.after(() => Reflect.deleteProperty(globalThis, name));
  }
  const inNotice = (matches) =>
    document.documentElement.childNodes
      .map((node) => node.shadow?.find(matches))
      .find(Boolean);
  return {
    notice: () => inNotice((node) => node.getAttribute("role") === "alert"),
    dismissNotice: () => inNotice((node) => node.tagName === "button").click(),
  };
}

function openApp(t, { online = true } = {}) {
  const statuses = [];
  const refusals = [];
  let token = online ? "test" : "";
  const engine = createKvEngine({
    dbName: t.name,
    apiBase: "https://api.example",
    getToken: () => token,
    refreshToken: async () => {},
    getMemberId: () => "member",
    getLanguage: () => "en",
    onSyncStatus: (status) => statuses.push(status),
    onWriteRefused: (refused) => refusals.push(refused),
  });
  t.after(() => engine.close());
  return {
    engine,
    statuses,
    refusals,
    connect() {
      token = "test";
      engine.reconnect();
    },
    reports: (status) =>
      until(() => statuses.at(-1) === status, `the ${status} status`),
  };
}

async function until(predicate, what) {
  for (let i = 0; i < 800; i++) {
    if (await predicate()) return;
    await delay(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

const discards = ({ pushes }) =>
  pushes.filter(({ names }) => names.includes("discard"));

test("a denied queue reports denied, tells the person once, and uploads once access returns", async (t) => {
  const server = kvServer(t);
  const { notice, dismissNotice } = appPage(t);
  const app = openApp(t);
  server.answer = () => refusal(403, "forbidden");

  await app.engine.set("draft", "kept", "person");
  await app.reports("denied");
  assert.match(notice().allText, /don’t have permission/);
  dismissNotice();
  const denied = app.statuses.length;
  const tries = server.pushes.length;
  await until(() => server.pushes.length >= tries + 3, "more retries");
  assert.deepEqual(app.statuses.slice(denied), []);
  assert.equal(notice(), undefined);
  assert.equal(await app.engine.get("draft"), "kept");
  assert.deepEqual(app.refusals, []);

  server.answer = () => undefined;
  app.engine.reconnect();
  await app.reports("synced");
  assert.deepEqual(server.applied, ["draft"]);
  assert.equal(discards(server).length, 0);
});

for (const [name, answer] of [
  ["a proxy's 403 page", () => bare(403)],
  ["a rejected token", () => refusal(401, "unauthorized")],
  ["a timeout", () => refusal(408, "timeout")],
  ["a conflict", () => refusal(409, "conflict")],
  ["a rate limit", () => refusal(429, "rate_limited")],
  ["a server failure", () => refusal(503, "unavailable")],
])
  test(`a write that met ${name} stays unsent and is not given up`, async (t) => {
    const server = kvServer(t);
    const { notice } = appPage(t);
    const app = openApp(t);
    server.answer = answer;

    await app.engine.set("draft", "kept", "person");
    await until(() => server.pushes.length >= 3, "a few retries");
    await app.reports("pending");
    assert.doesNotMatch(app.statuses.join(), /refused|denied/);
    assert.equal(discards(server).length, 0);
    assert.equal(notice(), undefined);

    server.answer = () => undefined;
    app.engine.reconnect();
    await app.reports("synced");
    assert.deepEqual(server.applied, ["draft"]);
  });

test("a write the server cannot read is refused alone, and the writes around it upload once in order", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  const around = ["a", "b", "c", "e", "f", "g"];
  for (const key of ["a", "b", "c"]) await app.engine.set(key, key, "person");
  await app.engine.set("poison", CUT_EMOJI, "person");
  for (const key of ["e", "f", "g"]) await app.engine.set(key, key, "person");

  let duringIsolation;
  server.answer = ({ names }) => {
    if (names.length < 7)
      duringIsolation ??= app.engine.set("late", "late", "person");
  };
  app.connect();
  await until(() => app.refusals.length, "the refusal");
  await until(() => server.applied.includes("late"), "the later write");
  await duringIsolation;

  assert.deepEqual(app.refusals, [
    { key: "poison", action: "set", value: CUT_EMOJI, reason: "invalid" },
  ]);
  assert.deepEqual(server.applied, [...around, "late"]);
  assert.equal(await app.engine.get("poison"), null);
  assert.equal(discards(server).length, 1);
});

test("a page closed before a write is given up leaves the refusal for the next open", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const first = openApp(t, { online: false });
  await first.engine.set("poison", CUT_EMOJI, "person");
  let closing;
  server.answer = () => {
    closing ??= first.engine.close();
  };
  first.connect();
  await until(() => closing !== undefined, "the upload");
  await closing;
  await delay(50);
  assert.equal(discards(server).length, 0);

  const second = openApp(t);
  await second.engine.start();
  await until(() => second.refusals.length, "the refusal");
  assert.equal(second.refusals[0].value, CUT_EMOJI);
});

test("a queue larger than one request uploads in several, each write once", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  const keys = Array.from({ length: 13 }, (_, i) => `note/${i + 10}`);
  for (const key of keys)
    await app.engine.set(key, "é".repeat(120 * 1024), "person");

  app.connect();
  await app.reports("synced");
  assert.deepEqual(server.applied, keys);
  assert.ok(server.pushes.length > 1);
  assert.ok(server.pushes.every(({ bytes }) => bytes <= MIB));
  assert.deepEqual(app.refusals, []);
});

test("a write too large for any request is refused without being sent", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  await app.engine.set("huge", "x".repeat(MIB), "person");
  await app.engine.set("small", 1, "person");

  app.connect();
  await until(() => app.refusals.length, "the refusal");
  assert.equal(app.refusals[0].key, "huge");
  await until(() => server.applied.length, "the small write");
  assert.deepEqual(server.applied, ["small"]);
  assert.ok(server.pushes.every(({ bytes }) => bytes <= MIB));
});

test("a server that answers 400 to everything makes no write be given up", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  for (const key of ["a", "b", "c"]) await app.engine.set(key, key, "person");
  server.answer = () => bare(400);

  app.connect();
  await until(() => discards(server).length >= 2, "a retry");
  await app.reports("pending");
  assert.doesNotMatch(app.statuses.join(), /refused|denied/);
  assert.deepEqual(app.refusals, []);
  assert.equal(await app.engine.get("a"), "a");

  server.answer = () => undefined;
  app.engine.reconnect();
  await app.reports("synced");
  assert.deepEqual(server.applied, ["a", "b", "c"]);
});

test("an answer lost partway through a large queue applies no write twice", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  const keys = Array.from({ length: 9 }, (_, i) => `note/${i}`);
  for (const key of keys)
    await app.engine.set(key, "x".repeat(240 * 1024), "person");
  let lost = false;
  server.loses = () => {
    if (lost || server.applied.length < 5) return false;
    lost = true;
    return true;
  };

  app.connect();
  await app.reports("synced");
  assert.ok(lost);
  assert.deepEqual(server.applied, keys);
});

test("access lost between two requests keeps what was not sent and reports it denied", async (t) => {
  const server = kvServer(t);
  appPage(t);
  const app = openApp(t, { online: false });
  const keys = Array.from({ length: 6 }, (_, i) => `note/${i}`);
  for (const key of keys)
    await app.engine.set(key, "x".repeat(240 * 1024), "person");
  server.answer = () =>
    server.applied.length ? refusal(403, "forbidden") : undefined;

  app.connect();
  await app.reports("denied");
  assert.ok(server.applied.length < keys.length);
  assert.equal((await app.engine.list("note/")).length, keys.length);

  server.answer = () => undefined;
  app.engine.reconnect();
  await app.reports("synced");
  assert.deepEqual(server.applied, keys);
});
