import assert from "node:assert/strict";
import { createPrivateKey, createPublicKey, sign, verify } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  readSandboxConfigValue,
  startMiddlewareSandbox,
} from "./vite-helpers.mjs";

const ED25519_PKCS8_PREFIX = Buffer.from(
  "302e020100300506032b657004220420",
  "hex",
);
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

function assertEd25519Pair(namespaceId, namespaceSecret) {
  assert.match(namespaceId, /^[0-9a-f]{64}$/);
  assert.match(namespaceSecret, /^[0-9a-f]{64}$/);
  const privateKey = createPrivateKey({
    key: Buffer.concat([
      ED25519_PKCS8_PREFIX,
      Buffer.from(namespaceSecret, "hex"),
    ]),
    format: "der",
    type: "pkcs8",
  });
  const publicKey = createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(namespaceId, "hex")]),
    format: "der",
    type: "spki",
  });
  const payload = Buffer.from("maypop-multiplayer-room-check");
  const signature = sign(null, payload, privateKey);
  assert.equal(verify(null, payload, publicKey, signature), true);
}

async function openSandboxClient(t, devConfig) {
  const root = await mkdtemp(join(tmpdir(), "maypop-mp-sandbox-test-"));
  if (devConfig) {
    const localDir = join(root, ".maypop", "local");
    await mkdir(localDir, { recursive: true });
    await writeFile(join(localDir, "dev.json"), JSON.stringify(devConfig));
  }
  const sandbox = await startMiddlewareSandbox(root);
  t.after(async () => {
    await sandbox.close().catch(() => {});
    await rm(root, { recursive: true, force: true });
  });
  const hostHtml = await fetch(sandbox.url, {
    headers: { Accept: "text/html" },
  }).then((response) => response.text());
  const token = readSandboxConfigValue(hostHtml, "token");
  const auth = { Authorization: `Bearer ${token}` };
  const jsonHeaders = { ...auth, "Content-Type": "application/json" };
  return { url: sandbox.url, auth, jsonHeaders };
}

test("sandbox grants multiplayer scopes and serves room-key, announce, peers, and withdraw", async (t) => {
  const { url, auth, jsonHeaders } = await openSandboxClient(t);

  const session = await fetch(`${url}/_maypop/session`).then((r) => r.json());
  const scopes = new Set(session.scopes.split(/\s+/));
  assert.equal(scopes.has("mp:list"), true);
  assert.equal(scopes.has("mp:create"), true);
  assert.equal(scopes.has("mp:join"), true);
  assert.equal(scopes.has("ai:use"), false);

  const me = await fetch(`${url}/app-api/me`, { headers: auth }).then((r) =>
    r.json(),
  );
  assert.equal(me.scopes, session.scopes);

  const keyA1 = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-classroom`,
    { headers: auth },
  ).then((r) => r.json());
  assertEd25519Pair(keyA1.namespaceId, keyA1.namespaceSecret);

  const keyA2 = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-classroom`,
    { headers: auth },
  ).then((r) => r.json());
  assert.deepEqual(keyA2, keyA1);

  const keyB = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-other`,
    { headers: auth },
  ).then((r) => r.json());
  assertEd25519Pair(keyB.namespaceId, keyB.namespaceSecret);
  assert.notEqual(keyB.namespaceId, keyA1.namespaceId);

  const emptyPeers = await fetch(
    `${url}/app-api/multiplayer/peers?room=doc-classroom`,
    { headers: auth },
  ).then((r) => r.json());
  assert.deepEqual(emptyPeers, { peers: [], ttlSecs: 45 });

  const announce1 = await fetch(`${url}/app-api/multiplayer/announce`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      room: "doc-classroom",
      endpointId: "endpoint-tab-1",
      addr: JSON.stringify({ id: "endpoint-tab-1", relay: "https://relay" }),
    }),
  });
  assert.equal(announce1.status, 200);
  assert.deepEqual(await announce1.json(), { ttlSecs: 45 });

  const announce2 = await fetch(`${url}/app-api/multiplayer/announce`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      room: "doc-classroom",
      endpointId: "endpoint-tab-2",
      addr: JSON.stringify({ id: "endpoint-tab-2", relay: "https://relay" }),
    }),
  });
  assert.equal(announce2.status, 200);

  const updatedAddr = JSON.stringify({
    id: "endpoint-tab-1",
    relay: "https://relay-2",
  });
  const reannounce1 = await fetch(`${url}/app-api/multiplayer/announce`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      room: "doc-classroom",
      endpointId: "endpoint-tab-1",
      addr: updatedAddr,
    }),
  });
  assert.equal(reannounce1.status, 200);

  const peers = await fetch(
    `${url}/app-api/multiplayer/peers?room=doc-classroom`,
    { headers: auth },
  ).then((r) => r.json());
  assert.equal(peers.ttlSecs, 45);
  assert.equal(peers.peers.length, 2);
  const byEndpoint = new Map(
    peers.peers.map((peer) => [peer.endpointId, peer]),
  );
  assert.equal(byEndpoint.get("endpoint-tab-1")?.memberId, me.id);
  assert.equal(byEndpoint.get("endpoint-tab-1")?.addr, updatedAddr);
  assert.match(
    byEndpoint.get("endpoint-tab-1")?.updatedAt ?? "",
    /^\d{4}-\d{2}-\d{2}T/,
  );
  assert.equal(byEndpoint.get("endpoint-tab-2")?.memberId, me.id);

  const otherRoomPeers = await fetch(
    `${url}/app-api/multiplayer/peers?room=doc-other`,
    { headers: auth },
  ).then((r) => r.json());
  assert.deepEqual(otherRoomPeers, { peers: [], ttlSecs: 45 });

  const withdraw = await fetch(
    `${url}/app-api/multiplayer/announce?room=doc-classroom`,
    { method: "DELETE", headers: auth },
  );
  assert.equal(withdraw.status, 200);
  assert.equal(await withdraw.json(), null);

  const afterWithdraw = await fetch(
    `${url}/app-api/multiplayer/peers?room=doc-classroom`,
    { headers: auth },
  ).then((r) => r.json());
  assert.deepEqual(afterWithdraw, { peers: [], ttlSecs: 45 });
});

test("read-only sandbox viewers get mp:list without write capability and unlock mp:join on sign-in", async (t) => {
  const { url, auth, jsonHeaders } = await openSandboxClient(t, {
    mode: "sandbox",
    standalone: true,
    viewer: {
      username: "Visitor",
      role: "reader",
      anonymous: true,
      signInGrantsWrite: false,
      signedInUsername: "Teacher",
      signedInRole: "admin",
    },
  });

  const visitor = await fetch(`${url}/app-api/me`, { headers: auth }).then(
    (r) => r.json(),
  );
  const visitorScopes = new Set(visitor.scopes.split(/\s+/));
  assert.equal(visitorScopes.has("mp:list"), true);
  assert.equal(visitorScopes.has("mp:create"), false);
  assert.equal(visitorScopes.has("mp:join"), false);

  const readOnlyKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-live`,
    { headers: auth },
  ).then((r) => r.json());
  assert.match(readOnlyKey.namespaceId, /^[0-9a-f]{64}$/);
  assert.equal("namespaceSecret" in readOnlyKey, false);

  assert.equal(
    (
      await fetch(`${url}/app-api/multiplayer/peers?room=doc-live`, {
        headers: auth,
      })
    ).status,
    200,
  );
  assert.equal(
    (
      await fetch(`${url}/app-api/multiplayer/announce`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          room: "doc-live",
          endpointId: "guest-ep",
          addr: "{}",
        }),
      })
    ).status,
    403,
  );
  assert.equal(
    (
      await fetch(`${url}/app-api/multiplayer/announce?room=doc-live`, {
        method: "DELETE",
        headers: auth,
      })
    ).status,
    403,
  );

  const signedIn = await fetch(`${url}/_maypop/sign-in`, { method: "POST" });
  assert.equal(signedIn.status, 200);
  const signedInScopes = new Set((await signedIn.json()).scopes.split(/\s+/));
  assert.equal(signedInScopes.has("mp:list"), true);
  assert.equal(signedInScopes.has("mp:create"), true);
  assert.equal(signedInScopes.has("mp:join"), true);

  const writableKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-live`,
    { headers: auth },
  ).then((r) => r.json());
  assert.equal(writableKey.namespaceId, readOnlyKey.namespaceId);
  assertEd25519Pair(writableKey.namespaceId, writableKey.namespaceSecret);

  assert.equal(
    (
      await fetch(`${url}/app-api/multiplayer/announce`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          room: "doc-live",
          endpointId: "teacher-ep",
          addr: JSON.stringify({ id: "teacher-ep" }),
        }),
      })
    ).status,
    200,
  );

  assert.equal(
    (await fetch(`${url}/_maypop/sign-out`, { method: "POST" })).status,
    200,
  );
  const revokedKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-live`,
    { headers: auth },
  ).then((r) => r.json());
  assert.equal(revokedKey.namespaceId, readOnlyKey.namespaceId);
  assert.equal("namespaceSecret" in revokedKey, false);
  assert.equal(
    (
      await fetch(`${url}/app-api/multiplayer/announce`, {
        method: "POST",
        headers: jsonHeaders,
        body: JSON.stringify({
          room: "doc-live",
          endpointId: "guest-ep-2",
          addr: "{}",
        }),
      })
    ).status,
    403,
  );
});

test("sandbox multiplayer routes reject unauthenticated, malformed, and unknown requests", async (t) => {
  const { url, auth, jsonHeaders } = await openSandboxClient(t);

  assert.equal(
    (await fetch(`${url}/app-api/multiplayer/room-key?room=main`)).status,
    401,
  );

  for (const badRoom of ["", "bad room", "../escape", "a".repeat(65)]) {
    const query = encodeURIComponent(badRoom);
    assert.equal(
      (
        await fetch(`${url}/app-api/multiplayer/room-key?room=${query}`, {
          headers: auth,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${url}/app-api/multiplayer/peers?room=${query}`, {
          headers: auth,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${url}/app-api/multiplayer/announce?room=${query}`, {
          method: "DELETE",
          headers: auth,
        })
      ).status,
      400,
    );
    assert.equal(
      (
        await fetch(`${url}/app-api/multiplayer/announce`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify({ room: badRoom, endpointId: "ep", addr: "{}" }),
        })
      ).status,
      400,
    );
  }

  for (const payload of [
    { room: "main", endpointId: "", addr: "{}" },
    { room: "main", endpointId: "x".repeat(129), addr: "{}" },
    { room: "main", endpointId: "ep", addr: "" },
    { room: "main", endpointId: "ep", addr: "x".repeat(4_097) },
  ]) {
    assert.equal(
      (
        await fetch(`${url}/app-api/multiplayer/announce`, {
          method: "POST",
          headers: jsonHeaders,
          body: JSON.stringify(payload),
        })
      ).status,
      400,
    );
  }

  assert.equal(
    (await fetch(`${url}/app-api/multiplayer/unknown`, { headers: auth }))
      .status,
    404,
  );
});

test("sandbox multiplayer expires stale peers after 45s and rotates idle room keys after 10 minutes", async (t) => {
  let now = 1_700_000_000_000;
  t.mock.method(Date, "now", () => now);
  const { url, auth, jsonHeaders } = await openSandboxClient(t);

  const initialKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-ttl`,
    { headers: auth },
  ).then((r) => r.json());

  await fetch(`${url}/app-api/multiplayer/announce`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      room: "doc-ttl",
      endpointId: "ep-1",
      addr: JSON.stringify({ id: "ep-1" }),
    }),
  });

  now += 44_000;
  const stillAlive = await fetch(
    `${url}/app-api/multiplayer/peers?room=doc-ttl`,
    { headers: auth },
  ).then((r) => r.json());
  assert.equal(stillAlive.peers.length, 1);

  now += 2_000;
  const expired = await fetch(`${url}/app-api/multiplayer/peers?room=doc-ttl`, {
    headers: auth,
  }).then((r) => r.json());
  assert.deepEqual(expired.peers, []);

  now += 9 * 60 * 1_000;
  await fetch(`${url}/app-api/multiplayer/announce`, {
    method: "POST",
    headers: jsonHeaders,
    body: JSON.stringify({
      room: "doc-ttl",
      endpointId: "ep-2",
      addr: JSON.stringify({ id: "ep-2" }),
    }),
  });
  now += 2 * 60 * 1_000;
  const activeKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-ttl`,
    { headers: auth },
  ).then((r) => r.json());
  assert.deepEqual(activeKey, initialKey);

  now += 10 * 60 * 1_000 + 1;
  const rotatedKey = await fetch(
    `${url}/app-api/multiplayer/room-key?room=doc-ttl`,
    { headers: auth },
  ).then((r) => r.json());
  assertEd25519Pair(rotatedKey.namespaceId, rotatedKey.namespaceSecret);
  assert.notEqual(rotatedKey.namespaceId, initialKey.namespaceId);
});
