import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";

import { installStandaloneBridge } from "./standalone-bridge.mjs";

const sdkUrl = import.meta.resolve("@basilica-digital/maypop-sdk");
export const OWNER = {
  id: "owner-1",
  username: "ada",
  role: "admin",
  avatarUrl: null,
  connected: true,
  isAnonymous: false,
  scopes: "identity:read kv:read kv:write",
};

export const GUEST = {
  id: "guest-1",
  username: "Guest",
  role: "reader",
  avatarUrl: null,
  connected: true,
  isAnonymous: true,
  scopes: "identity:read kv:read",
};

export function sessionJson(
  apiBase,
  { appId, token, scopes, signInRequired, me, appUrl },
) {
  return Response.json({
    sessionId: `sess-${token}`,
    appId,
    appName: "Notes",
    apiBase,
    ...(appUrl ? { appUrl } : {}),
    context: {
      appId,
      apiBase,
      ...(appUrl ? { appUrl } : {}),
      standalone: true,
    },
    token: { token, expiresIn: 300, scopes },
    signInRequired,
    ...(me ? { me } : {}),
  });
}

export function initEvent(
  env,
  port,
  { appId, token, scopes, standalone, signInRequired, me },
) {
  return {
    source: window.parent,
    ports: [port],
    data: {
      type: "maypop:init",
      context: {
        appId,
        apiBase: env.apiBase,
        ...(standalone !== undefined ? { standalone } : {}),
      },
      token: { token, expiresIn: 300, scopes },
      ...(signInRequired !== undefined ? { signInRequired } : {}),
      ...(me ? { me } : {}),
    },
  };
}

export async function createAuthEnv(
  name,
  { topLevel, mount = "", fetchImpl, href, bridgeAppUrl },
) {
  const apiDir = await mkdtemp(join(tmpdir(), "maypop-standalone-auth-"));
  await mkdir(join(apiDir, "sdk"));
  await writeFile(
    join(apiDir, "sdk", "kv-v1.js"),
    `export function createKvEngine({dbName}) {
      const rows = new Map(dbName.endsWith("-owner-1")
        ? [["secret", "private"]]
        : [["public", "guest row"]]);
      return {
        async start() {},
        async close() {},
        async get(key) { return rows.get(key) ?? null; },
        async set(key, value) { rows.set(key, value); },
        subscribe(prefix, cb) {
          cb([...rows].filter(([key]) => key.startsWith(prefix)));
          return () => {};
        },
      };
    }`,
  );

  const listeners = new Map();
  const timers = [];
  const assignedUrls = [];
  const window = {
    addEventListener: (type, fn) => {
      const list = listeners.get(type) ?? [];
      list.push(fn);
      listeners.set(type, list);
    },
    removeEventListener: (type, fn) => {
      const list = listeners.get(type);
      const idx = list ? list.indexOf(fn) : -1;
      if (idx >= 0) list.splice(idx, 1);
    },
    postMessage: (data, origin, transfer = []) => {
      queueMicrotask(() => {
        for (const fn of [...(listeners.get("message") ?? [])]) {
          fn({ source: window, origin, data, ports: transfer });
        }
      });
    },
    __maypopMount: mount,
  };
  window.self = window;
  window.top = topLevel ? window : {};
  window.parent = topLevel ? window : { postMessage() {} };

  const realSetTimeout = globalThis.setTimeout;
  const realClearTimeout = globalThis.clearTimeout;
  const realMessageChannel = globalThis.MessageChannel;
  const openPorts = [];
  const realTimers = new Set();
  globalThis.MessageChannel = function TrackedMessageChannel() {
    const channel = new realMessageChannel();
    openPorts.push(channel.port1, channel.port2);
    return channel;
  };
  globalThis.setTimeout = (fn, ms, ...args) => {
    if (ms >= 5000) {
      const entry = { fn, ms, cleared: false };
      timers.push(entry);
      return entry;
    }
    const handle = realSetTimeout(() => {
      realTimers.delete(handle);
      fn(...args);
    }, ms);
    realTimers.add(handle);
    return handle;
  };
  globalThis.clearTimeout = (handle) => {
    if (handle && typeof handle === "object" && "cleared" in handle) {
      handle.cleared = true;
      return;
    }
    realTimers.delete(handle);
    realClearTimeout(handle);
  };

  const parsedHref = href ? new URL(href) : null;
  Object.assign(globalThis, {
    EventSource: class {
      close() {}
    },
    window,
    addEventListener: window.addEventListener,
    removeEventListener: window.removeEventListener,
    document: {
      readyState: "complete",
      addEventListener() {},
      removeEventListener() {},
      documentElement: { dataset: {}, style: {} },
    },
    location: {
      hash: parsedHref ? parsedHref.hash : "",
      pathname: parsedHref ? parsedHref.pathname : "/",
      search: parsedHref ? parsedHref.search : "",
      ...(parsedHref ? { href, origin: parsedHref.origin } : {}),
      assign: (url) => assignedUrls.push(String(url)),
    },
    fetch: (url, options) =>
      fetchImpl(String(url), options, pathToFileURL(apiDir).href),
  });
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: {},
  });

  if (bridgeAppUrl !== undefined) installStandaloneBridge(mount, bridgeAppUrl);

  const { maypop } = await import(`${sdkUrl}?standalone-auth-${name}`);
  return {
    maypop,
    dispatch: (type, event) => {
      for (const fn of [...(listeners.get(type) ?? [])]) fn(event);
    },
    timers,
    assignedUrls,
    apiBase: pathToFileURL(apiDir).href,
    restore() {
      for (const handle of realTimers) realClearTimeout(handle);
      realTimers.clear();
      for (const p of openPorts) {
        try {
          p.close();
        } catch {}
      }
      globalThis.MessageChannel = realMessageChannel;
      globalThis.setTimeout = realSetTimeout;
      globalThis.clearTimeout = realClearTimeout;
    },
  };
}
