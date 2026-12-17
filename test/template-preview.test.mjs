import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import "fake-indexeddb/auto";
import { createAuthEnv, GUEST, initEvent } from "./standalone-auth-env.mjs";

const fetchBlob = globalThis.fetch;

test("template edits notify locally, never push or upload, and disappear on reload", {
  timeout: 5000,
}, async () => {
  const writes = [];
  for (const visit of ["open", "reload"]) {
    const env = await createAuthEnv(visit, {
      topLevel: false,
      href: "https://notes.example/",
      fetchImpl: async (url) => {
        if (url.endsWith("/kv/pull")) {
          return Response.json({
            cookie: 1,
            lastMutationIDChanges: {},
            patch: [
              {
                op: "put",
                key: "cost/1",
                value: { value: 20, author: "author", updatedAt: "" },
              },
            ],
          });
        }
        if (url.includes("/drive?"))
          return Response.json({ files: [], nextCursor: null, hasMore: false });
        writes.push(url);
        return Response.json({});
      },
    });
    navigator.userAgent = "test";
    const port = { postMessage() {}, start() {}, close() {} };
    try {
      const moduleUrl = new URL("../dist/kv-v1.js", import.meta.url);
      await writeFile(
        new URL(`${env.apiBase}/sdk/kv-v1.js`),
        `export {createKvEngine} from "${moduleUrl}";`,
      );
      const event = initEvent(env, port, {
        appId: "trip",
        token: visit,
        scopes: `${GUEST.scopes} drive:read`,
        me: GUEST,
      });
      event.data.previewMode = "template_sandbox";
      env.dispatch("message", event);
      const { kv, drive, session } = env.maypop;
      await env.maypop.ready();
      assert.equal(session.isPreview, true);
      let costs = [];
      const off = kv.subscribe("cost/", (rows) => {
        costs = rows.map((row) => row.value);
      });
      for (let i = 0; i < 100 && !costs.length; i++) await delay(10);
      assert.deepEqual(costs, [20]);
      assert.equal(await kv.get("cost/2"), null);
      if (visit === "open") {
        await kv.set("cost/2", 7);
        await kv.set("cost/1", 10);
        assert.deepEqual(costs, [10, 7]);
        assert.equal(await kv.get("cost/1"), 10);
        await kv.delete("cost/1");
        assert.deepEqual(costs, [7]);
        assert.equal(await kv.get("cost/1"), null);
        assert.deepEqual(
          (await kv.list()).map((row) => row.value),
          [7],
        );
        const file = await drive.upload(new Blob(["receipt"]));
        assert.match(await drive.imageUrl(file.cid), /^blob:/);
        assert.deepEqual(await drive.list(), [file]);
        await drive.delete(file.cid);
        assert.deepEqual(await drive.list(), []);
        await assert.rejects(drive.url(file.cid), { code: "maypop/not-found" });
      }
      off();
      assert.deepEqual(writes, []);
    } finally {
      port.onmessage?.({ data: { type: "maypop:revoked" } });
      env.restore();
    }
  }
});

test("named preview files respect existing names and remove only exact matches until reload", async () => {
  const name = "photos/cover.txt";
  const original = { name, cid: "live" };
  const sibling = { name: name + ".bak", cid: "backup" };
  const mutations = [];
  for (const visit of ["first", "again"]) {
    const env = await createAuthEnv(visit, {
      topLevel: false,
      href: "https://notes.example/",
      fetchImpl: async (url, options) => {
        if (url.startsWith("blob:")) return fetchBlob(url);
        if (options.method !== "GET") mutations.push(url);
        if (url.includes("/drive/file?")) {
          return new URL(url).searchParams.get("name") === name
            ? Response.json({ file: original })
            : new Response(null, { status: 404 });
        }
        return Response.json({
          files: [original, sibling],
          nextCursor: null,
          hasMore: false,
        });
      },
    });
    const port = { postMessage() {}, start() {}, close() {} };
    try {
      const event = initEvent(env, port, {
        appId: "album",
        token: visit,
        scopes: "identity:read drive:read",
        me: GUEST,
      });
      event.data.previewMode = "template_sandbox";
      env.dispatch("message", event);
      const { drive } = env.maypop;
      await env.maypop.ready();
      assert.deepEqual(await drive.list(), [original, sibling]);
      if (visit === "first") {
        await assert.rejects(drive.write(name, "existing"), {
          code: "maypop/conflict",
        });
        await assert.rejects(drive.write("../bad", "bad"), {
          code: "maypop/invalid-file",
        });
        await assert.rejects(
          drive.write(
            "large",
            new Blob([new Uint8Array(drive.maxUploadBytes + 1)]),
          ),
          { code: "maypop/file-too-large" },
        );
        await drive.upload(new Blob(["copy"]), { name });
        await drive.remove(name);
        assert.deepEqual(await drive.list(), [sibling]);
        assert.equal(await drive.stat(name), null);
        await assert.rejects(drive.remove(name), { code: "maypop/not-found" });
        const file = await drive.write(name, "draft");
        assert.deepEqual(await drive.stat(name), file);
        assert.equal(await drive.read(name), "draft");
        await assert.rejects(drive.write(name, "overwrite"), {
          code: "maypop/conflict",
        });
        await drive.remove(name);
        await assert.rejects(drive.url(file.cid), { code: "maypop/not-found" });
        await drive.write("new.txt", "temporary");
      }
      assert.deepEqual(mutations, []);
    } finally {
      port.onmessage?.({ data: { type: "maypop:revoked" } });
      env.restore();
    }
  }
});
