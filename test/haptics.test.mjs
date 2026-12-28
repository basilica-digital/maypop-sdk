import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

const listeners = new Map();
const window = { addEventListener: (type, fn) => listeners.set(type, fn) };
window.parent = window;
let clock = 0;
const pulses = [];
const sent = [];
const recordPulse = (pulse) => {
  pulses.push(pulse);
  return true;
};
const browser = (value) =>
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value,
  });
browser({ vibrate: recordPulse });
Object.assign(globalThis, {
  window,
  document: {
    addEventListener() {},
    documentElement: { dataset: {}, style: {} },
    visibilityState: "visible",
  },
  location: { hash: "" },
});
performance.now = () => clock;
const realSetTimeout = globalThis.setTimeout;
globalThis.setTimeout = (fn, ms, ...args) => {
  const timer = realSetTimeout(fn, ms, ...args);
  timer.unref?.();
  return timer;
};
globalThis.fetch = async () =>
  new Response(JSON.stringify({ id: "viewer", username: "viewer" }));
const { maypop } = await import("@basilica-digital/maypop-sdk");
const { haptics } = maypop;

function open(host = {}, port = {}) {
  listeners.get("message")({
    data: {
      type: "maypop:init",
      context: { appId: "app", apiBase: "http://api.test", ...host },
      token: { token: "token", expiresIn: 3600, scopes: "identity:read" },
    },
    source: window,
    ports: [
      {
        postMessage(message) {
          if (message.type === "maypop:haptics") sent.push(message.haptic);
        },
        start() {},
        close() {},
        ...port,
      },
    ],
  });
}

const EVERY_CALL = [
  () => haptics.impact(),
  () => haptics.impact("light"),
  () => haptics.impact("medium"),
  () => haptics.impact("heavy"),
  () => haptics.impact("rigid"),
  () => haptics.impact("soft"),
  () => haptics.selection(),
  () => haptics.notification("success"),
  () => haptics.notification("warning"),
  () => haptics.notification("error"),
];

function playAll(calls = EVERY_CALL) {
  for (const call of calls) {
    clock += 1000;
    assert.equal(call(), undefined);
  }
  return { pulses: pulses.splice(0), sent: sent.splice(0) };
}

beforeEach(() => browser({ vibrate: recordPulse }));

test("a haptic before the host connects does nothing and does not throw", () => {
  assert.deepEqual(playAll(), { pulses: [], sent: [] });
});

test("inside the native app haptics go to the host and never vibrate too", () => {
  open({ nativeHaptics: true });
  assert.deepEqual(playAll(), {
    pulses: [],
    sent: [
      "impact-medium",
      "impact-light",
      "impact-medium",
      "impact-heavy",
      "impact-rigid",
      "impact-soft",
      "selection",
      "notification-success",
      "notification-warning",
      "notification-error",
    ],
  });
});

test("in a browser each haptic is a vibration, with a pattern per outcome", () => {
  open();
  const { pulses: played, sent: posted } = playAll();
  assert.deepEqual(posted, []);
  assert.equal(played.length, EVERY_CALL.length);
  assert.deepEqual(played[0], played[2]);
  const outcomes = played.slice(-3);
  assert.ok(outcomes.every(Array.isArray));
  assert.equal(new Set(outcomes.map(String)).size, 3);
});

test("values outside the contract neither play nor throw", () => {
  const unknown = ["huge", "__proto__", "", null, 1, {}, Symbol("x")];
  const calls = [
    () => haptics.notification(),
    ...unknown.flatMap((value) => [
      () => haptics.impact(value),
      () => haptics.notification(value),
    ]),
  ];
  for (const host of [{}, { nativeHaptics: true }]) {
    open(host);
    assert.deepEqual(playAll(calls), { pulses: [], sent: [] });
  }
});

test("a browser that cannot or will not vibrate is left alone", () => {
  open();
  const refuse = () => {
    throw new Error("refused");
  };
  for (const host of [{}, { vibrate: () => false }, { vibrate: refuse }]) {
    browser(host);
    playAll();
  }
  browser({
    vibrate: recordPulse,
    userActivation: { hasBeenActive: false },
  });
  assert.deepEqual(playAll().pulses, []);
});

test("a host that closed its port does not break the app", () => {
  open(
    { nativeHaptics: true },
    {
      postMessage(message) {
        if (message.type === "maypop:haptics") throw new Error("closed");
      },
    },
  );
  assert.deepEqual(playAll(), { pulses: [], sent: [] });
});

test("a tight loop in a browser leaves a pause after every vibration", () => {
  open();
  for (const call of EVERY_CALL) {
    clock += 1000;
    const starts = [];
    for (let ms = 0; ms < 1000; ms++) {
      call();
      for (const pulse of pulses.splice(0)) starts.push({ ms, pulse });
      clock += 1;
    }
    const [first, second] = starts;
    const vibratesFor = [first.pulse].flat().reduce((a, b) => a + b, 0);
    assert.ok(second.ms - (first.ms + vibratesFor) >= 50);
  }
});
