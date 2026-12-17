import assert from "node:assert/strict";
import { test } from "node:test";

const listeners = new Map();
const window = { addEventListener: (type, fn) => listeners.set(type, fn) };
window.parent = window;
Object.assign(globalThis, {
  window,
  document: {
    addEventListener() {},
    documentElement: { dataset: {}, style: {} },
    visibilityState: "visible",
  },
  location: { hash: "" },
});
Object.defineProperty(globalThis, "navigator", {
  configurable: true,
  value: {},
});
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  timer.unref?.();
  return timer;
};
let response = {};
let status = 200;
globalThis.fetch = async (url) =>
  new Response(
    JSON.stringify(
      url.endsWith("/me")
        ? { id: "viewer", username: "viewer" }
        : typeof response === "function"
          ? response(url)
          : response,
    ),
    { status },
  );
const { maypop, isIntegrationUnavailableError } = await import(
  "@basilica-digital/maypop-sdk"
);
const sent = [];
const port = {
  postMessage: (message) => sent.push(message),
  start() {},
  close() {},
};
listeners.get("message")({
  data: {
    type: "maypop:init",
    context: { appId: "app", apiBase: "http://api.test" },
    token: { token: "token", expiresIn: 3600, scopes: "identity:read mcp:use" },
  },
  source: window,
  ports: [port],
});
await maypop.ready();

// Discovery must preserve outage reasons without exposing connection details.
test("discovers live and unavailable integrations without account data", async () => {
  response = {
    servers: [
      {
        id: "one",
        name: "owner@example.test",
        url: "https://example.test/?key=secret",
        account: "owner@example.test",
        need: { host: "example.test", account: "owner" },
      },
      {
        id: "two",
        need: {
          toolkit: "search",
          name: "search",
          logoUrl: null,
          token: "secret",
        },
      },
    ],
    unavailable: [
      {
        need: {
          toolkit: "search",
          name: "Search",
          logoUrl: null,
          account: "owner",
        },
        reason: "access_revoked",
        owner: "owner",
      },
      {
        need: { host: "example.test", url: "secret" },
        reason: "sign_in_expired",
      },
    ],
  };
  assert.deepEqual(await maypop.mcp.discover(), {
    available: [
      { id: "one", scope: "shared", need: { host: "example.test" } },
      {
        id: "two",
        scope: "shared",
        need: { toolkit: "search", name: "search", logoUrl: null },
      },
    ],
    unavailable: [
      {
        need: { toolkit: "search", name: "Search", logoUrl: null },
        reason: "access_revoked",
      },
      { need: { host: "example.test" }, reason: "sign_in_expired" },
    ],
  });
  assert.equal((await maypop.mcp.servers())[0].id, "one");
  response = { servers: [{ id: "legacy", name: "owner@example.test" }] };
  assert.deepEqual(await maypop.mcp.discover(), {
    available: [{ id: "legacy", scope: "shared" }],
    unavailable: [],
  });
  response = { servers: [] };
  assert.deepEqual(await maypop.mcp.discover(), {
    available: [],
    unavailable: [],
  });
});

// Aggregating tools must keep using callable IDs from safe discovery responses.
test("aggregates and executes tools from safe server entries", async () => {
  response = (url) =>
    url.endsWith("/servers")
      ? {
          servers: [
            {
              id: "one",
              name: "search",
              url: "",
              account: null,
              need: { host: "search" },
            },
          ],
        }
      : url.endsWith("/list")
        ? {
            tools: [
              {
                name: "lookup",
                description: "Search",
                inputSchema: { type: "object" },
              },
            ],
          }
        : { structuredContent: { found: true } };
  const [tool] = await maypop.mcp.tools();
  assert.equal(tool.name, "lookup");
  assert.deepEqual(await tool.execute({}), { found: true });
});

// A lost connection must be distinguishable from other service failures.
test("maps unavailable calls and tool listing to a typed error", async () => {
  status = 503;
  response = {
    error: "Reconnect the integration",
    code: "integration_unavailable",
  };
  for (const action of [
    () => maypop.mcp.call("one", "search"),
    () => maypop.mcp.tools("one"),
  ]) {
    await assert.rejects(action(), (error) =>
      isIntegrationUnavailableError(error),
    );
  }
  response = { error: "Service down", code: "unavailable" };
  await assert.rejects(
    maypop.mcp.call("one", "search"),
    (error) => !isIntegrationUnavailableError(error),
  );
  status = 200;
});

const gmail = { toolkit: "gmail", name: "gmail", logoUrl: null };

test("default discovery and tools retain shared accounts after a personal link", async () => {
  const shared = { id: "theirs", need: gmail, scope: "shared" };
  const dual = { ...shared, scope: "personal" };
  const mine = { id: "mine", need: gmail, scope: "personal" };
  let lists = 0;
  response = (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.endsWith("/tools/list")) {
      lists += 1;
      return { tools: [{ name: "search" }] };
    }
    const scope = searchParams.get("scope");
    return {
      servers:
        scope === "personal"
          ? [dual, mine]
          : scope === "all"
            ? [shared, dual, mine]
            : [shared],
    };
  };
  assert.deepEqual(await maypop.mcp.servers(), [shared]);
  assert.deepEqual(await maypop.mcp.servers({ scope: "shared" }), [shared]);
  assert.deepEqual(await maypop.mcp.servers({ scope: "personal" }), [
    dual,
    mine,
  ]);
  assert.deepEqual((await maypop.mcp.discover()).available, [shared]);
  assert.deepEqual((await maypop.mcp.discover({ scope: "all" })).available, [
    shared,
    dual,
    mine,
  ]);
  assert.equal((await maypop.mcp.tools()).length, 1);
  assert.equal((await maypop.mcp.tools({ scope: "all" })).length, 2);
  assert.equal(lists, 3);
});

test("request resolves with a personal connection the viewer already has", async () => {
  response = { servers: [{ id: "mine", need: gmail, scope: "personal" }] };
  const before = sent.length;
  const result = await maypop.mcp.request({ toolkit: "Gmail" });
  assert.equal(result.status, "connected");
  assert.equal(result.server.id, "mine");
  assert.equal(sent.length, before, "no sheet for a connection already made");
});

async function askedHost() {
  for (let i = 0; i < 50; i += 1) {
    const ask = sent.findLast((m) => m.type === "maypop:mcp-connect");
    if (ask && !ask.answered) {
      ask.answered = true;
      return ask;
    }
    await new Promise((resolve) => realSetTimeout(resolve, 5));
  }
  throw new Error("the SDK never asked the host");
}

test("request asks the host's sheet and resolves with the new personal server", async () => {
  response = { servers: [{ id: "theirs", need: gmail, scope: "shared" }] };
  const pending = maypop.mcp.request({
    toolkit: "gmail",
    reason: "Your inbox",
  });
  const ask = await askedHost();
  assert.deepEqual(ask.request, { toolkit: "gmail", reason: "Your inbox" });
  port.onmessage({ data: { type: "maypop:mcp-connect-open", id: ask.id } });
  response = {
    servers: [
      { id: "mine", need: gmail, scope: "personal" },
      { id: "theirs", need: gmail, scope: "shared" },
    ],
  };
  port.onmessage({
    data: {
      type: "maypop:mcp-connect-result",
      id: ask.id,
      result: { status: "connected", serverId: "mine" },
    },
  });
  const result = await pending;
  assert.equal(result.status, "connected");
  assert.equal(result.server.id, "mine");
  assert.equal(result.server.scope, "personal");
});

test("request settles cancelled when the viewer closes the sheet", async () => {
  response = { servers: [{ id: "theirs", need: gmail, scope: "shared" }] };
  const pending = maypop.mcp.request({ toolkit: "gmail" });
  const ask = await askedHost();
  port.onmessage({
    data: {
      type: "maypop:mcp-connect-result",
      id: ask.id,
      result: { status: "cancelled" },
    },
  });
  assert.deepEqual(await pending, { status: "cancelled" });
});

test("request takes the app's shared connection only when allowed", async () => {
  response = { servers: [{ id: "theirs", need: gmail, scope: "shared" }] };
  const result = await maypop.mcp.request({
    toolkit: "gmail",
    allowSharedFallback: true,
  });
  assert.equal(result.status, "connected");
  assert.equal(result.server.id, "theirs");
});
