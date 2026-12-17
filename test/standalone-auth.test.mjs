import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAuthEnv,
  GUEST,
  initEvent,
  OWNER,
  sessionJson,
} from "./standalone-auth-env.mjs";

test("standalone is false inside an embedded iframe and signOut is a no-op", async () => {
  const portMessages = [];
  const fetches = [];
  const env = await createAuthEnv("embedded-noop", {
    topLevel: false,
    fetchImpl: async (url) => {
      fetches.push(url);
      return new Response(null, { status: 404 });
    },
  });

  try {
    assert.equal(env.maypop.standalone, false);
    const port = {
      onmessage: null,
      close() {},
      postMessage: (msg) => portMessages.push(msg),
    };
    env.dispatch(
      "message",
      initEvent(env, port, {
        appId: "app-embedded",
        token: "tok-embedded",
        scopes: OWNER.scopes,
        me: OWNER,
      }),
    );
    await env.maypop.ready();

    assert.equal(env.maypop.standalone, false);
    await env.maypop.signOut();
    assert.deepEqual(portMessages, [{ type: "maypop:ready" }]);
    assert.deepEqual(fetches, []);
    assert.deepEqual(env.maypop.user, OWNER);
    assert.equal(env.maypop.mode, "read-write");
  } finally {
    env.restore();
  }
});

test("a top-level Maypop host can upgrade guest scopes without a standalone identity lookup", async () => {
  const env = await createAuthEnv("host-reinit", {
    topLevel: true,
    fetchImpl: async () => new Promise(() => {}),
  });

  try {
    const init = (token, scopes, me) =>
      env.dispatch(
        "message",
        initEvent(
          env,
          { close() {}, postMessage() {} },
          { appId: "app-hosted", token, scopes, me },
        ),
      );
    init("guest", GUEST.scopes, GUEST);
    await env.maypop.ready();
    init("trial", `${GUEST.scopes} kv:write-trial`);
    assert.equal(env.maypop.mode, "read-write");
    assert.equal(env.maypop.standalone, false);
    await env.maypop.signOut();
    assert.deepEqual(env.maypop.user, GUEST);
  } finally {
    env.restore();
  }
});

test("bridged standalone signOut transitions to anonymous guest, refreshes user, and emits modechange", async () => {
  const requests = [];
  const env = await createAuthEnv("bridged-sign-out", {
    topLevel: true,
    href: "https://notes.maypop.dev/board",
    bridgeAppUrl: "https://maypop.example/app/notes",
    fetchImpl: async (url, options, apiBase) => {
      requests.push({ url, method: options?.method ?? "GET" });
      if (url === "/_maypop/guest-session") {
        return sessionJson(apiBase, {
          appId: "app-notes",
          appUrl: "https://maypop.example/app/notes",
          token: "tok-owner",
          scopes: OWNER.scopes,
          signInRequired: false,
          me: OWNER,
        });
      }
      if (url === "/_maypop/auth/sign-out") {
        return sessionJson(apiBase, {
          appId: "app-notes",
          appUrl: "https://maypop.example/app/notes",
          token: "tok-guest",
          scopes: GUEST.scopes,
          signInRequired: true,
        });
      }
      if (url.endsWith("/app-api/me")) return Response.json(GUEST);
      if (url === "/_maypop/auth/start") {
        return Response.json({
          authorizeUrl: "https://maypop.example/auth/app-authorize?state=abc",
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    assert.equal(env.maypop.standalone, true);
    assert.deepEqual(env.maypop.user, OWNER);
    assert.equal(env.maypop.mode, "read-write");

    const modeSnapshots = [];
    env.maypop.on("modechange", () => {
      modeSnapshots.push({
        mode: env.maypop.mode,
        user: env.maypop.user,
        signInRequired: env.maypop.signInRequired,
      });
    });

    await env.maypop.signOut();

    assert.deepEqual(env.maypop.user, GUEST);
    assert.equal(env.maypop.mode, "read-only");
    assert.equal(env.maypop.signInRequired, true);
    assert.deepEqual(modeSnapshots, [
      { mode: "read-only", user: GUEST, signInRequired: true },
    ]);
    assert.ok(
      requests.some(
        (r) => r.url === "/_maypop/auth/sign-out" && r.method === "POST",
      ),
    );

    env.maypop.signIn();
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(env.assignedUrls, [
      "https://maypop.example/auth/app-authorize?state=abc",
    ]);
  } finally {
    env.restore();
  }
});

test("bridged standalone signOut on a private app emits revoked and resolves", async () => {
  const env = await createAuthEnv("bridged-sign-out-private", {
    topLevel: true,
    href: "https://private.maypop.dev/",
    bridgeAppUrl: "https://maypop.example/app/private",
    fetchImpl: async (url, _options, apiBase) => {
      if (url === "/_maypop/guest-session") {
        return sessionJson(apiBase, {
          appId: "app-private",
          token: "tok-owner",
          scopes: OWNER.scopes,
          signInRequired: false,
          me: OWNER,
        });
      }
      if (url === "/_maypop/auth/sign-out") {
        return new Response(null, { status: 403 });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    let revoked = 0;
    env.maypop.on("revoked", () => {
      assert.equal(env.maypop.user, null);
      revoked += 1;
    });
    await env.maypop.signOut();
    assert.equal(revoked, 1);
    assert.equal(env.maypop.user, null);
    assert.ok(!env.timers.some((t) => !t.cleared && t.ms === 240000));
  } finally {
    env.restore();
  }
});

test("bridged signOut rejects when the host never settles within the timeout", async () => {
  const portMessages = [];
  const env = await createAuthEnv("bridged-sign-out-timeout", {
    topLevel: false,
    fetchImpl: async () => new Response(null, { status: 404 }),
  });

  try {
    const port = {
      onmessage: null,
      close() {},
      postMessage: (msg) => portMessages.push(msg),
    };
    env.dispatch(
      "message",
      initEvent(env, port, {
        appId: "app-sim-standalone",
        token: "tok-1",
        scopes: OWNER.scopes,
        standalone: true,
        me: OWNER,
      }),
    );
    await env.maypop.ready();
    assert.equal(env.maypop.standalone, true);

    const pending = env.maypop.signOut();
    assert.equal(
      portMessages.some((m) => m.type === "maypop:sign-out"),
      true,
    );

    const timeoutTimer = env.timers.find((t) => !t.cleared && t.ms === 10_000);
    assert.ok(timeoutTimer, "schedules a timeout guard for sign-out");
    timeoutTimer.fn();

    await assert.rejects(
      () => pending,
      (error) => error?.code === "maypop/error",
    );
  } finally {
    env.restore();
  }
});

test("direct standalone signOut calls /_maypop/auth/sign-out without a bridge and updates state", async () => {
  const requests = [];
  const env = await createAuthEnv("direct-sign-out", {
    topLevel: true,
    mount: "/__app/notes",
    fetchImpl: async (url, options, apiBase) => {
      requests.push({ url, method: options?.method ?? "GET" });
      if (url === "/__app/notes/_maypop/guest-session") {
        return sessionJson(apiBase, {
          appId: "app-notes",
          token: "tok-owner",
          scopes: OWNER.scopes,
          signInRequired: false,
          me: OWNER,
        });
      }
      if (url === "/__app/notes/_maypop/auth/sign-out") {
        return sessionJson(apiBase, {
          appId: "app-notes",
          token: "tok-guest",
          scopes: GUEST.scopes,
          signInRequired: false,
          me: GUEST,
        });
      }
      return new Response(null, { status: 404 });
    },
  });

  try {
    await env.maypop.ready();
    assert.equal(env.maypop.standalone, true);
    assert.deepEqual(env.maypop.user, OWNER);

    let modeChanges = 0;
    env.maypop.on("modechange", () => {
      modeChanges += 1;
    });

    await env.maypop.signOut();

    assert.deepEqual(env.maypop.user, GUEST);
    assert.equal(env.maypop.mode, "read-only");
    assert.equal(modeChanges, 1);
    assert.ok(
      requests.some(
        (r) =>
          r.url === "/__app/notes/_maypop/auth/sign-out" && r.method === "POST",
      ),
    );
  } finally {
    env.restore();
  }
});

test("updated me on re-init and maypop:token refreshes maypop.user after ready", async () => {
  const env = await createAuthEnv("me-refresh", {
    topLevel: false,
    fetchImpl: async () => new Response(null, { status: 404 }),
  });

  try {
    const port1 = { onmessage: null, close() {}, postMessage() {} };
    env.dispatch(
      "message",
      initEvent(env, port1, {
        appId: "app-1",
        token: "tok-guest",
        scopes: GUEST.scopes,
        standalone: true,
        signInRequired: true,
        me: GUEST,
      }),
    );
    await env.maypop.ready();
    assert.deepEqual(env.maypop.user, GUEST);

    const seenOnModeChange = [];
    env.maypop.on("modechange", () => {
      seenOnModeChange.push({ mode: env.maypop.mode, user: env.maypop.user });
    });

    const port2 = { onmessage: null, close() {}, postMessage() {} };
    env.dispatch(
      "message",
      initEvent(env, port2, {
        appId: "app-1",
        token: "tok-owner",
        scopes: OWNER.scopes,
        standalone: true,
        signInRequired: false,
        me: OWNER,
      }),
    );
    assert.deepEqual(env.maypop.user, OWNER);
    assert.equal(env.maypop.mode, "read-write");

    port2.onmessage({
      data: {
        type: "maypop:token",
        token: "tok-guest-2",
        expiresIn: 300,
        scopes: GUEST.scopes,
        signInRequired: true,
        me: GUEST,
      },
    });
    assert.deepEqual(env.maypop.user, GUEST);
    assert.equal(env.maypop.mode, "read-only");
    assert.deepEqual(seenOnModeChange, [
      { mode: "read-write", user: OWNER },
      { mode: "read-only", user: GUEST },
    ]);
  } finally {
    env.restore();
  }
});
