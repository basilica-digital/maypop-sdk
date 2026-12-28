import { readFile } from "node:fs/promises";
import vm from "node:vm";

import { FakeStyleSheet } from "./fake-dom.mjs";

const HOST_JS = await readFile(
  new URL("../dist/host.js", import.meta.url),
  "utf8",
);
export const APP = "0b6f8d1e-3c1a-4a51-9f7e-2d4c8b0e9a11";

const inert = new Proxy(() => {}, {
  get: (_, key) => (key === Symbol.toPrimitive ? () => "" : inert),
  set: () => true,
  apply: () => inert,
  construct: () => inert,
});

function element(extra = {}) {
  return new Proxy(
    {
      hidden: false,
      textContent: "",
      children: [],
      append(c) {
        this.children.push(c);
      },
      ...extra,
    },
    { get: (t, k) => (k in t ? t[k] : inert) },
  );
}

export function shellPage({
  fetch,
  nativeView,
  config = {},
  dom,
  framed = true,
  launch,
}) {
  let statusDisplay = nativeView ? "none" : "flex";
  const status = element({
    style: {
      setProperty(name, value, priority) {
        if (name === "display" && priority === "important")
          statusDisplay = value;
      },
    },
  });
  Object.defineProperty(status, "display", { get: () => statusDisplay });
  let reloads = 0;
  const assignedUrls = [];
  const update = element({ hidden: true });
  const timers = [];
  const intervals = [];
  const listeners = [];
  const listen = (type, listener) => listeners.push({ type, listener });
  const newPort = () => ({
    onmessage: null,
    sent: [],
    postMessage(m) {
      this.sent.push(m);
    },
  });
  const port = newPort();
  const ports = [];
  const messages = [];
  const navigations = [];
  const frame = element({
    contentWindow: { postMessage: (message) => messages.push(message) },
    addEventListener() {},
  });
  Object.defineProperty(frame, "src", {
    set: (value) => navigations.push(value),
  });
  const elements = { status, app: frame, update, ...dom?.elements };
  const document = new Proxy(
    {
      getElementById: (id) => elements[id] ?? null,
      createElement: () => ({}),
      querySelector: () => null,
      querySelectorAll: () => [],
      visibilityState: "visible",
      addEventListener: listen,
      ...(dom && {
        createElement: dom.document.createElement,
        createElementNS: dom.document.createElementNS,
        documentElement: dom.document.documentElement,
        body: dom.document.body,
      }),
    },
    { get: (t, k) => (k in t ? t[k] : inert) },
  );
  const window = {
    __MAYPOP_SHELL__: {
      apiBase: "https://api.maypop.example",
      mount: "",
      maypopOrigin: "https://maypop.example",
      appId: APP,
      ...config,
    },
    MutationObserver: dom?.MutationObserver,
    CSSStyleSheet: dom && FakeStyleSheet,
    location: {
      href: "https://app.example/_maypop/shell",
      search: "",
      origin: "https://app.example",
      reload: () => reloads++,
      assign: (url) => assignedUrls.push(String(url)),
    },
    document,
    navigator: { userAgent: "test" },
    top: {},
    ReactNativeWebView: nativeView,
    matchMedia: () => ({ matches: false, addEventListener() {} }),
    addEventListener: listen,
    __maypopOfflineLaunch: launch,
    getComputedStyle: () => ({ paddingTop: "0" }),
    screen: { width: 390, height: 844 },
    innerHeight: 844,
    history: { replaceState() {} },
    setTimeout: (callback, ms) => timers.push({ callback, ms }),
    clearTimeout() {},
    setInterval: (callback, ms) => intervals.push({ callback, ms }),
    clearInterval() {},
    AbortController,
    MessageChannel: class {
      port1 = ports.length ? newPort() : port;
      port2 = {};
      constructor() {
        ports.push(this.port1);
      }
    },
    fetch,
    console: { error() {}, warn() {}, log() {} },
    URL,
    URLSearchParams,
    Response,
    Promise,
    JSON,
  };
  window.window = window;
  window.self = window;
  if (!framed) window.top = window;
  vm.runInNewContext(HOST_JS, window);
  return {
    status,
    port,
    ports,
    update,
    timers,
    intervals,
    emit(type, event = {}) {
      for (const each of listeners)
        if (each.type === type) each.listener(event);
    },
    window,
    messages,
    navigations,
    assignedUrls,
    reloads: () => reloads,
  };
}

export const settle = () => new Promise((r) => setTimeout(r, 20));

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
