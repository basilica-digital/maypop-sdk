import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startFunctionSandbox,
  writeFunctionWorker,
  writeManifest,
} from "./local-functions-helpers.mjs";

test("topic subscriptions, function notify targets, appTopic tagging, and client POST /app-api/notify 403 enforcement", async (t) => {
  const bobId = "22222222-2222-4222-8222-222222222222";
  const sandbox = await startFunctionSandbox(t, {
    devConfig: {
      mode: "sandbox",
      members: [
        { id: bobId, username: "Bob", role: "writer", connected: true },
      ],
    },
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        notifier: { access: "member", notify: true },
        silent: { access: "member", notify: false },
      });
      await writeFunctionWorker(
        appRoot,
        "notifier",
        `
        const subBob = call("notify-subscribe", { topic: "post:42", userId: input.bobId });
        const beforeUnsub = call("subscribers", { topic: "post:42" });
        const sentDirect = call("notify", {
          recipients: [input.bobId],
          title: "Direct ping",
          body: "Hello Bob",
          path: "/posts/42",
          data: { kind: "direct" },
        });
        const sentTopic = call("notify", {
          topic: "post:42",
          title: "Topic update",
          path: "/posts/42",
          data: { postId: 42, appTopic: "spoofed" },
        });
        const sentAll = call("notify", {
          all: true,
          title: "Announcement",
        });
        const unsubBob = call("notify-unsubscribe", { topic: "post:42", userId: input.bobId });
        const afterUnsub = call("subscribers", { topic: "post:42" });
        return {
          decision: "accept",
          data: { subBob, beforeUnsub, sentDirect, sentTopic, sentAll, unsubBob, afterUnsub },
        };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "silent",
        `
        call("notify", { all: true, title: "Should fail" });
        return { decision: "accept", data: {} };
        `,
      );
    },
  });

  const directClientNotify = await fetch(`${sandbox.origin}/app-api/notify`, {
    method: "POST",
    headers: sandbox.headers,
    body: JSON.stringify({ to: "all", title: "Blocked legacy send" }),
  });
  assert.equal(directClientNotify.status, 403);

  const initialSubs = await fetch(
    `${sandbox.origin}/app-api/notify/subscriptions`,
    { headers: sandbox.headers },
  ).then((r) => r.json());
  assert.deepEqual(initialSubs, { topics: [] });

  const subRes = await fetch(`${sandbox.origin}/app-api/notify/subscriptions`, {
    method: "POST",
    headers: sandbox.headers,
    body: JSON.stringify({ topic: "post:42" }),
  });
  assert.equal(subRes.status, 204);

  const invalidTopicRes = await fetch(
    `${sandbox.origin}/app-api/notify/subscriptions`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ topic: ":leading" }),
    },
  );
  assert.equal(invalidTopicRes.status, 400);

  const afterSub = await fetch(
    `${sandbox.origin}/app-api/notify/subscriptions`,
    { headers: sandbox.headers },
  ).then((r) => r.json());
  assert.deepEqual(afterSub, { topics: ["post:42"] });

  const fnRes = await fetch(
    `${sandbox.origin}/app-api/functions/notifier/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ bobId }),
    },
  ).then((r) => r.json());
  assert.equal(fnRes.status, "accepted");
  assert.deepEqual(fnRes.data.subBob, { subscribed: true, topic: "post:42" });
  assert.equal(fnRes.data.beforeUnsub.length, 2);
  assert.equal(fnRes.data.beforeUnsub.includes(bobId), true);
  assert.deepEqual(fnRes.data.sentDirect, { accepted: true });
  assert.deepEqual(fnRes.data.sentTopic, { accepted: true });
  assert.deepEqual(fnRes.data.sentAll, { accepted: true });
  assert.deepEqual(fnRes.data.unsubBob, {
    subscribed: false,
    topic: "post:42",
  });
  assert.equal(fnRes.data.afterUnsub.includes(bobId), false);

  const outbox = await fetch(
    `${sandbox.origin}/_maypop/notifications.json`,
  ).then((r) => r.json());
  assert.equal(outbox.notifications.length, 3);
  const [directRec, topicRec, allRec] = outbox.notifications;
  assert.equal(directRec.sourceFunction, "notifier");
  assert.deepEqual(directRec.recipients, [{ id: bobId, username: "Bob" }]);
  assert.equal(directRec.data.appTopic, undefined);

  assert.equal(topicRec.topic, "post:42");
  assert.equal(topicRec.data.appTopic, "post:42");
  assert.equal(topicRec.data.postId, 42);
  assert.equal(topicRec.recipients.length, 2);

  assert.equal(allRec.requestedTo, "all");
  assert.equal(allRec.recipients.length, 2);
  assert.equal(allRec.data, undefined);

  const unsubRes = await fetch(
    `${sandbox.origin}/app-api/notify/subscriptions/${encodeURIComponent("post:42")}`,
    { method: "DELETE", headers: sandbox.headers },
  );
  assert.equal(unsubRes.status, 204);
  const afterUnsub = await fetch(
    `${sandbox.origin}/app-api/notify/subscriptions`,
    { headers: sandbox.headers },
  ).then((r) => r.json());
  assert.deepEqual(afterUnsub, { topics: [] });

  const silentRes = await fetch(
    `${sandbox.origin}/app-api/functions/silent/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(silentRes.status, "error");
  assert.match(silentRes.error, /notify permission denied/);
});

test("HTTP 429 distinguishes concurrency throttle (ExecutionView) from quota limit (QuotaLimited without executionId) through the client SDK", async (t) => {
  const sandbox = await startFunctionSandbox(t, {
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        slow_fn: { access: "any", cost: 1, timeout_ms: 5000 },
        costly_fn: { access: "any", cost: 100 },
      });
      await writeFunctionWorker(
        appRoot,
        "slow_fn",
        `
        await new Promise((resolve) => setTimeout(resolve, 180));
        return { decision: "accept", data: { done: true } };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "costly_fn",
        `return { decision: "accept", data: { ok: true } };`,
      );
    },
  });

  const listeners = new Map();
  const fakeWindow = {
    addEventListener(type, fn) {
      listeners.set(type, fn);
    },
  };
  fakeWindow.parent = fakeWindow;

  const realSetTimeout = globalThis.setTimeout;
  const unrefSetTimeout = (fn, ms, ...args) => {
    const timer = realSetTimeout(fn, ms, ...args);
    timer.unref?.();
    return timer;
  };
  globalThis.setTimeout = unrefSetTimeout;
  t.after(() => {
    globalThis.setTimeout = realSetTimeout;
  });

  Object.defineProperties(globalThis, {
    document: {
      configurable: true,
      value: {
        addEventListener() {},
        documentElement: { dataset: {}, style: {} },
        visibilityState: "visible",
      },
    },
    location: { configurable: true, value: { hash: "" } },
    navigator: { configurable: true, value: {} },
    window: { configurable: true, value: fakeWindow },
  });

  const { maypop } = await import("@basilica-digital/maypop-sdk");
  const port = {
    postMessage() {},
    start() {},
    close() {},
    onmessage: null,
  };
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "local-app", apiBase: sandbox.origin },
      token: {
        token: sandbox.token,
        expiresIn: 3600,
        scopes:
          "identity:read group:read kv:read kv:write drive:read drive:write notify:send",
      },
      signInRequired: false,
    },
    source: fakeWindow,
    ports: [port],
  });
  await maypop.ready();

  const listed = await maypop.functions.list();
  assert.deepEqual(
    listed.map((fn) => fn.name),
    ["costly_fn", "slow_fn"],
  );

  await maypop.notify.subscribe("room:alpha:1");
  assert.deepEqual(await maypop.notify.list(), ["room:alpha:1"]);
  await maypop.notify.unsubscribe("room:alpha:1");
  assert.deepEqual(await maypop.notify.list(), []);

  const burst = await Promise.all(
    Array.from({ length: 6 }, () => maypop.functions.invoke("slow_fn", {})),
  );
  const throttled = burst.filter((item) => item.status === "rate_limited");
  assert.ok(
    throttled.length >= 1,
    "burst above per-app concurrency must throttle",
  );
  for (const item of throttled) {
    assert.equal(typeof item.executionId, "string");
    assert.equal(item.quota, undefined);
    assert.equal(item.error, "concurrency limit exceeded");
  }

  const firstCostly = await maypop.functions.invoke("costly_fn", {});
  assert.equal(firstCostly.status, "accepted");
  const quotaHit = await maypop.functions.invoke("costly_fn", {});
  assert.equal(quotaHit.status, "rate_limited");
  assert.equal(quotaHit.name, "costly_fn");
  assert.equal("executionId" in quotaHit, false);
  assert.equal(typeof quotaHit.retryAfterSeconds, "number");
  assert.ok(quotaHit.retryAfterSeconds >= 1);
  assert.equal(quotaHit.quota.scope, "user");
  assert.equal(quotaHit.quota.resource, "calls");
  assert.equal(quotaHit.quota.limit, 120);

  const rawQuotaResponse = await fetch(
    `${sandbox.origin}/app-api/functions/costly_fn/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  );
  assert.equal(rawQuotaResponse.status, 429);
  assert.ok(Number(rawQuotaResponse.headers.get("retry-after")) >= 1);
  const rawQuotaJson = await rawQuotaResponse.json();
  assert.equal("executionId" in rawQuotaJson, false);
  assert.equal(rawQuotaJson.status, "rate_limited");
});
