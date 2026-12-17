import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";

import { FakeStyleSheet, fakePage } from "./fake-dom.mjs";

const NOTICE_JS = await readFile(
  new URL("../dist/ai-limit-notice.js", import.meta.url),
  "utf8",
);
const APP = { maypopUrl: "https://maypop.example/app/tide-pools", appId: "a1" };

function appPage({ language = "en-US" } = {}) {
  const page = fakePage();
  const window = {
    document: page.document,
    CSSStyleSheet: FakeStyleSheet,
    URL,
    navigator: { language },
    location: {
      origin: "https://tide-pools.maypop.dev",
      pathname: "/board",
      search: "?code=secret",
    },
  };
  window.window = window;
  const show = vm.runInNewContext(NOTICE_JS, window);
  const hosts = () =>
    page.document.documentElement.childNodes.filter(
      (node) => node.tagName === "maypop-ai-limit",
    );
  const part = (tag) => hosts()[0].shadow.find((node) => node.tagName === tag);
  return { show, hosts, part };
}

test("the notice links to billing in a tab that cannot reach the app", () => {
  const page = appPage();
  page.show(APP);
  const link = page.part("a");
  const url = new URL(link.href);
  assert.equal(url.origin + url.pathname, "https://maypop.example/settings");
  assert.deepEqual(Object.fromEntries(url.searchParams), {
    tab: "billing",
    source: "app_credit_limit",
    app_id: "a1",
    return_to: "https://tide-pools.maypop.dev/board",
  });
  assert.deepEqual([link.target, link.rel], ["_blank", "noopener"]);
  assert.equal(page.hosts()[0].shadowMode, "closed");
});

test("a dismissed notice stays away until the next page load", () => {
  const page = appPage();
  page.show(APP);
  page.show(APP);
  assert.equal(page.hosts().length, 1);
  page.part("button").click();
  page.show(APP);
  assert.equal(page.hosts().length, 0);
});

test("the notice speaks the visitor's language and falls back to English", () => {
  const copy = (language) => {
    const page = appPage({ language });
    page.show(APP);
    return page.part("a").textContent;
  };
  const [english, spanish, portuguese] = ["en", "es-MX", "pt-BR"].map(copy);
  assert.equal(new Set([english, spanish, portuguese]).size, 3);
  assert.equal(copy("fr-FR"), english);
});

test("an unusable Maypop address shows nothing", () => {
  for (const maypopUrl of ["javascript:alert(1)", "", undefined]) {
    const page = appPage();
    page.show({ maypopUrl, appId: "a1" });
    assert.equal(page.hosts().length, 0);
  }
});
