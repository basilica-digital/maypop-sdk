import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readSandboxConfigValue,
  startMiddlewareSandbox,
} from "./vite-helpers.mjs";

test("hybrid mode reads the selected profile and mints its own app session", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-hybrid-test-"));
  const dataDirectory = join(root, ".maypop");
  const profileDirectory = join(root, "profiles");
  const appId = "00000000-0000-4000-8000-000000000001";
  const viewerId = "00000000-0000-4000-8000-000000000002";
  const teammateId = "00000000-0000-4000-8000-000000000003";
  let mintRequests = 0;
  let remoteRequests = 0;
  let refreshRequests = 0;
  const api = createHttpServer(async (request, response) => {
    if (request.url === "/app-sessions") {
      mintRequests += 1;
      assert.equal(request.headers.authorization, "Bearer cli-profile-token");
      const chunks = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      assert.deepEqual(JSON.parse(Buffer.concat(chunks).toString("utf8")), {
        appId,
        deviceLabel: "Maypop SDK development",
      });
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          sessionId: "00000000-0000-4000-8000-000000000004",
          token: "remote-app-token",
          expiresIn: 1,
          refreshToken: "remote-refresh-token",
          scopes:
            "identity:read group:read ai:use mcp:use mp:list mp:create mp:join notify:send",
        }),
      );
      return;
    }
    if (request.url === "/app-sessions/refresh") {
      refreshRequests += 1;
      response.setHeader("Content-Type", "application/json");
      response.end(
        JSON.stringify({
          token: "remote-app-token-refreshed",
          expiresIn: 300,
          scopes:
            "identity:read group:read ai:use mcp:use mp:list mp:create mp:join notify:send",
        }),
      );
      return;
    }
    assert.equal(
      request.headers.authorization,
      "Bearer remote-app-token-refreshed",
    );
    remoteRequests += 1;
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/app-api/me") {
      response.end(
        JSON.stringify({
          id: viewerId,
          username: "Authenticated developer",
          role: "admin",
          avatarUrl: null,
          connected: true,
          isAnonymous: false,
          scopes:
            "identity:read group:read ai:use mcp:use mp:list mp:create mp:join notify:send",
        }),
      );
      return;
    }
    if (request.url === "/app-api/members") {
      response.end(
        JSON.stringify({
          members: [
            {
              id: viewerId,
              username: "Authenticated developer",
              role: "admin",
              avatarUrl: null,
              connected: true,
            },
            {
              id: teammateId,
              username: "Teammate",
              role: "writer",
              avatarUrl: null,
              connected: false,
            },
          ],
          guestCount: 0,
        }),
      );
      return;
    }
    if (request.url === "/app-api/ai/models") {
      assert.equal(
        request.headers.origin,
        undefined,
        "the API answers 403 to a localhost Origin",
      );
      response.end(
        JSON.stringify({ data: [{ id: "lite", description: "Lite" }] }),
      );
      return;
    }
    if (request.url === "/app-api/multiplayer/room-key?room=board") {
      response.end(JSON.stringify({ key: "fixture-room-key" }));
      return;
    }
    if (request.url === "/app-api/mcp/servers") {
      response.end(
        JSON.stringify({
          servers: [
            {
              id: "00000000-0000-4000-8000-000000000005",
              name: "Connected search",
              authKind: "headers",
              needsReauth: false,
              toolkitSlug: null,
              logoUrl: null,
              account: null,
            },
          ],
        }),
      );
      return;
    }
    if (request.url === "/app-api/kv/pull") {
      response.end(
        JSON.stringify({
          cookie: 17,
          lastMutationIDChanges: {},
          patch: [
            { op: "clear" },
            { op: "put", key: "remote", value: { value: true } },
          ],
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const apiAddress = api.address();
  assert.ok(apiAddress && typeof apiAddress !== "string");
  const apiUrl = `http://127.0.0.1:${apiAddress.port}`;

  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await mkdir(profileDirectory, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], {
    cwd: root,
    stdio: "ignore",
  });
  execFileSync("git", ["config", "--local", "maypop.app-id", appId], {
    cwd: root,
  });
  execFileSync("git", ["config", "--local", "maypop.api-url", apiUrl], {
    cwd: root,
  });
  const profile = (profileApiUrl, token, username) => ({
    apiUrl: profileApiUrl,
    token,
    expiresAt: "2027-01-01T00:00:00Z",
    user: {
      id: viewerId,
      username,
      name: null,
      email: `${username}@example.com`,
      gitUserId: `user_${username}`,
      gitServerUrl: `${profileApiUrl}/git`,
    },
  });
  await writeFile(
    join(profileDirectory, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "other",
      profiles: {
        dev: profile(apiUrl, "cli-profile-token", "developer"),
        other: profile("https://other.example", "other-token", "other"),
      },
    }),
  );
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({
      mode: "hybrid",
      profile: "dev",
      remoteCapabilities: ["ai", "members", "link", "mcp", "multiplayer"],
      notifications: "inspect",
    }),
  );

  const previousConfigDirectory = process.env.MAYPOP_CONFIG_DIR;
  const previousProfile = process.env.MAYPOP_PROFILE;
  process.env.MAYPOP_CONFIG_DIR = profileDirectory;
  delete process.env.MAYPOP_PROFILE;
  let sandbox;
  try {
    sandbox = await startMiddlewareSandbox(root);
    const hostHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    const token = readSandboxConfigValue(hostHtml, "token");
    const authorization = { Authorization: `Bearer ${token}` };
    assert.match(hostHtml, /"mode":"hybrid"/);
    assert.match(hostHtml, /ai:use/);

    const me = await fetch(`${sandbox.url}/app-api/me`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(me.username, "Authenticated developer");
    assert.match(me.scopes, /mp:join/);
    const models = await fetch(`${sandbox.url}/app-api/ai/models`, {
      headers: { ...authorization, Origin: sandbox.url },
    }).then((response) => response.json());
    assert.equal(models.data[0].id, "lite");
    const room = await fetch(
      `${sandbox.url}/app-api/multiplayer/room-key?room=board`,
      { headers: authorization },
    ).then((response) => response.json());
    assert.equal(room.key, "fixture-room-key");
    const mcp = await fetch(`${sandbox.url}/app-api/mcp/servers`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(mcp.servers[0].name, "Connected search");

    const localPull = await fetch(`${sandbox.url}/app-api/kv/pull`, {
      method: "POST",
      headers: { ...authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ cookie: null }),
    }).then((response) => response.json());
    assert.equal(localPull.patch[0].op, "clear");

    await fetch(`${sandbox.url}/app-api/notify`, {
      method: "POST",
      headers: { ...authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ to: "all", title: "Review requested" }),
    });
    const outbox = await fetch(
      `${sandbox.url}/_maypop/notifications.json`,
    ).then((response) => response.json());
    assert.deepEqual(outbox.notifications[0].recipients, [
      { id: teammateId, username: "Teammate" },
    ]);
    assert.equal(remoteRequests, 7);
    assert.equal(refreshRequests, 1);
    assert.equal(mintRequests, 1);

    await sandbox.close();
    sandbox = undefined;
    await writeFile(
      join(dataDirectory, "local", "dev.json"),
      JSON.stringify({ mode: "connected", notifications: "inspect" }),
    );
    await writeFile(join(dataDirectory, "local", "kv.json"), "not local data");
    remoteRequests = 0;
    sandbox = await startMiddlewareSandbox(root);
    const connectedHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    const connectedToken = readSandboxConfigValue(connectedHtml, "token");
    const connectedPull = await fetch(`${sandbox.url}/app-api/kv/pull`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${connectedToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ cookie: null }),
    }).then((response) => response.json());
    assert.equal(connectedPull.cookie, 17);
    assert.equal(connectedPull.patch[1].key, "remote");
    const connectedMcp = await fetch(`${sandbox.url}/app-api/mcp/servers`, {
      headers: { Authorization: `Bearer ${connectedToken}` },
    }).then((response) => response.json());
    assert.equal(connectedMcp.servers[0].name, "Connected search");
    assert.equal(remoteRequests, 3);
    assert.equal(refreshRequests, 2);
    assert.equal(mintRequests, 2);
  } finally {
    if (previousConfigDirectory === undefined)
      delete process.env.MAYPOP_CONFIG_DIR;
    else process.env.MAYPOP_CONFIG_DIR = previousConfigDirectory;
    if (previousProfile === undefined) delete process.env.MAYPOP_PROFILE;
    else process.env.MAYPOP_PROFILE = previousProfile;
    await sandbox?.close().catch(() => {});
    await new Promise((resolve, reject) =>
      api.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  }
});

test("hybrid mode remote multiplayer drops local mp:join when remote session only grants mp:list", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "maypop-mp-hybrid-scope-test-"));
  const dataDirectory = join(root, ".maypop");
  const profileDirectory = join(root, "profiles");
  const appId = "00000000-0000-4000-8000-000000000011";
  const viewerId = "00000000-0000-4000-8000-000000000012";
  const remoteScopes = "identity:read group:read mp:list";

  const api = createHttpServer((request, response) => {
    response.setHeader("Content-Type", "application/json");
    if (request.url === "/app-sessions") {
      response.end(
        JSON.stringify({
          sessionId: "00000000-0000-4000-8000-000000000013",
          token: "remote-token",
          expiresIn: 300,
          refreshToken: "remote-refresh",
          scopes: remoteScopes,
        }),
      );
      return;
    }
    if (request.url === "/app-api/me") {
      response.end(
        JSON.stringify({
          id: viewerId,
          username: "Reader",
          role: "reader",
          avatarUrl: null,
          connected: true,
          isAnonymous: false,
          scopes: remoteScopes,
        }),
      );
      return;
    }
    response.writeHead(404);
    response.end(JSON.stringify({ error: "not found" }));
  });
  api.listen(0, "127.0.0.1");
  await once(api, "listening");
  const address = api.address();
  assert.ok(address && typeof address !== "string");
  const apiUrl = `http://127.0.0.1:${address.port}`;

  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await mkdir(profileDirectory, { recursive: true });
  execFileSync("git", ["init", "-b", "main"], { cwd: root, stdio: "ignore" });
  execFileSync("git", ["config", "--local", "maypop.app-id", appId], {
    cwd: root,
  });
  execFileSync("git", ["config", "--local", "maypop.api-url", apiUrl], {
    cwd: root,
  });
  await writeFile(
    join(profileDirectory, "profiles.json"),
    JSON.stringify({
      version: 1,
      defaultProfile: "dev",
      profiles: {
        dev: {
          apiUrl,
          token: "cli-token",
          expiresAt: "2027-01-01T00:00:00Z",
          user: {
            id: viewerId,
            username: "reader",
            name: null,
            email: "reader@example.com",
            gitUserId: "user_reader",
            gitServerUrl: `${apiUrl}/git`,
          },
        },
      },
    }),
  );
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({
      mode: "hybrid",
      profile: "dev",
      remoteCapabilities: ["multiplayer"],
      notifications: "inspect",
    }),
  );

  const previousConfigDirectory = process.env.MAYPOP_CONFIG_DIR;
  const previousProfile = process.env.MAYPOP_PROFILE;
  process.env.MAYPOP_CONFIG_DIR = profileDirectory;
  delete process.env.MAYPOP_PROFILE;
  let sandbox;
  t.after(async () => {
    if (previousConfigDirectory === undefined)
      delete process.env.MAYPOP_CONFIG_DIR;
    else process.env.MAYPOP_CONFIG_DIR = previousConfigDirectory;
    if (previousProfile === undefined) delete process.env.MAYPOP_PROFILE;
    else process.env.MAYPOP_PROFILE = previousProfile;
    await sandbox?.close().catch(() => {});
    await new Promise((resolve, reject) =>
      api.close((error) => (error ? reject(error) : resolve())),
    );
    await rm(root, { recursive: true, force: true });
  });

  sandbox = await startMiddlewareSandbox(root);
  const hostHtml = await fetch(sandbox.url, {
    headers: { Accept: "text/html" },
  }).then((response) => response.text());
  const token = readSandboxConfigValue(hostHtml, "token");
  const me = await fetch(`${sandbox.url}/app-api/me`, {
    headers: { Authorization: `Bearer ${token}` },
  }).then((response) => response.json());
  const scopes = new Set(me.scopes.split(/\s+/));
  assert.equal(scopes.has("mp:list"), true);
  assert.equal(scopes.has("mp:create"), false);
  assert.equal(scopes.has("mp:join"), false);
});
