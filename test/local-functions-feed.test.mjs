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
        cards: { access: "any", feed: true, elevated: true },
        plain_cards: { access: "any", feed: true },
        silent: { access: "any" },
        vote: {
          access: "signed_in",
          input_schema: { type: "object", required: ["option"] },
        },
        members: { access: "member" },
        writers: { access: "signed_in", roles: ["writer"] },
      });
      for (const name of ["cards", "plain_cards"]) {
        await writeFunctionWorker(
          appRoot,
          name,
          `${ATTEMPT}
          return { decision: "accept", data: attempt(input.op, input.args) };`,
        );
      }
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

const button = (overrides = {}) => ({
  id: "tacos",
  label: "Tacos",
  run: "vote",
  input: { option: "tacos" },
  tally: "votes/lunch",
  ...overrides,
});

test("a card keeps its buttons until a post without them replaces it", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = (args) => invoke(sandbox, "cards", { op: "feed-post", args });
  const posted = await post({
    key: "poll/lunch",
    title: "Lunch?",
    buttons: [
      button({ label: "  Tacos  " }),
      button({
        id: "ramen",
        label: "Ramen",
        input: { option: "ramen" },
        undo: { option: "" },
      }),
      { id: "hello", label: "Say hello", run: "silent" },
    ],
  });
  assert.equal(posted.error, undefined);
  assert.deepEqual((await localFeed(sandbox)).cards[0].buttons, [
    button(),
    button({
      id: "ramen",
      label: "Ramen",
      input: { option: "ramen" },
      undo: { option: "" },
    }),
    { id: "hello", label: "Say hello", run: "silent" },
  ]);

  await post({ key: "poll/lunch", title: "Lunch is over" });
  assert.equal((await localFeed(sandbox)).cards[0].buttons, undefined);
});

test("a card is refused, with the rule it broke, when a button would be refused on the platform", async (t) => {
  const sandbox = await feedSandbox(t);
  const many = (count, overrides) =>
    Array.from({ length: count }, (_, n) =>
      button({ id: `b${n}`, ...overrides?.(n) }),
    );
  for (const [buttons, reason] of [
    [null, /`buttons` must be an array/],
    [many(7), /at most 6 buttons/],
    [[button(), button()], /needs its own id/],
    [[button({ id: "two words" })], /button id is 1-32/],
    [[button({ id: "x".repeat(33) })], /button id is 1-32/],
    [[button({ label: "  " })], /needs a label of 1-40/],
    [[button({ label: "x".repeat(41) })], /needs a label of 1-40/],
    [[button({ count: 3 })], /unknown field `count`/],
    [[button({ run: "missing" })], /`missing`, which is not a live function/],
    [
      [button({ run: "members" })],
      /`members`, which not every signed-in person can use/,
    ],
    [[button({ run: "writers" })], /`writers`, which .* no roles/],
    [[button({ input: {} })], /that `vote` does not accept: .*`option`/],
    [
      [button({ input: { option: "x".repeat(2048) } })],
      /input over 2048 bytes/,
    ],
    [[button({ undo: {} })], /an undo that `vote` does not accept: .*`option`/],
    [[button({ undo: { option: "x".repeat(2048) } })], /undo over 2048 bytes/],
    [
      [button({ undo: { option: "" }, tally: undefined })],
      /`undo` but no `tally`/,
    ],
    [[button({ tally: "votes/" })], /tally that is a KV key prefix/],
    [[button({ tally: "x".repeat(988) })], /tally that is a KV key prefix/],
    [many(3, (n) => ({ tally: `votes/${n}` })), /at most 2 different tallies/],
  ]) {
    const { error } = await invoke(sandbox, "cards", {
      op: "feed-post",
      args: { key: "poll/lunch", title: "Lunch?", buttons },
    });
    assert.match(error ?? "accepted", reason);
  }
  assert.deepEqual((await localFeed(sandbox)).cards, []);
});

const stats = (...items) => ({ type: "stats", items });

test("a card keeps its stats until a post without them replaces it", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = (args) => invoke(sandbox, "cards", { op: "feed-post", args });
  const posted = await post({
    key: "record",
    title: "New high score",
    blocks: [
      stats(
        { label: "\ufeff Points\u0085", value: 412 },
        { label: "Time", value: "3:42 " },
      ),
    ],
  });
  assert.equal(posted.error, undefined);
  assert.deepEqual((await localFeed(sandbox)).cards[0].blocks, [
    stats({ label: "Points", value: 412 }, { label: "Time", value: "3:42" }),
  ]);

  await post({ key: "record", title: "New high score" });
  assert.equal((await localFeed(sandbox)).cards[0].blocks, undefined);
});

test("a card is refused, with the rule it broke, when a block would be refused on the platform", async (t) => {
  const sandbox = await feedSandbox(t);
  const points = { label: "Points", value: 412 };
  for (const [blocks, reason] of [
    [null, /`blocks` must be an array/],
    [Array(7).fill(stats(points)), /at most 6 blocks/],
    [
      [stats(points), { type: "chart", items: [] }],
      /block 2: unknown variant `chart`, expected `stats`/,
    ],
    [[{ items: [points] }], /block 1: missing field `type`/],
    [[{ ...stats(points), columns: 2 }], /block 1: unknown field `columns`/],
    [[stats()], /`stats` has 1-4 items/],
    [[stats(...Array(5).fill(points))], /`stats` has 1-4 items/],
    [[stats({ ...points, tone: "good" })], /block 1: unknown field `tone`/],
    [[stats({ ...points, label: " " })], /`label` is 1-40 characters/],
    [[stats({ ...points, label: "x".repeat(41) })], /`label` is 1-40/],
    [[stats({ ...points, value: "x".repeat(17) })], /`value` is 1-16/],
    [[stats({ ...points, value: "3\n42" })], /on one line/],
    [[stats({ ...points, value: "3\u202842" })], /on one line/],
    [[stats({ ...points, label: "a\u2029b" })], /on one line/],
    [[stats({ ...points, label: "\ufeff" })], /`label` is 1-40/],
    [[stats({ ...points, label: "\ud800" })], /`label` is 1-40/],
    [[stats({ ...points, value: 1.1e15 })], /from -1e15 to 1e15/],
    [[stats({ ...points, value: true })], /a number or a short text/],
  ]) {
    const { error } = await invoke(sandbox, "cards", {
      op: "feed-post",
      args: { key: "record", title: "New high score", blocks },
    });
    assert.match(error ?? "accepted", reason);
    const shared = await fetch(`${sandbox.origin}/_maypop/feed/blocks`, {
      method: "POST",
      body: JSON.stringify(blocks),
    });
    assert.equal((await shared.json()).error, error);
  }
  assert.deepEqual((await localFeed(sandbox)).cards, []);
});

test("only an elevated function posts a card with a tally", async (t) => {
  const sandbox = await feedSandbox(t);
  const post = (tally) =>
    invoke(sandbox, "plain_cards", {
      op: "feed-post",
      args: {
        key: "poll/lunch",
        title: "Lunch?",
        buttons: [button({ tally })],
      },
    });
  assert.match(
    (await post("votes/lunch")).error ?? "accepted",
    /`tacos` has a `tally`.* needs elevated = true/,
  );
  assert.equal((await post(undefined)).error, undefined);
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
