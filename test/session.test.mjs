import assert from "node:assert/strict";
import { test } from "node:test";

const API_BASE = "http://api.test";
const SESSION = "app-token";
const FIXED =
  "This app's storage is full — free up space or upgrade your plan.";

const listeners = new Map();
const window = {
  addEventListener(type, fn) {
    listeners.set(type, fn);
  },
};
window.parent = window;

Object.defineProperties(globalThis, {
  document: {
    configurable: true,
    value: {
      addEventListener() {},
      documentElement: { dataset: {}, style: {} },
      visibilityState: "visible",
    },
  },
  location: { configurable: true, value: { hash: "" } },
  navigator: { configurable: true, value: {} },
  window: { configurable: true, value: window },
});

const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  timer.unref?.();
  return timer;
};

let respond = () => new Response("{}", { status: 200 });
globalThis.fetch = async (url, init) => {
  if (url === `${API_BASE}/app-api/me`) {
    return new Response(JSON.stringify({ id: "viewer", username: "v" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }
  return respond({ url, method: init?.method, body: init?.body });
};

const { maypop } = await import("@basilica-digital/maypop-sdk");

function init(scopes) {
  const port = {
    postMessage() {},
    start() {},
    close() {},
    onmessage: null,
  };
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: API_BASE },
      token: { token: SESSION, expiresIn: 3600, scopes },
      signInRequired: false,
    },
    source: window,
    ports: [port],
  });
}

test("a Drive write refused for a full quota keeps the server's storage-full message", async () => {
  init("identity:read drive:write");
  await maypop.ready();
  respond = ({ url }) => {
    if (String(url).endsWith("/drive/presign")) {
      return new Response(
        JSON.stringify({
          error: "The app owner's storage is full.",
          code: "storage_quota_exceeded",
        }),
        { status: 402, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("{}", { status: 200 });
  };

  await assert.rejects(maypop.drive.write("notes.txt", "hello"), (error) => {
    assert.equal(error.code, "maypop/storage-full");
    assert.equal(error.message, "The app owner's storage is full.");
    return true;
  });
});

test("a Drive write refused for a full quota without a server message uses the fixed storage-full text", async () => {
  init("identity:read drive:write");
  await maypop.ready();
  respond = ({ url }) => {
    if (String(url).endsWith("/drive/presign")) {
      return new Response(JSON.stringify({ code: "storage_quota_exceeded" }), {
        status: 402,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("{}", { status: 200 });
  };

  await assert.rejects(maypop.drive.write("notes.txt", "hello"), (error) => {
    assert.equal(error.code, "maypop/storage-full");
    assert.equal(error.message, FIXED);
    return true;
  });
});

for (const [name, body, message] of [
  [
    "the server's reason",
    {
      error: "Sign in to use this function",
      code: "function_sign_in_required",
    },
    "Sign in to use this function",
  ],
  [
    "a genuine missing scope",
    { error: "missing scope for notify:send" },
    "missing scope for notify:send",
  ],
  [
    "neutral text for the generic forbidden code",
    { error: "forbidden", code: "forbidden" },
    "You do not have access to this",
  ],
  ["neutral text for an empty body", null, "You do not have access to this"],
]) {
  test(`a refused function call, notification or streamed chat reports ${name}`, async () => {
    init("identity:read notify:send ai:use");
    await maypop.ready();
    respond = () => new Response(body && JSON.stringify(body), { status: 403 });
    for (const call of [
      () => maypop.functions.invoke("score", {}),
      () => maypop.notify({ to: "all", title: "Hi" }),
      () =>
        maypop.ai.chat({
          messages: [{ role: "user", content: "hi" }],
          onDelta() {},
        }),
    ]) {
      await assert.rejects(call, { code: "maypop/forbidden", message });
    }
  });
}
