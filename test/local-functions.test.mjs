import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import esbuild from "esbuild";
import {
  FUNCTION_REVISION,
  startFunctionSandbox,
  writeFunctionWorker,
  writeManifest,
} from "./local-functions-helpers.mjs";

test("server functions default to non-elevated and support accept, reject, default-deny access, input validation, logs, status, and stats", async (t) => {
  const sandbox = await startFunctionSandbox(t, {
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        decide_num: {
          kind: "js",
          title: "Decide Number",
          description: "Accepts positive numbers",
          access: "any",
          input_schema: {
            type: "object",
            required: ["n"],
            additionalProperties: false,
            properties: { n: { type: "number" } },
          },
        },
        secret_fn: {
          kind: "wasm",
          title: "Hidden Default Deny",
        },
        bundle_echo: {
          kind: "js",
          access: "member",
        },
      });
      await writeFunctionWorker(
        appRoot,
        "decide_num",
        `
        call("log", { message: "checking", fields: { n: input.n } });
        if (input.n <= 0) {
          return {
            decision: "reject",
            rejection: { reason: "must be positive", code: "non_positive", details: { n: input.n } },
          };
        }
        return { decision: "accept", data: { doubled: input.n * 2 } };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "secret_fn",
        `return { decision: "accept", data: { secret: true } };`,
      );
      await writeFunctionWorker(
        appRoot,
        "bundle_echo",
        `
        const who = call("caller", {});
        return { decision: "accept", data: { echoed: input.text, roles: who.roles } };
        `,
      );
    },
  });

  const listed = await fetch(`${sandbox.origin}/app-api/functions`, {
    headers: sandbox.headers,
  }).then((r) => r.json());
  assert.deepEqual(
    listed.map((fn) => fn.name),
    ["bundle_echo", "decide_num"],
  );
  const decideFn = listed.find((fn) => fn.name === "decide_num");
  assert.equal(decideFn.kind, "js");
  assert.equal(decideFn.revision, FUNCTION_REVISION);
  assert.equal(decideFn.title, "Decide Number");
  assert.deepEqual(decideFn.inputSchema.required, ["n"]);
  assert.equal(decideFn.elevated, false);
  assert.equal(decideFn.notify, false);

  const denied = await fetch(
    `${sandbox.origin}/app-api/functions/secret_fn/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  );
  assert.equal(denied.status, 403);

  const invalid = await fetch(
    `${sandbox.origin}/app-api/functions/decide_num/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ wrong: 1 }),
    },
  );
  assert.equal(invalid.status, 422);
  const invalidBody = await invalid.json();
  assert.equal(invalidBody.code, "invalid_input");

  const accepted = await fetch(
    `${sandbox.origin}/app-api/functions/decide_num/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ n: 21 }),
    },
  ).then((r) => r.json());
  assert.equal(accepted.status, "accepted");
  assert.equal(accepted.decision, "accept");
  assert.deepEqual(accepted.data, { doubled: 42 });
  assert.equal(accepted.logs.length, 1);
  assert.equal(accepted.logs[0].message, "checking");

  const statusResp = await fetch(
    `${sandbox.origin}/app-api/functions/executions/${accepted.executionId}`,
    { headers: sandbox.headers },
  ).then((r) => r.json());
  assert.equal(statusResp.executionId, accepted.executionId);
  assert.equal(statusResp.status, "accepted");
  assert.deepEqual(statusResp.data, { doubled: 42 });

  const rejected = await fetch(
    `${sandbox.origin}/app-api/functions/decide_num/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ n: -3 }),
    },
  ).then((r) => r.json());
  assert.equal(rejected.status, "rejected");
  assert.equal(rejected.decision, "reject");
  assert.deepEqual(rejected.rejection, {
    reason: "must be positive",
    code: "non_positive",
    details: { n: -3 },
  });

  const bundleResult = await fetch(
    `${sandbox.origin}/app-api/functions/bundle_echo/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ text: "hi" }),
    },
  ).then((r) => r.json());
  assert.equal(bundleResult.status, "accepted");
  assert.deepEqual(bundleResult.data, { echoed: "hi", roles: ["admin"] });

  const stats = await fetch(
    `${sandbox.origin}/app-api/functions/stats?function=decide_num&days=7`,
    { headers: sandbox.headers },
  ).then((r) => r.json());
  assert.equal(stats.totals.calls, 2);
  assert.equal(stats.totals.accepted, 1);
  assert.equal(stats.totals.rejected, 1);
  assert.equal(stats.functions.length, 1);
  assert.equal(stats.functions[0].name, "decide_num");
  assert.equal(stats.quota.app.scope, "app");
  assert.equal(stats.quota.user, undefined);
});

test("elevated vs non-elevated functions enforce KV policy, and kv.query paginates alongside kv.count and drive ops", async (t) => {
  const sandbox = await startFunctionSandbox(t, {
    devConfig: {
      mode: "sandbox",
      strictStorage: true,
      viewer: { username: "Writer", role: "writer" },
    },
    kvPolicy: {
      schemaVersion: 1,
      mode: "everyone_reads_admins_write",
    },
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        elevated_ops: { access: "member", elevated: true },
        caller_ops: { access: "member", elevated: false },
        default_ops: { access: "member" },
        drive_ops: { access: "member", elevated: true },
      });
      await writeFunctionWorker(
        appRoot,
        "elevated_ops",
        `
        call("kv-set", { key: "item/a", value: 1 });
        call("kv-set", { key: "item/b", value: 2 });
        call("kv-set", { key: "item/c", value: 3 });
        call("emit", { topic: "synced", data: { count: 3 } });
        const page1 = call("kv-query", { prefix: "item/", limit: 2 });
        const page2 = call("kv-query", { prefix: "item/", after: page1.nextCursor, limit: 2 });
        const total = call("kv-count", { prefix: "item/" });
        call("kv-delete", { key: "item/b" });
        const afterDelete = call("kv-count", { prefix: "item/" });
        return { decision: "accept", data: { page1, page2, total, afterDelete } };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "caller_ops",
        `
        call("kv-set", { key: "item/blocked", value: true });
        return { decision: "accept", data: { ok: true } };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "default_ops",
        `
        call("kv-set", { key: "item/default-blocked", value: true });
        return { decision: "accept", data: { ok: true } };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "drive_ops",
        `
        const written = call("drive-write", {
          name: "notes/hello.txt",
          base64: Buffer.from("hello world").toString("base64"),
          mimeType: "text/plain",
        });
        call("drive-write", {
          name: "notes/second.txt",
          base64: Buffer.from("second").toString("base64"),
          mimeType: "text/plain",
        });
        const meta = call("drive-metadata", { name: "notes/hello.txt" });
        const read = call("drive-read", { name: "notes/hello.txt" });
        const url = call("drive-url", { name: "notes/hello.txt" });
        const list = call("drive-list", { prefix: "notes/" });
        const page1 = call("drive-list", { prefix: "notes/", limit: 1 });
        const page2 = call("drive-list", {
          prefix: "notes/",
          after: page1.nextCursor,
          limit: 1,
        });
        call("drive-delete", { name: "notes/hello.txt" });
        call("drive-delete", { name: "notes/second.txt" });
        const listAfter = call("drive-list", { prefix: "notes/" });
        const products = call("products", {});
        const owned = call("owned", {});
        return {
          decision: "accept",
          data: {
            written,
            meta,
            read,
            url,
            list,
            page1,
            page2,
            listAfter,
            products,
            owned,
          },
        };
        `,
      );
    },
  });

  const elevatedRes = await fetch(
    `${sandbox.origin}/app-api/functions/elevated_ops/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(elevatedRes.status, "accepted");
  assert.equal(elevatedRes.logs.length, 0);
  assert.deepEqual(
    elevatedRes.data.page1.entries.map((e) => e.key),
    ["item/a", "item/b"],
  );
  assert.equal(elevatedRes.data.page1.hasMore, true);
  assert.equal(elevatedRes.data.page1.nextCursor, "item/b");
  assert.deepEqual(
    elevatedRes.data.page2.entries.map((e) => e.key),
    ["item/c"],
  );
  assert.equal(elevatedRes.data.page2.hasMore, false);
  assert.equal(elevatedRes.data.page2.nextCursor, null);
  assert.equal(elevatedRes.data.total, 3);
  assert.equal(elevatedRes.data.afterDelete, 2);

  const callerRes = await fetch(
    `${sandbox.origin}/app-api/functions/caller_ops/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(callerRes.status, "error");
  assert.match(callerRes.error, /KV write denied/);

  const defaultRes = await fetch(
    `${sandbox.origin}/app-api/functions/default_ops/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(defaultRes.status, "error");
  assert.match(defaultRes.error, /KV write denied/);

  const pullRes = await fetch(`${sandbox.origin}/app-api/kv/pull`, {
    method: "POST",
    headers: { ...sandbox.headers, "Content-Type": "application/json" },
    body: JSON.stringify({
      pullVersion: 1,
      schemaVersion: "",
      profileID: "p",
      clientGroupID: "cg",
      cookie: null,
    }),
  }).then((r) => r.json());
  const itemA = pullRes.patch.find(
    (op) => op.op === "put" && op.key === "item/a",
  );
  assert.equal(itemA?.value?.author, "00000000-0000-0000-0000-000000000000");

  const statsForbidden = await fetch(
    `${sandbox.origin}/app-api/functions/stats`,
    {
      headers: sandbox.headers,
    },
  );
  assert.equal(statsForbidden.status, 403);

  const driveRes = await fetch(
    `${sandbox.origin}/app-api/functions/drive_ops/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(driveRes.status, "accepted");
  assert.equal(driveRes.data.meta.name, "notes/hello.txt");
  assert.equal(driveRes.data.meta.mimeType, "text/plain");
  assert.equal(driveRes.data.meta.size, 11);
  assert.equal(
    Buffer.from(driveRes.data.read.base64, "base64").toString("utf8"),
    "hello world",
  );
  assert.match(driveRes.data.url.url, /^\/_maypop\/drive\//);
  assert.equal(driveRes.data.list.length, 2);
  assert.equal(driveRes.data.page1.files.length, 1);
  assert.equal(driveRes.data.page1.hasMore, true);
  assert.ok(driveRes.data.page1.nextCursor);
  assert.equal(driveRes.data.page2.files.length, 1);
  assert.equal(driveRes.data.page2.hasMore, false);
  assert.equal(driveRes.data.page2.nextCursor, null);
  assert.equal(driveRes.data.listAfter.length, 0);
  assert.equal(driveRes.data.products.status, "available");
  assert.deepEqual(driveRes.data.owned.skus, []);
});

test("bundled guest SDK executes end-to-end while timeouts and unsupported v2 ops fail cleanly", async (t) => {
  const guestSdkPath = fileURLToPath(
    new URL("../functions/guest.ts", import.meta.url),
  );
  const bundled = await esbuild.build({
    stdin: {
      contents: `
        import { accept, caller, kv, notify, reject } from "maypop-functions";
        export default function handle(input: { key?: string; fail?: boolean }) {
          if (input.fail) return reject("explicit", { code: "bad" });
          const me = caller();
          kv.set(input.key ?? "k", { by: me.userId });
          notify.subscribe({ topic: "updates:1" });
          notify.send({ topic: "updates:1", title: "Saved", data: { ok: true } });
          return accept({ stored: kv.get(input.key ?? "k"), subs: notify.subscribers("updates:1") });
        }
      `,
      loader: "ts",
    },
    bundle: true,
    write: false,
    platform: "neutral",
    target: "es2022",
    format: "iife",
    globalName: "guest",
    plugins: [
      {
        name: "maypop-guest-alias",
        setup(build) {
          build.onResolve({ filter: /^maypop-functions$/ }, () => ({
            path: guestSdkPath,
          }));
          build.onResolve({ filter: /^maypop:baas\/host@0\.1\.0$/ }, () => ({
            path: "host",
            namespace: "maypop-host",
          }));
          build.onLoad({ filter: /.*/, namespace: "maypop-host" }, () => ({
            contents:
              "export const call = (op, args) => globalThis.__maypopCall(op, args);",
            loader: "js",
          }));
          build.onResolve({ filter: /^maypop:baas\/feed@0\.1\.0$/ }, () => ({
            path: "feed",
            namespace: "maypop-feed",
          }));
          build.onLoad({ filter: /.*/, namespace: "maypop-feed" }, () => ({
            contents:
              "export const call = (op, args) => globalThis.__maypopFeedCall(op, args);",
            loader: "js",
          }));
        },
      },
    ],
  });
  const guestBundle = bundled.outputFiles[0].text;

  const sandbox = await startFunctionSandbox(t, {
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        guest_sdk: { access: "member", notify: true },
        timeout_fn: { access: "any", timeout_ms: 80 },
        v2_blocked: { access: "any" },
      });
      await writeFunctionWorker(
        appRoot,
        "guest_sdk",
        `
        globalThis.__maypopCall = (op, argsJson) =>
          JSON.stringify(call(op, JSON.parse(argsJson)));
        ${guestBundle}
        return guest.default(input);
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "timeout_fn",
        `
        await new Promise((resolve) => setTimeout(resolve, 1000));
        return { decision: "accept", data: {} };
        `,
      );
      await writeFunctionWorker(
        appRoot,
        "v2_blocked",
        `
        call("secret", { name: "API_KEY" });
        return { decision: "accept", data: {} };
        `,
      );
    },
  });

  const ok = await fetch(
    `${sandbox.origin}/app-api/functions/guest_sdk/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ key: "guest/1" }),
    },
  ).then((r) => r.json());
  assert.equal(ok.status, "accepted");
  assert.equal(typeof ok.data.stored.by, "string");
  assert.equal(ok.data.subs.length, 1);

  const outbox = await fetch(
    `${sandbox.origin}/_maypop/notifications.json`,
  ).then((r) => r.json());
  assert.equal(outbox.notifications.length, 1);
  assert.equal(outbox.notifications[0].data.appTopic, "updates:1");

  const timedOut = await fetch(
    `${sandbox.origin}/app-api/functions/timeout_fn/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(timedOut.status, "timed_out");
  assert.equal(timedOut.decision, null);

  const blocked = await fetch(
    `${sandbox.origin}/app-api/functions/v2_blocked/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(blocked.status, "error");
  assert.match(blocked.error, /Unsupported host operation: secret/);
});

test("elevated access:any functions still enforce caller drive:write scopes against readers and anonymous viewers", async (t) => {
  const sandbox = await startFunctionSandbox(t, {
    devConfig: {
      mode: "sandbox",
      standalone: true,
      viewer: {
        username: "Visitor",
        role: "reader",
        anonymous: true,
        signInGrantsWrite: true,
        signedInUsername: "Writer",
        signedInRole: "writer",
      },
    },
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        drive_action: { access: "any", elevated: true },
      });
      await writeFunctionWorker(
        appRoot,
        "drive_action",
        `
        if (input.action === "write") {
          const file = call("drive-write", {
            name: input.name,
            base64: Buffer.from(input.text).toString("base64"),
            mimeType: "text/plain",
          });
          return { decision: "accept", data: { file } };
        }
        if (input.action === "delete") {
          call("drive-delete", { name: input.name });
          return { decision: "accept", data: { deleted: true } };
        }
        const read = call("drive-read", { name: input.name });
        return {
          decision: "accept",
          data: { text: Buffer.from(read.base64, "base64").toString("utf8") },
        };
        `,
      );
    },
  });

  const signIn = await fetch(`${sandbox.origin}/_maypop/sign-in`, {
    method: "POST",
  });
  assert.equal(signIn.status, 200);

  const written = await fetch(
    `${sandbox.origin}/app-api/functions/drive_action/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({
        action: "write",
        name: "shared/doc.txt",
        text: "writer content",
      }),
    },
  ).then((r) => r.json());
  assert.equal(written.status, "accepted");

  const signOut = await fetch(`${sandbox.origin}/_maypop/sign-out`, {
    method: "POST",
  });
  assert.equal(signOut.status, 200);

  const deniedDelete = await fetch(
    `${sandbox.origin}/app-api/functions/drive_action/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ action: "delete", name: "shared/doc.txt" }),
    },
  ).then((r) => r.json());
  assert.equal(deniedDelete.status, "error");
  assert.match(deniedDelete.error, /drive:write/);

  const deniedWrite = await fetch(
    `${sandbox.origin}/app-api/functions/drive_action/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({
        action: "write",
        name: "shared/unauthorized.txt",
        text: "blocked",
      }),
    },
  ).then((r) => r.json());
  assert.equal(deniedWrite.status, "error");
  assert.match(deniedWrite.error, /drive:write/);

  const stillThere = await fetch(
    `${sandbox.origin}/app-api/functions/drive_action/invoke`,
    {
      method: "POST",
      headers: sandbox.headers,
      body: JSON.stringify({ action: "read", name: "shared/doc.txt" }),
    },
  ).then((r) => r.json());
  assert.equal(stillThere.status, "accepted");
  assert.equal(stillThere.data.text, "writer content");
});

test("bare bundle.js without worker.mjs is rejected instead of falling back to node:vm", async (t) => {
  const sandbox = await startFunctionSandbox(t, {
    setup: async (appRoot) => {
      await writeManifest(appRoot, {
        bare_bundle: { kind: "js", access: "any" },
      });
      const dir = join(
        appRoot,
        ".maypop",
        "functions",
        FUNCTION_REVISION,
        "bare_bundle",
      );
      await mkdir(dir, { recursive: true });
      await writeFile(
        join(dir, "bundle.js"),
        `((input) => ({ decision: "accept", data: { input } }))`,
      );
    },
  });

  const result = await fetch(
    `${sandbox.origin}/app-api/functions/bare_bundle/invoke`,
    { method: "POST", headers: sandbox.headers, body: "{}" },
  ).then((r) => r.json());
  assert.equal(result.status, "error");
  assert.match(result.error, /Function artifact not found for bare_bundle/);
});

const ACCEPTED = { status: 200, code: undefined };
const refused = (code) => ({ status: 403, code });

for (const { viewer, signsIn, expected } of [
  {
    viewer: { session: "guest" },
    expected: {
      open: ACCEPTED,
      signed_in: ACCEPTED,
      writers: ACCEPTED,
      members: refused("function_members_only"),
    },
  },
  {
    viewer: { session: "guest", role: "reader" },
    expected: {
      open: ACCEPTED,
      signed_in: ACCEPTED,
      writers: refused("function_role_required"),
      members: refused("function_members_only"),
    },
  },
  {
    viewer: { anonymous: true },
    expected: {
      open: ACCEPTED,
      signed_in: refused("function_sign_in_required"),
      writers: refused("function_sign_in_required"),
      members: refused("function_members_only"),
    },
  },
  {
    viewer: { anonymous: true, signInGrantsWrite: true },
    signsIn: true,
    expected: {
      open: ACCEPTED,
      signed_in: ACCEPTED,
      writers: ACCEPTED,
      members: refused("function_members_only"),
    },
  },
  {
    viewer: { role: "writer" },
    expected: {
      open: ACCEPTED,
      signed_in: ACCEPTED,
      writers: ACCEPTED,
      members: ACCEPTED,
    },
  },
]) {
  test(`local function access matches the platform for viewer ${JSON.stringify(viewer)}${signsIn ? " after sign-in" : ""}`, async (t) => {
    const functions = {
      open: { access: "any" },
      signed_in: { access: "signed_in" },
      writers: { access: "signed_in", roles: ["writer", "editor", "admin"] },
      members: { access: "member" },
    };
    const sandbox = await startFunctionSandbox(t, {
      devConfig: { mode: "sandbox", viewer },
      setup: async (appRoot) => {
        await writeManifest(appRoot, functions);
        for (const name of Object.keys(functions)) {
          await writeFunctionWorker(
            appRoot,
            name,
            `return { decision: "accept", data: call("caller").userId };`,
          );
        }
      },
    });
    if (signsIn) {
      const signIn = await fetch(`${sandbox.origin}/_maypop/sign-in`, {
        method: "POST",
      });
      assert.equal(signIn.status, 200);
    }

    const actual = {};
    for (const name of Object.keys(functions)) {
      const response = await fetch(
        `${sandbox.origin}/app-api/functions/${name}/invoke`,
        { method: "POST", headers: sandbox.headers, body: "{}" },
      );
      const body = await response.json();
      actual[name] = { status: response.status, code: body.code };
      if (response.ok) {
        const signedIn = !viewer.anonymous || signsIn === true;
        assert.equal(typeof body.data === "string", signedIn);
      } else {
        assert.equal(typeof body.error, "string");
      }
    }
    assert.deepEqual(actual, expected);

    const listed = await fetch(`${sandbox.origin}/app-api/functions`, {
      headers: sandbox.headers,
    }).then((r) => r.json());
    assert.deepEqual(
      listed.map((fn) => fn.name),
      Object.keys(expected)
        .filter((name) => expected[name].status === 200)
        .sort(),
    );
  });
}

for (const [session, memberOnly] of [
  ["guest", "forbidden"],
  ["member", null],
]) {
  test(`a signed-in ${session} gets the platform's notify access in a local function`, async (t) => {
    const sandbox = await startFunctionSandbox(t, {
      devConfig: { mode: "sandbox", viewer: { session, role: "writer" } },
      setup: async (appRoot) => {
        await writeManifest(appRoot, {
          notifier: { access: "signed_in", notify: true },
        });
        await writeFunctionWorker(
          appRoot,
          "notifier",
          `
          const { userId } = call("caller");
          const errors = {};
          for (const [name, op, args] of [
            ["sendAll", "notify", { all: true, title: "Hi" }],
            ["sendTopic", "notify", { topic: "news", title: "Hi" }],
            ["sendNamed", "notify", { recipients: [userId], title: "Hi" }],
            ["subscribers", "subscribers", { topic: "news" }],
            ["subscribeNamed", "notify-subscribe", { topic: "news", userId }],
            ["unsubscribeNamed", "notify-unsubscribe", { topic: "news", userId }],
            ["subscribeSelf", "notify-subscribe", { topic: "news" }],
            ["unsubscribeSelf", "notify-unsubscribe", { topic: "news" }],
          ]) {
            try {
              call(op, args);
              errors[name] = null;
            } catch (error) {
              errors[name] = error.message;
            }
          }
          return { decision: "accept", data: errors };
          `,
        );
      },
    });
    const result = await fetch(
      `${sandbox.origin}/app-api/functions/notifier/invoke`,
      { method: "POST", headers: sandbox.headers, body: "{}" },
    ).then((r) => r.json());
    assert.deepEqual(result.data, {
      sendAll: memberOnly,
      sendTopic: memberOnly,
      sendNamed: null,
      subscribers: memberOnly,
      subscribeNamed: memberOnly,
      unsubscribeNamed: memberOnly,
      subscribeSelf: null,
      unsubscribeSelf: null,
    });
  });
}

test("a guest viewer with an editor or admin role is refused as a dev config mistake", async (t) => {
  for (const viewer of [
    { session: "guest", role: "admin" },
    { session: "guest", anonymous: true, signedInRole: "editor" },
    { session: "visitor" },
  ]) {
    await assert.rejects(
      startFunctionSandbox(t, { devConfig: { mode: "sandbox", viewer } }),
      /session/,
    );
  }
});
