import assert from "node:assert/strict";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createKvEngine } from "../dist/kv-v1.js";
import { fakePage } from "./fake-dom.mjs";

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
  return { alerts: () => alerts(page.document.documentElement) };
}

function refusingQuota(t) {
  const acks = {};
  t.mock.method(globalThis, "fetch", async (url, options) => {
    const body = JSON.parse(options.body);
    if (url.endsWith("/pull")) {
      return Response.json({
        cookie: Object.values(acks).reduce((sum, id) => sum + id, 1),
        lastMutationIDChanges: { ...acks },
        patch: [],
      });
    }
    const rejected = body.mutations
      .filter(({ clientID, id }) => id > (acks[clientID] ?? 0))
      .map(({ clientID, id }) => ({
        clientID,
        id,
        reason: "storage_quota_exceeded",
      }));
    for (const { clientID, id } of body.mutations) acks[clientID] = id;
    return Response.json({ rejected });
  });
}

async function until(predicate, what) {
  for (let i = 0; i < 800; i++) {
    if (await predicate()) return;
    await delay(5);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test("a storage_quota_exceeded KV rejection reaches writerefused as storage-full with localized copy", async (t) => {
  refusingQuota(t);
  const { alerts } = appPage(t);
  const refusals = [];
  const engine = createKvEngine({
    dbName: t.name,
    apiBase: "https://api.example",
    getToken: () => "test",
    refreshToken: async () => {},
    getMemberId: () => "member",
    getLanguage: () => "es",
    onWriteRefused(refusal) {
      refusals.push(refusal);
    },
  });
  t.after(() => engine.close());

  await engine.set("household/1", { name: "Rivera" }, "person");
  await until(() => refusals.length, "the refusal");

  assert.deepEqual(refusals, [
    {
      key: "household/1",
      action: "set",
      value: { name: "Rivera" },
      reason: "storage-full",
    },
  ]);
  assert.equal(
    alerts()[0],
    "Tu cambio no se guardó. El almacenamiento de esta app está lleno. ×",
  );
});
