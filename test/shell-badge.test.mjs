import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

import { badgeParts, FakeStyleSheet, fakePage } from "./fake-dom.mjs";

const BADGE_JS = await readFile(
  new URL("../dist/maypop-badge.js", import.meta.url),
  "utf8",
);
const CLEAN_HREF = "https://app.maypop.ai/app/tide-pools";
const HREF =
  "https://app.maypop.ai/app/tide-pools?from=badge&utm_source=maypop_badge&utm_medium=published_app&utm_campaign=made_with_maypop&utm_content=tide-pools";

function appPage({
  framed = false,
  nativeView,
  withBody = true,
  reducedMotion = false,
  label,
} = {}) {
  const page = fakePage({ withBody });
  page.document.currentScript = {
    dataset: { maypopBadge: HREF, maypopBadgeLabel: label },
  };
  page.visits = [];
  page.timers = [];
  page.pageshow = [];
  page.touches = {};
  const window = {
    document: page.document,
    MutationObserver: page.MutationObserver,
    CSSStyleSheet: FakeStyleSheet,
    ReactNativeWebView: nativeView,
    URL,
    location: { assign: (url) => page.visits.push(url) },
    matchMedia: (query) => ({
      matches: reducedMotion && query.includes("reduce"),
    }),
    setTimeout: (handler) => page.timers.push(handler),
    addEventListener: (type, listener) => {
      if (type === "pageshow") page.pageshow.push(listener);
      if (type !== "pageshow")
        page.touches[type] = [...(page.touches[type] ?? []), listener];
    },
  };
  window.window = window;
  window.self = window;
  window.top = framed ? {} : window;
  vm.runInNewContext(BADGE_JS, window);
  page.runTimers = () => {
    for (const handler of page.timers.splice(0)) handler();
  };
  page.touch = (type) => {
    for (const listener of page.touches[type]?.splice(0) ?? []) listener();
  };
  page.restoreFromCache = () => {
    for (const listener of page.pageshow) listener({ persisted: true });
  };
  return page;
}

function click(link, modifiers = {}) {
  const event = {
    button: 0,
    defaultPrevented: false,
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...modifiers,
    preventDefault() {
      event.defaultPrevented = true;
    },
  };
  link.click(event);
  return event;
}

test("a published app's own tab links to the same app inside Maypop without tracking in the address", () => {
  const page = appPage();
  const host = page.badge();
  assert.ok(host);
  assert.equal(host.shadowMode, "closed");
  const { link } = badgeParts(host);
  assert.equal(link.href, CLEAN_HREF);
  assert.equal(link.target, undefined);
});

test("the badge reads and announces the label its page asks for, and Made with when it names none it knows", () => {
  for (const [label, words] of [
    ["hosted_on_maypop", "Hosted on Maypop"],
    ["made_with_maypop", "Made with Maypop"],
    [undefined, "Made with Maypop"],
    ["from_a_newer_server", "Made with Maypop"],
  ]) {
    const { link } = badgeParts(appPage({ label }).badge());
    assert.equal(link.allText, words, label);
    assert.equal(link.getAttribute("aria-label"), words, label);
  }
});

test("a plain click on the badge leaves for Maypop in the same tab after the frame closes in", () => {
  const page = appPage();
  const { link, pill, frame } = badgeParts(page.badge());
  const first = click(link);
  assert.equal(first.defaultPrevented, true);
  assert.match(pill.className, /leaving/);
  assert.match(frame.className, /leaving/);
  assert.deepEqual(page.visits, []);

  click(link);
  page.runTimers();
  assert.deepEqual(page.visits, [HREF]);
});

test("a page still here after the badge's navigation was cancelled comes back on the next touch, key or scroll", () => {
  for (const type of ["pointerdown", "keydown", "wheel"]) {
    const page = appPage();
    const { link, pill, frame } = badgeParts(page.badge());
    click(link);
    page.runTimers();
    page.touch(type);
    assert.doesNotMatch(pill.className, /leaving/, type);
    assert.doesNotMatch(frame.className, /leaving/, type);

    click(link);
    page.runTimers();
    assert.deepEqual(page.visits, [HREF, HREF], type);
  }
});

test("a modified or middle click opens Maypop in the browser's own new tab with its attribution", () => {
  const page = appPage();
  const { link, frame } = badgeParts(page.badge());
  for (const modifiers of [
    { metaKey: true },
    { ctrlKey: true },
    { shiftKey: true },
  ]) {
    assert.equal(click(link, modifiers).defaultPrevented, false);
    assert.equal(link.href, HREF);
    page.runTimers();
    assert.equal(link.href, CLEAN_HREF);
  }
  link.dispatch("auxclick", { button: 1 });
  assert.equal(link.href, HREF);
  page.runTimers();
  assert.equal(link.href, CLEAN_HREF);
  assert.deepEqual(page.visits, []);
  assert.doesNotMatch(frame.className, /leaving/);
});

test("with reduced motion the badge leaves for Maypop at once", () => {
  const page = appPage({ reducedMotion: true });
  const { link, frame } = badgeParts(page.badge());
  click(link);
  assert.deepEqual(page.visits, [HREF]);
  assert.doesNotMatch(frame.className, /leaving/);
});

test("the badge comes back as it was when Back restores the page from the back-forward cache", () => {
  const page = appPage();
  const { link, pill, frame } = badgeParts(page.badge());
  click(link);
  page.runTimers();
  page.restoreFromCache();
  assert.equal(pill.className, "pill");
  assert.equal(frame.className, "frame");

  click(link);
  page.runTimers();
  assert.deepEqual(page.visits, [HREF, HREF]);
});

test("the badge draws the mark from brand/mark-tiny.svg", async () => {
  const brand = await readFile(
    new URL("../brand/mark-tiny.svg", import.meta.url),
    "utf8",
  );
  const centres = [...brand.matchAll(/cx="([^"]+)" cy="([^"]+)"/g)].map(
    ([, cx, cy]) => `${cx},${cy}`,
  );
  const { mark } = badgeParts(appPage().badge());
  assert.deepEqual(
    mark.childNodes.map(
      (dot) => `${dot.getAttribute("cx")},${dot.getAttribute("cy")}`,
    ),
    centres,
  );
});

test("the badge waits for the body when the page has none yet", () => {
  const page = appPage({ withBody: false });
  assert.equal(page.badge(), null);
  page.document.body = page.document.createElement("body");
  page.document.documentElement.append(page.document.body);
  page.document.ready();
  assert.ok(page.badge());
});

test("the page badge shows only on a top-level tab outside the native app", () => {
  assert.equal(appPage({ framed: true }).badge(), null);
  assert.equal(appPage({ nativeView: { postMessage() {} } }).badge(), null);
});

test("a removed or hidden badge comes back until the person dismisses it", () => {
  const page = appPage();
  const host = page.badge();
  const style = host.style.cssText;

  host.remove();
  page.flush();
  assert.equal(page.badge(), host);

  host.style.cssText = "display: none";
  host.hidden = true;
  page.flush();
  assert.equal(host.style.cssText, style);
  assert.equal(host.hidden, false);

  badgeParts(host).close.click();
  page.flush();
  assert.equal(page.badge(), null);
});
