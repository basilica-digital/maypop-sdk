import assert from "node:assert/strict";
import { test } from "node:test";

import { fakePage } from "./fake-dom.mjs";
import { APP, json, settle, shellPage } from "./shell-page.mjs";

const SCOPES = "identity:read kv:read kv:write";
const me = { id: "member", username: "Ada", scopes: SCOPES };
const launch = {
  appId: APP,
  appName: "Tides",
  me,
  scopes: SCOPES,
  contentCid: "saved",
};
const access = {
  sessionId: "s",
  token: "fresh",
  expiresIn: 300,
  scopes: SCOPES,
  appId: APP,
  appName: "Tides",
  me,
};
const plain = (value) => JSON.parse(JSON.stringify(value));
const offline = () => Promise.reject(new TypeError("offline"));
const refused = (status) => async () => new Response(null, { status });

async function openNativeShell({ answer, revision = "saved", saved = launch }) {
  const live = { access: answer, revision };
  const requests = [];
  const told = [];
  const page = shellPage({
    nativeView: { postMessage: (message) => told.push(JSON.parse(message)) },
    launch: saved,
    fetch: (url) => {
      requests.push(String(url));
      if (String(url).includes("/_maypop/session/access")) return live.access();
      if (live.access === offline) return offline();
      return Promise.resolve(live.revision).then((contentCid) =>
        json({ contentCid }),
      );
    },
  });
  await settle();
  return {
    ...page,
    live,
    told,
    count: (path) => requests.filter((url) => url.includes(path)).length,
    inits: () => plain(page.messages.filter((m) => m.type === "maypop:init")),
    sent: () => plain(page.port.sent),
    async waited(ms) {
      for (const timer of page.timers.filter((each) => each.ms <= ms))
        timer.callback();
      await settle();
    },
    async reconnect(...triggers) {
      for (const trigger of triggers) page.emit(trigger);
      await settle();
    },
    app(...messages) {
      for (const data of messages) page.port.onmessage({ data });
    },
  };
}

for (const [reason, answer] of Object.entries({
  "a network failure": offline,
  "a 503": refused(503),
  "an unreadable reply": async () => new Response("<html>", { status: 200 }),
})) {
  test(`${reason} opens the saved launch at its saved version`, async () => {
    const page = await openNativeShell({ answer });
    assert.deepEqual(page.navigations, ["/?v=saved&shell=1"]);
    assert.equal(page.count("/_maypop/revision"), 0);
    const [init] = page.inits();
    assert.deepEqual(init.token, { token: "", expiresIn: 0, scopes: SCOPES });
    assert.deepEqual(init.me, me);
    assert.equal(init.offline, true);
    assert.equal(init.context.appId, APP);
  });
}

test("a server that never answers opens the saved launch after a quarter of a second", async () => {
  const page = await openNativeShell({ answer: () => new Promise(() => {}) });
  await page.waited(249);
  assert.deepEqual(page.navigations, []);
  await page.waited(250);
  assert.deepEqual(page.navigations, ["/?v=saved&shell=1"]);
});

test("a server that let the app in gets three seconds to name the live version", async () => {
  const answer = async () => json(access);
  let name;
  const slow = await openNativeShell({
    answer,
    revision: new Promise((resolve) => {
      name = resolve;
    }),
  });
  await slow.waited(2999);
  assert.deepEqual(slow.navigations, []);
  name("live");
  await settle();
  assert.deepEqual(slow.navigations, ["/?v=live&shell=1"]);

  const silent = await openNativeShell({
    answer,
    revision: new Promise(() => {}),
  });
  await silent.waited(3000);
  assert.deepEqual(silent.navigations, ["/?v=saved&shell=1"]);
});

test("a refusal never opens or keeps a saved launch", async () => {
  for (const status of [400, 401, 403, 404, 410, 429, 451]) {
    const cold = await openNativeShell({ answer: refused(status) });
    await cold.waited(250);
    assert.deepEqual(cold.navigations, [], `${status} at open`);
    assert.deepEqual(cold.inits(), [], `${status} at open`);

    const open = await openNativeShell({ answer: offline });
    open.app({ type: "maypop:ready" });
    open.live.access = refused(status);
    await open.reconnect("online");
    assert.deepEqual(open.sent(), [{ type: "maypop:revoked" }], `${status}`);

    const offered = open.inits().length;
    open.timers.find((timer) => timer.ms === 300).callback();
    open.live.access = async () => json(access);
    await open.reconnect("online", "visibilitychange");
    assert.equal(open.inits().length, offered, `${status} offers no new init`);
    assert.equal(open.sent().length, 1, `${status} is final`);
  }
});

test("a refusal that arrives after the saved launch opened ends it", async () => {
  let answer;
  const page = await openNativeShell({
    answer: () =>
      new Promise((resolve) => {
        answer = resolve;
      }),
  });
  await page.waited(250);
  page.app({ type: "maypop:ready" });
  answer(new Response(null, { status: 403 }));
  await settle();
  assert.deepEqual(page.sent(), [{ type: "maypop:revoked" }]);
});

test("a launch saved for another app, or without a viewer or version, opens nothing", async () => {
  for (const saved of [
    { ...launch, appId: "another-app" },
    { ...launch, me: { username: "Ada" } },
    { ...launch, contentCid: undefined },
  ]) {
    const page = await openNativeShell({ answer: offline, saved });
    assert.deepEqual(page.navigations, []);
    assert.match(page.status.textContent, /could not open/i);
    assert.equal(page.window.__maypopOfflineLaunch, undefined);
  }
});

test("simultaneous reconnect triggers send one access request", async () => {
  const page = await openNativeShell({ answer: offline });
  page.app({ type: "maypop:ready" });
  page.live.access = async () => json(access);
  page.app({ type: "maypop:refresh" });
  page.intervals.find(({ ms }) => ms === 15_000).callback();
  await page.reconnect("online", "visibilitychange");
  assert.equal(page.count("/_maypop/session/access"), 2);
  assert.deepEqual(page.sent(), [
    {
      type: "maypop:token",
      token: "fresh",
      expiresIn: 300,
      scopes: SCOPES,
      me,
    },
  ]);
  assert.ok(
    page.timers.some((timer) => timer.ms === 240_000),
    "the fresh token is renewed before it expires",
  );
});

test("a failed reconnect leaves the saved launch open and asks again", async () => {
  const page = await openNativeShell({ answer: offline });
  page.app({ type: "maypop:ready" });
  await page.reconnect("online");
  assert.deepEqual(page.sent(), []);
  page.live.access = async () => json(access);
  page.intervals.find(({ ms }) => ms === 15_000).callback();
  await settle();
  assert.equal(page.sent()[0].token, "fresh");
});

test("a new version waits until the app's writes are uploaded", async () => {
  const page = await openNativeShell({ answer: offline, revision: "next" });
  const swaps = [];
  const swap = () => swaps.push("swap");
  page.app(
    { type: "maypop:ready" },
    { type: "maypop:kv-status", status: "synced" },
    { type: "maypop:kv-status", status: "pending" },
  );
  page.window.__maypopWhenSaved(swap);
  page.live.access = async () => json(access);
  await page.reconnect("online");
  assert.equal(page.sent()[0].token, "fresh");
  page.app({ type: "maypop:kv-status", status: "syncing" });
  assert.equal(page.count("/_maypop/revision"), 0);
  assert.deepEqual(swaps, []);

  page.app({ type: "maypop:kv-status", status: "refused" });
  await settle();
  assert.deepEqual(swaps, ["swap"]);
  assert.equal(page.count("/_maypop/revision"), 1);
  assert.equal(page.update.hidden, false);
});

test("an upload the server turned away does not hold a new version back", async () => {
  const page = await openNativeShell({ answer: async () => json(access) });
  const swaps = [];
  page.app(
    { type: "maypop:ready" },
    { type: "maypop:kv-status", status: "pending" },
  );
  page.window.__maypopWhenSaved(() => swaps.push("swap"));
  assert.deepEqual(swaps, []);
  page.app({ type: "maypop:kv-status", status: "denied" });
  assert.deepEqual(swaps, ["swap"]);
});

test("the phone hears each status of the app's writes, but not a preview's", async () => {
  const statuses = ["pending", "syncing", "refused", "denied", "synced"];
  const messages = statuses.map((status) => ({
    type: "maypop:kv-status",
    status,
  }));
  const page = await openNativeShell({ answer: offline });
  page.app(messages[0], { type: "maypop:ready" }, ...messages.slice(1));
  assert.deepEqual(
    page.told,
    statuses.map((status) => ({ type: "kv-status", status })),
  );

  const preview = await openNativeShell({
    answer: async () => json({ ...access, previewMode: "template_sandbox" }),
  });
  preview.app({ type: "maypop:ready" }, ...messages);
  assert.deepEqual(preview.told, []);
});

test("an app opened offline that never reports its writes keeps its version", async () => {
  const page = await openNativeShell({ answer: offline });
  let swapped = false;
  page.app({ type: "maypop:ready" });
  page.live.access = async () => json(access);
  await page.reconnect("online");
  page.window.__maypopWhenSaved(() => {
    swapped = true;
  });
  assert.equal(swapped, false);
});

test("an app without the SDK moves to a new version as soon as it is online", async () => {
  const page = await openNativeShell({ answer: offline, revision: "next" });
  page.live.access = async () => json(access);
  await page.reconnect("online");
  assert.equal(page.update.hidden, false);
});

test("an update accepted while a write uploads loads once it is uploaded", async () => {
  let click;
  const dom = fakePage();
  dom.elements = {
    "update-btn": {
      addEventListener: (_type, listener) => {
        click = listener;
      },
    },
  };
  const page = shellPage({
    fetch: async (url) =>
      String(url).includes("/_maypop/session/access")
        ? json(access)
        : json({ contentCid: page?.navigations.length ? "next" : "live" }),
    dom,
  });
  await settle();
  page.timers.find((timer) => timer.ms === 5000).callback();
  await settle();
  page.port.onmessage({ data: { type: "maypop:ready" } });
  page.port.onmessage({
    data: { type: "maypop:kv-status", status: "pending" },
  });
  click();
  assert.deepEqual(page.navigations, ["/?v=live&shell=1"]);
  page.port.onmessage({ data: { type: "maypop:kv-status", status: "synced" } });
  assert.deepEqual(page.navigations, ["/?v=live&shell=1", "/?v=next&shell=1"]);
});

test("the viewer comes with the session only while its scopes are the token's", async () => {
  const matching = await openNativeShell({ answer: async () => json(access) });
  assert.deepEqual(matching.inits()[0].me, me);
  assert.equal("offline" in matching.inits()[0], false);
  const narrowed = await openNativeShell({
    answer: async () => json({ ...access, scopes: "identity:read kv:read" }),
  });
  assert.equal("me" in narrowed.inits()[0], false);
});

test("no access token is left where the app can read it on the shell", async () => {
  const page = await openNativeShell({ answer: offline });
  page.live.access = async () => json(access);
  await page.reconnect("online");
  const readable = Object.entries(page.window).filter(
    ([key]) => key.startsWith("__maypop") || key.startsWith("__MAYPOP"),
  );
  assert.ok(readable.length);
  assert.doesNotMatch(JSON.stringify(readable), /fresh|token/);
});
