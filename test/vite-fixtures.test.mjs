import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readSandboxConfigValue,
  startMiddlewareSandbox,
} from "./vite-helpers.mjs";

test("sandbox MCP fixtures support private discovery and deterministic tool calls", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-mcp-fixture-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(
    join(dataDirectory, "local", "mcp.json"),
    JSON.stringify({
      schemaVersion: 1,
      servers: [
        {
          id: "search",
          name: "owner@example.com",
          url: "mock://search/private?token=secret",
          account: "developer@example.com",
          secret: "hidden",
          tools: [
            {
              name: "lookup",
              description: "Return a fixed fixture result.",
              inputSchema: {
                type: "object",
                properties: { query: { type: "string" } },
              },
              result: {
                content: [{ type: "text", text: "Fixture result" }],
                structuredContent: { items: ["one"] },
              },
            },
          ],
        },
        {
          id: "catalog",
          name: "private",
          url: "mock://private",
          account: "private",
          toolkitSlug: "search",
          tools: [],
        },
        {
          id: "mine",
          name: "My mail",
          url: "mock://mail",
          account: null,
          toolkitSlug: "gmail",
          scope: "personal",
          tools: [],
        },
      ],
    }),
  );

  let sandbox;
  try {
    sandbox = await startMiddlewareSandbox(root);
    const hostHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    const token = readSandboxConfigValue(hostHtml, "token");
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const me = await fetch(`${sandbox.url}/app-api/me`, {
      headers,
    }).then((response) => response.json());
    assert.match(me.scopes, /mcp:use/);
    const servers = await fetch(`${sandbox.url}/app-api/mcp/servers`, {
      headers,
    }).then((response) => response.json());
    assert.deepEqual(servers, {
      servers: [
        {
          id: "search",
          name: "search",
          url: "",
          account: null,
          need: { host: "search" },
          scope: "shared",
        },
        {
          id: "catalog",
          name: "search",
          url: "",
          account: null,
          need: { toolkit: "search", name: "search", logoUrl: null },
          scope: "shared",
        },
      ],
      unavailable: [],
    });
    const connected = await fetch(`${sandbox.url}/_maypop/mcp/connect`, {
      method: "POST",
      headers,
      body: JSON.stringify({ toolkit: "gmail" }),
    }).then((response) => response.json());
    assert.equal(connected.serverId, "mine");
    const shared = await fetch(`${sandbox.url}/app-api/mcp/servers`, {
      headers,
    }).then((response) => response.json());
    assert.deepEqual(shared, servers);
    const after = await fetch(`${sandbox.url}/app-api/mcp/servers?scope=all`, {
      headers,
    }).then((response) => response.json());
    assert.deepEqual(
      after.servers.map((server) => [server.id, server.scope]),
      [
        ["search", "shared"],
        ["catalog", "shared"],
        ["mine", "personal"],
      ],
    );
    const tools = await fetch(`${sandbox.url}/app-api/mcp/tools/list`, {
      method: "POST",
      headers,
      body: JSON.stringify({ serverId: "search" }),
    }).then((response) => response.json());
    assert.equal(tools.tools[0].name, "lookup");
    const result = await fetch(`${sandbox.url}/app-api/mcp/tools/call`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        serverId: "search",
        name: "lookup",
        arguments: { query: "hello" },
      }),
    }).then((response) => response.json());
    assert.deepEqual(result.structuredContent, { items: ["one"] });
  } finally {
    await sandbox?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

const entitlementRule = {
  actions: ["create"],
  entitlement: "premium.v1_plus-2",
  key: "premium/**",
};

async function writeStrictKvPolicy(root, rules) {
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({
      mode: "sandbox",
      strictStorage: true,
      viewer: { username: "Writer", role: "writer" },
    }),
  );
  await writeFile(
    join(dataDirectory, "kv-policy.json"),
    JSON.stringify({ schemaVersion: 1, mode: "advanced", rules }),
  );
}

// INTENT(strict sandbox accepts entitlement rules and names writes it refuses without ownership): Local viewers hold no purchase entitlements.
test("strict sandbox accepts entitlement rules and names writes it refuses without ownership", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-kv-policy-test-"));
  await writeStrictKvPolicy(root, [
    entitlementRule,
    {
      actions: ["create", "sync"],
      roles: ["user"],
      key: "private/{memberId}/**",
    },
  ]);

  let sandbox;
  try {
    sandbox = await startMiddlewareSandbox(root);
    const hostHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    const token = readSandboxConfigValue(hostHtml, "token");
    const headers = {
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    };
    const me = await fetch(`${sandbox.url}/app-api/me`, { headers }).then(
      (response) => response.json(),
    );
    const ownWrite = await fetch(`${sandbox.url}/app-api/kv/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mutations: [
          {
            id: 1,
            clientID: "own-client",
            name: "set",
            args: { key: `private/${me.id}/note`, value: "mine" },
          },
        ],
      }),
    });
    assert.equal(ownWrite.status, 200);
    const otherWrite = await fetch(`${sandbox.url}/app-api/kv/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mutations: [
          {
            id: 1,
            clientID: "other-client",
            name: "set",
            args: { key: "private/someone-else/note", value: "not mine" },
          },
        ],
      }),
    });
    assert.deepEqual(await otherWrite.json(), {
      rejected: [{ clientID: "other-client", id: 1, reason: "not_allowed" }],
    });
    const paidWrite = await fetch(`${sandbox.url}/app-api/kv/push`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        mutations: [
          {
            id: 1,
            clientID: "paid-client",
            name: "set",
            args: { key: "premium/note", value: "paid" },
          },
        ],
      }),
    });
    assert.deepEqual(await paidWrite.json(), {
      rejected: [{ clientID: "paid-client", id: 1, reason: "not_allowed" }],
    });
    const pull = await fetch(`${sandbox.url}/app-api/kv/pull`, {
      method: "POST",
      headers,
      body: JSON.stringify({ cookie: null }),
    }).then((response) => response.json());
    assert.deepEqual(
      pull.patch
        .filter((operation) => operation.op === "put")
        .map((operation) => operation.key),
      [`private/${me.id}/note`],
    );
  } finally {
    await sandbox?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

for (const [label, audience] of Object.entries({
  "both roles and entitlement": { roles: ["user"], entitlement: "premium" },
  "neither roles nor entitlement": {},
  "a malformed entitlement SKU": { entitlement: "Premium/extra" },
})) {
  test(`strict sandbox rejects a KV rule with ${label}`, async (t) => {
    const root = await mkdtemp(join(tmpdir(), "maypop-kv-policy-test-"));
    t.after(() => rm(root, { recursive: true, force: true }));
    await writeStrictKvPolicy(root, [
      { actions: ["read"], key: "premium/**", ...audience },
    ]);

    await assert.rejects(async () => {
      const sandbox = await startMiddlewareSandbox(root);
      await sandbox.close();
    }, /Invalid Maypop KV policy/);
  });
}
