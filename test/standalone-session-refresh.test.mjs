import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAuthEnv,
  GUEST,
  initEvent,
  OWNER,
  sessionJson,
} from "./standalone-auth-env.mjs";

for (const path of ["direct", "bridge"]) {
  const options = {
    topLevel: true,
    href: "https://notes.maypop.dev/",
    bridgeAppUrl:
      path === "bridge" ? "https://maypop.example/app/notes" : undefined,
  };
  const access = { appId: "notes", scopes: GUEST.scopes };
  const owner = (base) =>
    sessionJson(base, { ...access, token: "owner", me: OWNER });
  const guest = (base) => sessionJson(base, { ...access, token: "guest" });
  test(`${path} same-mode sign-out drops cached owner rows before guest sync`, async () => {
    const env = await createAuthEnv(`${path}-kv`, {
      ...options,
      fetchImpl: async (url, _, base) =>
        url.endsWith("/me")
          ? Response.json(GUEST)
          : url.endsWith("sign-out")
            ? guest(base)
            : owner(base),
    });
    try {
      const m = env.maypop;
      await m.ready();
      const events = [];
      m.on("modechange", () => events.push("mode"));
      m.on("sessionchange", () => events.push(m.user?.id));
      let rows;
      const off = m.kv.subscribe("secret", (v) => {
        rows = v;
      });
      assert.equal(await m.kv.get("secret"), "private");
      await m.signOut();
      assert.equal(await m.kv.get("secret"), null);
      assert.deepEqual(rows, []);
      assert.deepEqual(events, [GUEST.id]);
      off();
    } finally {
      env.restore();
    }
  });
  test(`${path} existing and new subscriptions receive guest rows after a pending identity lookup`, async () => {
    const started = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    const env = await createAuthEnv(`${path}-pending`, {
      ...options,
      fetchImpl: async (url, _, base) => {
        if (url.endsWith("/me")) {
          started.resolve();
          return delayed.promise;
        }
        return url.endsWith("sign-out") ? guest(base) : owner(base);
      },
    });
    try {
      const m = env.maypop;
      await m.ready();
      const existing = [];
      const added = [];
      m.kv.subscribe("", (rows) => existing.push(rows));
      await m.kv.get("secret");
      const signingOut = m.signOut();
      await started.promise;
      assert.deepEqual(existing.at(-1), []);
      m.kv.subscribe("public", (rows) => added.push(rows));
      env.dispatch("online");
      await new Promise((resolve) => setImmediate(resolve));
      delayed.resolve(Response.json(GUEST));
      await signingOut;
      await m.kv.get("public");
      assert.deepEqual(existing.at(-1), [["public", "guest row"]]);
      assert.deepEqual(added.at(-1), [["public", "guest row"]]);
    } finally {
      env.restore();
    }
  });
  test(`${path} anonymous refresh without inline identity preserves subscribed rows and local writes`, async () => {
    const env = await createAuthEnv(`${path}-same-guest`, {
      ...options,
      fetchImpl: async (url, _, base) =>
        url.endsWith("/me")
          ? Response.json(GUEST)
          : sessionJson(base, {
              ...access,
              scopes: OWNER.scopes,
              token: "guest",
            }),
    });
    try {
      const m = env.maypop;
      await m.ready();
      const seen = [];
      m.kv.subscribe("public", (rows) => seen.push(rows));
      await m.kv.set("draft", "unsynced");
      const changed = new Promise((resolve) => m.on("sessionchange", resolve));
      env.timers.find((t) => !t.cleared && t.ms === 240000).fn();
      await changed;
      assert.deepEqual(seen, [[["public", "guest row"]]]);
      assert.equal(await m.kv.get("draft"), "unsynced");
    } finally {
      env.restore();
    }
  });
  test(`${path} transient guest identity failures keep the session usable until refresh recovers`, async () => {
    let offline = false;
    let token = "guest";
    const env = await createAuthEnv(`${path}-offline`, {
      ...options,
      fetchImpl: async (url, request, base) => {
        if (!url.endsWith("/me"))
          return sessionJson(base, { ...access, token });
        if (offline) return new Response(null, { status: 503 });
        return Response.json(
          request.headers.Authorization === "Bearer replacement"
            ? { ...GUEST, id: "guest-2" }
            : GUEST,
        );
      },
    });
    try {
      const m = env.maypop;
      await m.ready();
      const revoked = [];
      m.on("revoked", () => revoked.push(true));
      offline = true;
      env.timers.find((t) => !t.cleared && t.ms === 240000).fn();
      const retry = () => env.timers.find((t) => !t.cleared && t.ms === 15000);
      for (let i = 0; i < 100 && !retry() && !revoked.length; i++) {
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      assert.deepEqual(revoked, []);
      assert.deepEqual(m.user, GUEST);
      assert.equal(await m.kv.get("public"), "guest row");
      offline = false;
      token = "replacement";
      const changed = new Promise((resolve) => m.on("sessionchange", resolve));
      retry().fn();
      await changed;
      assert.equal(m.user.id, "guest-2");
    } finally {
      env.restore();
    }
  });
  test(`${path} failed guest identity clears the owner and rejects`, async () => {
    const env = await createAuthEnv(`${path}-fail`, {
      ...options,
      fetchImpl: async (url, _, base) =>
        url.endsWith("/me")
          ? new Response(null, { status: 403 })
          : url.endsWith("sign-out")
            ? guest(base)
            : owner(base),
    });
    try {
      await env.maypop.ready();
      await assert.rejects(env.maypop.signOut());
      assert.equal(env.maypop.user, null);
    } finally {
      env.restore();
    }
  });
  test(`${path} another tab signs out before refresh`, async () => {
    let first = true;
    const env = await createAuthEnv(`${path}-refresh`, {
      ...options,
      fetchImpl: async (url, _, base) => {
        if (url.endsWith("/me")) return Response.json(GUEST);
        if (first) {
          first = false;
          return owner(base);
        }
        return guest(base);
      },
    });
    try {
      await env.maypop.ready();
      const changed = new Promise((resolve) =>
        env.maypop.on("sessionchange", resolve),
      );
      env.timers.find((t) => !t.cleared && t.ms === 240000).fn();
      await changed;
      assert.equal(env.maypop.user.id, GUEST.id);
    } finally {
      env.restore();
    }
  });
  test(`${path} late guest identity cannot overwrite a newer init`, async () => {
    const started = Promise.withResolvers();
    const delayed = Promise.withResolvers();
    const env = await createAuthEnv(`${path}-reinit`, {
      ...options,
      fetchImpl: async (url, _, base) => {
        if (url.endsWith("/me")) {
          started.resolve();
          return delayed.promise;
        }
        return url.endsWith("sign-out") ? guest(base) : owner(base);
      },
    });
    try {
      await env.maypop.ready();
      const rejected = assert.rejects(env.maypop.signOut());
      await started.promise;
      env.dispatch(
        "message",
        initEvent(
          env,
          { postMessage() {}, close() {} },
          {
            appId: "notes",
            token: "new",
            scopes: OWNER.scopes,
            me: OWNER,
            standalone: true,
          },
        ),
      );
      delayed.resolve(Response.json(GUEST));
      await rejected;
      await new Promise((r) => setImmediate(r));
      assert.equal(env.maypop.user.id, OWNER.id);
    } finally {
      env.restore();
    }
  });
  if (path === "bridge") {
    test("queued bridge refresh cannot complete a failing sign-out", async () => {
      const env = await createAuthEnv("bridge-503", {
        ...options,
        fetchImpl: async (url, _, base) =>
          url.endsWith("sign-out")
            ? new Response(null, { status: 503 })
            : owner(base),
      });
      try {
        await env.maypop.ready();
        env.timers
          .filter((t) => !t.cleared && t.ms === 240000)
          .at(-1)
          .fn();
        await assert.rejects(env.maypop.signOut());
        assert.equal(env.maypop.user.id, OWNER.id);
      } finally {
        env.restore();
      }
    });
  } else {
    test("late direct owner refresh cannot undo sign-out", async () => {
      const delayed = Promise.withResolvers();
      let first = true;
      const env = await createAuthEnv("direct-late", {
        ...options,
        fetchImpl: async (url, _, base) => {
          if (url.endsWith("/me")) return Response.json(GUEST);
          if (url.endsWith("sign-out")) return guest(base);
          if (first) {
            first = false;
            return owner(base);
          }
          return delayed.promise;
        },
      });
      try {
        await env.maypop.ready();
        env.timers.find((t) => !t.cleared && t.ms === 240000).fn();
        await env.maypop.signOut();
        delayed.resolve(owner(env.apiBase));
        await new Promise((r) => setImmediate(r));
        assert.equal(env.maypop.user.id, GUEST.id);
      } finally {
        env.restore();
      }
    });
  }
}
