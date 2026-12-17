import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMaypopSandboxRuntime,
  sandboxMarkerCleanupScript,
  sendMaypopSandboxError,
} from "@basilica-digital/maypop-sdk/sandbox";

function readSandboxConfig(html) {
  const match = html.match(/const config = (\{[\s\S]*?\});/);
  assert.ok(match, "sandbox host HTML must embed its config JSON");
  return JSON.parse(match[1]);
}

test("createMaypopSandboxRuntime hosts static app HTML, KV, and Drive with an isolated data directory", async (t) => {
  const appRoot = await mkdtemp(join(tmpdir(), "maypop-sdk-app-"));
  const dataDir = await mkdtemp(join(tmpdir(), "maypop-sdk-data-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  const runtime = await createMaypopSandboxRuntime(appRoot, {
    dataDirectory: dataDir,
    username: "Checker",
  });
  const server = createServer((request, response) => {
    void runtime
      .handle(request, response, () => {
        response.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        response.end(
          `<!doctype html><head><script>${sandboxMarkerCleanupScript()}</script></head><body>App bundle</body>`,
        );
      })
      .catch((error) => sendMaypopSandboxError(response, error));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    runtime.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;

  assert.equal(runtime.dataDirectory, dataDir);
  assert.equal(existsSync(join(appRoot, ".maypop")), false);
  assert.equal(existsSync(join(dataDir, "local", ".lock")), true);

  const hostResponse = await fetch(`${origin}/`, {
    headers: { Accept: "text/html" },
  });
  assert.equal(hostResponse.status, 200);
  const hostHtml = await hostResponse.text();
  assert.match(hostHtml, /<iframe[\s\S]*id="app"/);
  const config = readSandboxConfig(hostHtml);

  const frameResponse = await fetch(
    `${origin}/?__maypop_app=${encodeURIComponent(config.appRequestToken)}`,
    { headers: { Accept: "text/html", "Sec-Fetch-Dest": "iframe" } },
  );
  assert.equal(frameResponse.status, 200);
  assert.match(await frameResponse.text(), /App bundle/);

  const authHeaders = { Authorization: `Bearer ${config.token}` };
  const meResponse = await fetch(`${origin}/app-api/me`, {
    headers: authHeaders,
  });
  assert.equal(meResponse.status, 200);
  const me = await meResponse.json();
  assert.equal(me.username, "Checker");
  assert.equal(me.role, "admin");

  const kvScript = await fetch(`${origin}/sdk/kv-v1.js`);
  assert.equal(kvScript.status, 200);
  assert.ok((await kvScript.text()).length > 100);

  const pushResponse = await fetch(`${origin}/app-api/kv/push`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({
      clientGroupID: "cg-1",
      mutations: [
        {
          clientID: "c-1",
          id: 1,
          name: "set",
          args: { key: "greeting", value: "hello" },
        },
      ],
    }),
  });
  assert.equal(pushResponse.status, 200);

  const pullResponse = await fetch(`${origin}/app-api/kv/pull`, {
    method: "POST",
    headers: { ...authHeaders, "Content-Type": "application/json" },
    body: JSON.stringify({ clientGroupID: "cg-1", cookie: null }),
  });
  assert.equal(pullResponse.status, 200);
  const pull = await pullResponse.json();
  assert.equal(
    pull.patch.some(
      (op) =>
        op.op === "put" && op.key === "greeting" && op.value?.value === "hello",
    ),
    true,
  );

  const driveList = await fetch(`${origin}/app-api/drive`, {
    headers: authHeaders,
  });
  assert.equal(driveList.status, 200);
  assert.equal(driveList.headers.get("x-maypop-has-more"), "false");
  assert.equal(driveList.headers.get("x-maypop-next-cursor"), null);
  assert.deepEqual(await driveList.json(), []);

  const drivePage = await fetch(`${origin}/app-api/drive?limit=10`, {
    headers: authHeaders,
  });
  assert.equal(drivePage.status, 200);
  assert.deepEqual(await drivePage.json(), {
    files: [],
    nextCursor: null,
    hasMore: false,
  });

  runtime.close();
  assert.equal(existsSync(join(dataDir, "local", ".lock")), false);
});
