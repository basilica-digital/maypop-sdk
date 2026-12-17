import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readSandboxConfigValue,
  startMiddlewareSandbox,
} from "./vite-helpers.mjs";

test("invalid persisted data fails clearly without leaving the directory locked", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-invalid-data-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(join(dataDirectory, "local", "kv.json"), "not json");

  try {
    await assert.rejects(
      startMiddlewareSandbox(root),
      /kv\.json is not valid JSON/,
    );
    await rm(join(dataDirectory, "local", "kv.json"));
    const sandbox = await startMiddlewareSandbox(root);
    await sandbox.close();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("development config rejects live notifications outside connected mode", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-invalid-dev-config-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({ mode: "hybrid", notifications: "live" }),
  );

  try {
    await assert.rejects(
      startMiddlewareSandbox(root),
      /notifications.*live.*requires.*connected/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("development config requires a JSON object", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-invalid-dev-shape-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(join(dataDirectory, "local", "dev.json"), "null");

  try {
    await assert.rejects(
      startMiddlewareSandbox(root),
      /top-level value must be an object/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("sandbox viewer fixtures exercise read-only, audience, and sign-in transitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-viewer-fixture-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({
      mode: "sandbox",
      viewer: {
        username: "Visitor",
        role: "reader",
        anonymous: true,
        signInGrantsWrite: true,
        signedInUsername: "Alice",
        signedInRole: "writer",
      },
      members: [{ username: "Bob", role: "editor", connected: false }],
      guestCount: 2,
    }),
  );

  let sandbox;
  try {
    sandbox = await startMiddlewareSandbox(root);
    const hostHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    const token = readSandboxConfigValue(hostHtml, "token");
    const authorization = { Authorization: `Bearer ${token}` };
    const visitor = await fetch(`${sandbox.url}/app-api/me`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(visitor.username, "Visitor");
    assert.equal(visitor.role, "reader");
    assert.equal(visitor.isAnonymous, true);
    assert.doesNotMatch(visitor.scopes, /kv:write/);

    const refusedWrite = await fetch(`${sandbox.url}/app-api/kv/push`, {
      method: "POST",
      headers: { ...authorization, "Content-Type": "application/json" },
      body: JSON.stringify({ mutations: [] }),
    });
    assert.equal(refusedWrite.status, 403);

    const audience = await fetch(`${sandbox.url}/app-api/members`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(audience.guestCount, 2);
    assert.deepEqual(
      audience.members.map((member) => member.username),
      ["Bob", "Visitor"],
    );

    const signedIn = await fetch(`${sandbox.url}/_maypop/sign-in`, {
      method: "POST",
    });
    assert.equal(signedIn.status, 200);
    const alice = await fetch(`${sandbox.url}/app-api/me`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(alice.username, "Alice");
    assert.equal(alice.role, "writer");
    assert.equal(alice.isAnonymous, false);
    assert.match(alice.scopes, /kv:write/);

    const signOutRefused = await fetch(`${sandbox.url}/_maypop/sign-out`, {
      method: "POST",
    });
    assert.equal(signOutRefused.status, 409);
  } finally {
    await sandbox?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

test("sandbox standalone mode exposes standalone flag and supports sign-in and sign-out transitions", async () => {
  const root = await mkdtemp(join(tmpdir(), "maypop-standalone-sandbox-test-"));
  const dataDirectory = join(root, ".maypop");
  await mkdir(join(dataDirectory, "local"), { recursive: true });
  await writeFile(
    join(dataDirectory, "local", "dev.json"),
    JSON.stringify({
      mode: "sandbox",
      standalone: true,
      viewer: {
        username: "Visitor",
        role: "reader",
        anonymous: true,
        signInGrantsWrite: false,
        signedInUsername: "Owner",
        signedInRole: "admin",
      },
    }),
  );

  let sandbox;
  try {
    sandbox = await startMiddlewareSandbox(root);
    const hostHtml = await fetch(sandbox.url, {
      headers: { Accept: "text/html" },
    }).then((response) => response.text());
    assert.match(hostHtml, /"standalone":true/);
    const token = readSandboxConfigValue(hostHtml, "token");
    const authorization = { Authorization: `Bearer ${token}` };

    const signedIn = await fetch(`${sandbox.url}/_maypop/sign-in`, {
      method: "POST",
    });
    assert.equal(signedIn.status, 200);
    const ownerBody = await signedIn.json();
    assert.equal(ownerBody.me.username, "Owner");
    assert.equal(ownerBody.me.role, "admin");
    assert.equal(ownerBody.me.isAnonymous, false);
    assert.match(ownerBody.scopes, /kv:write/);

    const signedOut = await fetch(`${sandbox.url}/_maypop/sign-out`, {
      method: "POST",
    });
    assert.equal(signedOut.status, 200);
    const guestBody = await signedOut.json();
    assert.notEqual(guestBody.me.id, ownerBody.me.id);
    assert.equal(guestBody.me.username, "Visitor");
    assert.equal(guestBody.me.role, "reader");
    assert.equal(guestBody.me.isAnonymous, true);
    assert.equal(guestBody.signInRequired, false);
    assert.doesNotMatch(guestBody.scopes, /kv:write/);

    const me = await fetch(`${sandbox.url}/app-api/me`, {
      headers: authorization,
    }).then((response) => response.json());
    assert.equal(me.username, "Visitor");
    assert.equal(me.isAnonymous, true);
    assert.equal(me.id, guestBody.me.id);
    const restored = await fetch(`${sandbox.url}/_maypop/sign-in`, {
      method: "POST",
    }).then((r) => r.json());
    assert.equal(restored.me.id, ownerBody.me.id);
  } finally {
    await sandbox?.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
});

// Fixture account labels and URL credentials must never reach app discovery.
