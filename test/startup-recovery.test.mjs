import assert from "node:assert/strict";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

const sdkUrl = import.meta.resolve("@basilica-digital/maypop-sdk");
const rows = [{ key: "todo/one", value: "draft" }];
const viewer = { id: "member", username: "Ada" };
const apps = new Map();
globalThis.startupRecoveryFixtures = apps;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const shortTimer = ms === 5000 || (ms > 0 && ms <= 400);
  const timer = realSetTimeout(fn, shortTimer ? 5 : ms, ...args);
  return shortTimer ? timer : timer.unref();
};

async function setup(name, fetchMe = () => Response.json(viewer)) {
  const app = { importFailures: 0, rows };
  apps.set(name, app);
  const apiDir = await mkdtemp(join(tmpdir(), "maypop-startup-"));
  await mkdir(join(apiDir, "sdk"));
  await writeFile(
    join(apiDir, "sdk", "kv-v1.js"),
    `const app = globalThis.startupRecoveryFixtures.get(${JSON.stringify(name)});
     if (app.importFailures-- > 0) throw new TypeError("module unavailable");
     export function createKvEngine() {
       return {
         async start() {},
         async list() { return app.rows; },
         subscribe(prefix, cb) {
           cb(app.rows.filter(({ key }) => key.startsWith(prefix)));
           return () => {};
         },
       };
     }`,
  );
  const listeners = new Map();
  const window = { addEventListener: (type, fn) => listeners.set(type, fn) };
  window.parent = window;
  Object.assign(globalThis, {
    window,
    document: {
      addEventListener() {},
      documentElement: { dataset: {}, style: {} },
    },
    location: { hash: "" },
    fetch: async (url, options) => {
      assert.match(String(url), /\/app-api\/me$/);
      return fetchMe(options);
    },
  });
  const { maypop } = await import(`${sdkUrl}?${name}`);
  const init = () =>
    listeners.get("message")({
      source: window,
      ports: [{ close() {}, postMessage() {} }],
      data: {
        type: "maypop:init",
        context: {
          appId: name,
          apiBase: pathToFileURL(apiDir).href,
          kvPullIntervalMs: 1000,
        },
        token: {
          token: name,
          expiresIn: 3600,
          scopes: "identity:read kv:read",
        },
      },
    });
  const updates = [];
  app.unsubscribe = maypop.kv.subscribe("todo/", (value) =>
    updates.push(value),
  );
  return {
    app,
    init,
    maypop,
    updates,
    reconnect: () => listeners.get("online")?.(),
  };
}

async function expectInitialRows(updates) {
  const deadline = Date.now() + 1000;
  while (!updates.length && Date.now() < deadline) await delay(5);
  assert.deepEqual(updates, [rows]);
}

for (const failure of ["network", "503", "timeout"]) {
  test(`a transient ${failure} on /me still delivers initial KV rows`, async () => {
    let first = true;
    const { init, maypop, updates } = await setup(failure, ({ signal }) => {
      if (!first) return Response.json(viewer);
      first = false;
      if (failure === "network") throw new TypeError("network disconnected");
      if (failure === "timeout") {
        assert.ok(signal, "bootstrap fetch needs a deadline");
        return new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason));
        });
      }
      return Response.json({ error: "unavailable" }, { status: 503 });
    });
    const ready = maypop.ready();
    init();
    await ready;
    assert.equal(maypop.user.id, viewer.id);
    await expectInitialRows(updates);
  });
}

test("a failed KV module load retries with a fresh URL", async () => {
  const { app, init, updates } = await setup("kv-chunk");
  app.importFailures = 1;
  init();
  await expectInitialRows(updates);
});

test("a successful KV read revives subscriptions after module retries run out", async () => {
  const { app, init, maypop, updates } = await setup("kv-exhausted");
  app.importFailures = Infinity;
  init();
  await maypop.ready();
  await assert.rejects(maypop.kv.list(), TypeError);
  assert.deepEqual(updates, []);

  app.importFailures = 0;
  assert.deepEqual(await maypop.kv.list(), rows);
  await expectInitialRows(updates);
});

test("a pending KV subscriber survives a failed init", async () => {
  let available = false;
  const { app, init, maypop, updates } = await setup(
    "bootstrap-exhausted",
    () =>
      available ? Response.json(viewer) : Response.json({}, { status: 503 }),
  );
  const cancelledUpdates = [];
  const unsubscribe = maypop.kv.subscribe("", (value) =>
    cancelledUpdates.push(value),
  );
  init();
  await assert.rejects(maypop.ready());
  unsubscribe();
  assert.deepEqual(updates, []);

  available = true;
  init();
  await maypop.ready();
  await expectInitialRows(updates);
  assert.deepEqual(cancelledUpdates, []);
  app.unsubscribe();
});

test("reconnecting restores readiness and pending KV subscriptions after startup fails", async () => {
  let online = false;
  const { init, maypop, reconnect, updates } = await setup("reconnect", () => {
    if (!online) throw new TypeError("network disconnected");
    return Response.json(viewer);
  });
  init();
  await assert.rejects(maypop.ready(), TypeError);
  assert.deepEqual(updates, []);

  online = true;
  reconnect();
  await maypop.ready();
  assert.equal(maypop.user.id, viewer.id);
  await expectInitialRows(updates);
});

test("a forbidden session fails without retrying identity", async () => {
  let requests = 0;
  const { init, maypop, reconnect } = await setup("forbidden", () => {
    requests++;
    return Response.json({}, { status: 403 });
  });
  init();
  await assert.rejects(maypop.ready(), { code: "maypop/forbidden" });
  reconnect();
  await assert.rejects(maypop.ready(), { code: "maypop/forbidden" });
  assert.equal(requests, 1);
});
