import assert from "node:assert/strict";
import { test } from "node:test";
import {
  startFunctionSandbox,
  writeFunctionWorker,
  writeManifest,
} from "./local-functions-helpers.mjs";

const ATTEMPT = `
  const attempt = (op, args) => {
    try { return { ok: call(op, args) }; } catch (error) { return { error: error.message }; }
  };
`;

async function invoke(sandbox, name, input = {}) {
  const response = await fetch(
    `${sandbox.origin}/app-api/functions/${name}/invoke`,
    { method: "POST", headers: sandbox.headers, body: JSON.stringify(input) },
  );
  assert.equal(response.status, 200);
  return (await response.json()).data;
}

async function localFeed(sandbox) {
  return fetch(`${sandbox.origin}/_maypop/feed.json`).then((r) => r.json());
}

async function feedSandbox(t) {
  return startFunctionSandbox(t, {
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        cards: { access: "any", feed: true },
        silent: { access: "any" },
      });
      await writeFunctionWorker(
        appRoot,
        "cards",
        `${ATTEMPT}
        return { decision: "accept", data: attempt(input.op, input.args) };`,
      );
      await writeFunctionWorker(
        appRoot,
        "silent",
        `${ATTEMPT}
        return { decision: "accept", data: attempt("feed-post", { key: "k", title: "Hi" }) };`,
      );
    },
  });
}

test("a feed function's post replaces the live card with the same key, and a removed key posts a new card", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = (args) => invoke(sandbox, "cards", { op: "feed-post", args });
  const remove = (key) =>
    invoke(sandbox, "cards", { op: "feed-remove", args: { key } });

  const first = await post({
    key: "poll/lunch",
    title: "  Lunch?  ",
    body: "Vote by noon",
    path: "/polls/lunch",
  });
  assert.equal(first.ok.replaced, false);
  const again = await post({ key: "poll/lunch", title: "Lunch at 1?" });
  assert.deepEqual(again.ok, { id: first.ok.id, replaced: true });

  const { cards } = await localFeed(sandbox);
  assert.equal(cards.length, 1);
  assert.equal(cards[0].title, "Lunch at 1?");
  assert.equal(cards[0].body, undefined);
  assert.equal(cards[0].path, undefined);

  assert.deepEqual((await remove("poll/lunch")).ok, { removed: true });
  assert.deepEqual((await remove("poll/lunch")).ok, { removed: false });
  assert.deepEqual((await localFeed(sandbox)).cards, []);

  const reposted = await post({ key: "poll/lunch", title: "Lunch?" });
  assert.equal(reposted.ok.replaced, false);
  assert.notEqual(reposted.ok.id, first.ok.id);
});

test("feed posts are refused without feed = true and for cards the platform would reject", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = async (args) =>
    (await invoke(sandbox, "cards", { op: "feed-post", args })).error;

  assert.match(
    (await invoke(sandbox, "silent")).error,
    /feed permission denied/,
  );
  for (const [args, reason] of [
    [{ key: "has space", title: "Hi" }, /card key/],
    [{ key: "k".repeat(129), title: "Hi" }, /card key/],
    [{ key: "k", title: "   " }, /needs a title/],
    [{ key: "k", title: "x".repeat(121) }, /title is at most 120/],
    [{ key: "k", title: "Hi", body: "x".repeat(1001) }, /body is at most 1000/],
    [{ key: "k", title: "Hi", path: "//evil.example" }, /card path/],
    [{ key: "k", title: "Hi", path: "polls/1" }, /card path/],
    [{ key: "k", title: "Hi", actions: [] }, /unknown field `actions`/],
  ]) {
    assert.match(await post(args), reason, JSON.stringify(args));
  }
  assert.deepEqual((await localFeed(sandbox)).cards, []);
});

test("the local feed preview lists cards newest first with the path each one opens", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = (args) => invoke(sandbox, "cards", { op: "feed-post", args });
  await post({ key: "older", title: "Older" });
  await post({ key: "newer", title: "Newer", path: "/polls/7" });

  const page = await fetch(`${sandbox.origin}/_maypop/feed`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /Feed preview/);
  const { cards } = await localFeed(sandbox);
  assert.deepEqual(
    cards.map(({ key, path }) => ({ key, path })),
    [
      { key: "newer", path: "/polls/7" },
      { key: "older", path: undefined },
    ],
  );

  await fetch(`${sandbox.origin}/_maypop/feed`, { method: "DELETE" });
  assert.deepEqual((await localFeed(sandbox)).cards, []);
});
