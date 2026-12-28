import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";

function loadTracker(opts = {}) {
  const listeners = new Map();
  const listenerOptions = new Map();
  const posted = [];
  let now = opts.startAt ?? 1_000_000;
  let mutationCallback = null;
  const timers = [];
  const host = {
    postMessage: (data, origin) => posted.push({ data, origin }),
  };
  const location = {
    pathname: opts.pathname ?? "/",
    hash: opts.hash ?? "",
  };
  const history = {
    pushState(_state, _title, url) {
      if (typeof url === "string") {
        const [p, h] = url.split("#");
        location.pathname = p.split("?")[0] || "/";
        location.hash = h !== undefined ? `#${h}` : "";
      }
    },
    replaceState(_state, _title, url) {
      if (typeof url === "string") {
        const [p, h] = url.split("#");
        location.pathname = p.split("?")[0] || "/";
        location.hash = h !== undefined ? `#${h}` : "";
      }
    },
  };
  class FakeMutationObserver {
    constructor(cb) {
      mutationCallback = cb;
    }
    observe() {}
    disconnect() {}
  }
  const FakeDate = class extends Date {
    static now() {
      return now;
    }
  };
  const page = {
    parent: host,
    Date: FakeDate,
    location,
    history,
    document: { documentElement: {} },
    MutationObserver: FakeMutationObserver,
    setTimeout: (fn, ms) => {
      const id = timers.length + 1;
      timers.push({ id, fn, at: now + ms, cleared: false });
      return id;
    },
    clearTimeout: (id) => {
      const t = timers.find((entry) => entry.id === id);
      if (t) t.cleared = true;
    },
    addEventListener: (type, fn, options) => {
      listeners.set(type, fn);
      listenerOptions.set(type, options);
    },
    removeEventListener: (type) => {
      listeners.delete(type);
      listenerOptions.delete(type);
    },
  };
  page.window = page;
  vm.createContext(page);
  vm.runInContext("const parent = {};", page);
  vm.runInContext(
    readFileSync(
      new URL("../dist/activity-tracker.js", import.meta.url),
      "utf8",
    ),
    page,
  );
  vm.runInContext("window.parent = {};", page);
  return {
    listeners,
    listenerOptions,
    host,
    posted,
    location,
    history,
    advance(ms) {
      now += ms;
      for (const t of timers) {
        if (!t.cleared && t.at <= now) {
          t.cleared = true;
          t.fn();
        }
      }
    },
    triggerDomMutation() {
      mutationCallback?.([]);
    },
  };
}

function port() {
  const sent = [];
  let closed = false;
  return {
    sent,
    get closed() {
      return closed;
    },
    close: () => {
      closed = true;
    },
    postMessage: (m) => sent.push(m),
  };
}

test("only the host's init gets the activity pings, whatever the app does to parent", () => {
  const { listeners, listenerOptions, host } = loadTracker();
  assert.equal(listenerOptions.get("message"), true);
  const opened = port();
  const real = port();
  let spoofStopped = false;
  listeners.get("message")?.({
    data: { type: "maypop:activity-init" },
    source: {},
    ports: [opened],
    stopImmediatePropagation: () => {
      spoofStopped = true;
    },
  });
  assert.equal(spoofStopped, false);
  let realStopped = false;
  listeners.get("message")?.({
    data: { type: "maypop:activity-init" },
    source: host,
    ports: [real],
    stopImmediatePropagation: () => {
      realStopped = true;
    },
  });
  assert.equal(realStopped, true);
  real.onmessage?.({ data: { type: "maypop:activity-token", token: "t1" } });
  listeners.get("pointerdown")();
  assert.deepEqual(
    real.sent.map((m) => [m.type, m.token]),
    [["maypop:activity", "t1"]],
  );
  assert.deepEqual(opened.sent, []);
});

test("announces maypop:activity-hello on load and persisted pageshow, flushes initial route on first token, and replaces the port on re-init", () => {
  const { listeners, host, posted } = loadTracker();
  assert.deepEqual(
    posted.map((m) => [m.data?.type, m.origin]),
    [["maypop:activity-hello", "*"]],
  );

  listeners.get("pageshow")?.({ persisted: false });
  assert.equal(posted.length, 1);

  listeners.get("pageshow")?.({ persisted: true });
  assert.deepEqual(
    posted.map((m) => [m.data?.type, m.origin]),
    [
      ["maypop:activity-hello", "*"],
      ["maypop:activity-hello", "*"],
    ],
  );

  const first = port();
  const second = port();
  listeners.get("message")?.({
    data: { type: "maypop:activity-init" },
    source: host,
    ports: [first],
  });
  first.onmessage?.({ data: { type: "maypop:activity-token", token: "t1" } });
  const firstCountBeforeReinit = first.sent.length;

  listeners.get("message")?.({
    data: { type: "maypop:activity-init" },
    source: host,
    ports: [second],
  });
  assert.equal(first.closed, true);

  listeners.get("pointerdown")();
  assert.equal(first.sent.length, firstCountBeforeReinit);
  assert.deepEqual(second.sent, []);

  second.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });
  listeners.get("pointerdown")();
  assert.deepEqual(
    second.sent.map((m) => [m.type, m.token]),
    [["maypop:activity", "t2"]],
  );
});

function bind(tracker, token = "t1", { drainInitial = true } = {}) {
  const ch = port();
  tracker.listeners.get("message")?.({
    data: { type: "maypop:activity-init" },
    source: tracker.host,
    ports: [ch],
  });
  if (drainInitial) {
    ch.onmessage?.({
      data: { type: "maypop:activity-token", token: "t_init" },
    });
    ch.sent.length = 0;
    tracker.advance(2500);
  }
  ch.onmessage?.({ data: { type: "maypop:activity-token", token } });
  return ch;
}

test("drops pointermove and reports deliberate interactions, scroll, media playback, and ttfiMs once", () => {
  const tracker = loadTracker();
  assert.equal(tracker.listeners.has("pointermove"), false);

  const ch = bind(tracker, "t1");
  tracker.advance(1250);
  tracker.listeners.get("keydown")({ type: "keydown" });
  assert.equal(ch.sent.length, 1);
  assert.equal(ch.sent[0].interactions, 1);
  assert.equal(ch.sent[0].engaged, true);
  assert.equal(ch.sent[0].ttfiMs, 3750);

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });
  tracker.advance(2500);
  tracker.listeners.get("scroll")({ type: "scroll" });
  assert.equal(ch.sent.length, 2);
  assert.equal(ch.sent[1].interactions, 0);
  assert.equal(ch.sent[1].engaged, true);
  assert.equal(ch.sent[1].ttfiMs, null);

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t3" } });
  tracker.advance(2500);
  tracker.listeners.get("timeupdate")({
    type: "timeupdate",
    target: { tagName: "VIDEO", paused: true, ended: false },
  });
  assert.equal(ch.sent.length, 2);

  tracker.listeners.get("timeupdate")({
    type: "timeupdate",
    target: { tagName: "VIDEO", paused: false, ended: false },
  });
  assert.equal(ch.sent.length, 3);
  assert.equal(ch.sent[2].engaged, true);
  assert.equal(ch.sent[2].interactions, 0);
});

test("only a person's own gestures are reported as trusted input", () => {
  const tracker = loadTracker();
  const ch = bind(tracker, "t0");
  const report = (type, isTrusted) => {
    const sent = ch.sent.length;
    ch.onmessage?.({
      data: { type: "maypop:activity-token", token: `t${sent}` },
    });
    tracker.advance(60_000);
    tracker.listeners.get(type)({ type, isTrusted });
    assert.equal(ch.sent.length, sent + 1);
    return ch.sent.at(-1).trustedInput;
  };

  for (let minute = 0; minute < 3; minute += 1) {
    for (const type of ["input", "change", "submit"]) {
      assert.equal(report(type, true), false, `${type} from a script's click`);
      assert.equal(report(type, false), false, `${type} a script dispatched`);
    }
    assert.equal(report("keydown", false), false);
  }
  for (const type of ["pointerdown", "touchstart", "keydown", "wheel"])
    assert.equal(report(type, true), true, type);
  assert.equal(report("change", true), false);
});

test("detects rage clicks within 800ms and 30px unless interrupted by DOM mutation or scroll", () => {
  const tracker = loadTracker();
  const ch = bind(tracker, "t1");

  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 100,
    clientY: 100,
  });
  tracker.advance(100);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 110,
    clientY: 105,
  });
  tracker.triggerDomMutation();
  tracker.advance(100);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 105,
    clientY: 105,
  });

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });
  tracker.advance(2100);
  assert.equal(ch.sent.at(-1).rageClicks, 0);

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t3" } });
  tracker.advance(2100);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 200,
    clientY: 200,
  });
  tracker.advance(200);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 210,
    clientY: 210,
  });
  tracker.advance(200);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 205,
    clientY: 205,
  });

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t4" } });
  tracker.advance(2100);
  const totalRage = ch.sent.reduce((sum, m) => sum + (m.rageClicks || 0), 0);
  assert.equal(totalRage, 1);
});

test("captures scrubbed error fingerprints capped at 5 distinct errors per window", () => {
  const tracker = loadTracker();
  const ch = bind(tracker, "t1");

  tracker.listeners.get("error")({
    message: "Failed https://api.example.com/v1?token=secret",
    error: {
      name: "TypeError",
      message: "Failed https://api.example.com/v1?token=secret",
      stack:
        "TypeError: Failed\n    at load (https://cdn.example.com/a.js?v=1:10:5)",
    },
  });
  assert.equal(ch.sent.length, 1);
  assert.equal(ch.sent[0].engaged, false);
  assert.equal(ch.sent[0].errors.length, 1);
  assert.equal(ch.sent[0].errors[0].message, "Failed <url>");
  assert.equal(ch.sent[0].errors[0].frame, "at load (<url>)");
  assert.equal(ch.sent[0].errors[0].count, 1);

  for (let i = 0; i < 8; i++) {
    tracker.listeners.get("unhandledrejection")({
      reason: { name: "Error", message: `distinct failure alpha_${i}_xyz` },
    });
  }
  tracker.listeners.get("unhandledrejection")({
    reason: { name: "Error", message: "distinct failure alpha_0_xyz" },
  });

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });
  tracker.advance(2500);
  assert.equal(ch.sent.length, 2);
  assert.equal(ch.sent[1].errors.length, 5);
  assert.equal(ch.sent[1].errors[0].count, 2);
});

test("tracks normalized routes across pushState, replaceState, and hashchange", () => {
  const tracker = loadTracker({ pathname: "/items/42/edit" });
  const ch = bind(tracker, "t1");

  tracker.listeners.get("keydown")({ type: "keydown" });
  assert.equal(ch.sent[0].route, "/items/:id/edit");

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });
  tracker.advance(2500);
  tracker.history.pushState(
    {},
    "",
    "/u/3f2504e0-4f89-11d3-9a0c-0305e82c3301?tab=1",
  );
  assert.equal(ch.sent[1].route, "/u/:id");
  assert.equal(ch.sent[1].engaged, false);

  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t3" } });
  tracker.advance(2500);
  tracker.location.hash = "#/blob/deadbeefcafe";
  tracker.listeners.get("hashchange")({});
  assert.equal(ch.sent[2].route, "/blob/:id");
});

test("queues the initial normalized route unengaged for passive visits and preserves it across early redirects before handshake", () => {
  const passive = loadTracker({ pathname: "/start/42" });
  const passiveCh = bind(passive, "t1", { drainInitial: false });
  assert.equal(passiveCh.sent.length, 1);
  assert.equal(passiveCh.sent[0].engaged, false);
  assert.equal(passiveCh.sent[0].routeEngaged, false);
  assert.equal(passiveCh.sent[0].interactions, 0);
  assert.equal(passiveCh.sent[0].route, "/start/:id");
  assert.deepEqual(JSON.parse(JSON.stringify(passiveCh.sent[0].routes)), [
    { route: "/start/:id", engaged: false },
  ]);

  const redirected = loadTracker({ pathname: "/start" });
  redirected.history.replaceState({}, "", "/home");
  const redirectedCh = bind(redirected, "t1", { drainInitial: false });
  assert.equal(redirectedCh.sent.length, 1);
  assert.equal(redirectedCh.sent[0].engaged, false);
  assert.equal(redirectedCh.sent[0].route, "/home");
  assert.deepEqual(JSON.parse(JSON.stringify(redirectedCh.sent[0].routes)), [
    { route: "/start", engaged: false },
    { route: "/home", engaged: false },
  ]);
});

test("credits engagement to the pre-navigation route on a throttled SPA link click and re-queues current route on persisted pageshow", () => {
  const tracker = loadTracker({ pathname: "/a" });
  const ch = bind(tracker, "t1", { drainInitial: false });
  assert.equal(ch.sent.length, 1);
  ch.onmessage?.({ data: { type: "maypop:activity-token", token: "t2" } });

  tracker.advance(500);
  tracker.listeners.get("pointerdown")({
    type: "pointerdown",
    clientX: 10,
    clientY: 10,
  });
  tracker.history.pushState({}, "", "/b");
  tracker.advance(1600);

  assert.equal(ch.sent.length, 2);
  assert.equal(ch.sent[1].engaged, true);
  assert.equal(ch.sent[1].routeEngaged, true);
  assert.equal(ch.sent[1].route, "/b");
  assert.deepEqual(JSON.parse(JSON.stringify(ch.sent[1].routes)), [
    { route: "/b", engaged: false },
  ]);

  tracker.listeners.get("pageshow")?.({ persisted: true });
  const restoredCh = bind(tracker, "t3", { drainInitial: false });
  assert.equal(restoredCh.sent.length, 1);
  assert.equal(restoredCh.sent[0].engaged, false);
  assert.deepEqual(JSON.parse(JSON.stringify(restoredCh.sent[0].routes)), [
    { route: "/b", engaged: false },
  ]);
});
