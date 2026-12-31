// @ts-nocheck -- The shell host is compiled as an isolated browser script.
/**
 * Maypop apps-origin mini-host shell.
 *
 * Trusted control plane on `{appId}.<apps host>/_maypop/shell`.
 * Holds short-lived access tokens in memory and runs the MessagePort
 * handshake (`maypop:init` / refresh / token / revoked). The long-lived
 * refresh credential is an HttpOnly cookie (`maypop_rt`, Path=/_maypop) so:
 *   - full page reload restores the session
 *   - untrusted app JS at `/` cannot read it (path + HttpOnly)
 */
import { mountMaypopBadge } from "./shell-badge";
import { offerInstall } from "./shell-install";
import {
  initFor,
  parseSavedLaunch,
  shellStateAfter,
  viewerMatchingScopes,
} from "./shell-launch";
import { fitAppFrame } from "./shell-layout";
import { shellConnectsMcp } from "./shell-mcp-connect";
import { shellOpensApps } from "./shell-open-app";
import { answerPermissionRequests } from "./shell-permission-card";
import { shellAsksForApp } from "./shell-permissions";
import { refusePurchase } from "./shell-purchases";
import { shellShares } from "./shell-share";
import { maypopAppUrl, shellSignedOut } from "./shell-signed-out";
import { watchForAppUpdates } from "./shell-update-check";
import { updateGate } from "./shell-update-gate";

(() => {
  const cfg = window.__MAYPOP_SHELL__;
  if (!cfg?.apiBase) {
    console.error("[maypop:shell] missing __MAYPOP_SHELL__ config");
    return;
  }

  // Subdomain hosts: ""; path mounts: "/__app/{label}" (no trailing slash).
  const mount =
    typeof cfg.mount === "string" ? cfg.mount.replace(/\/$/, "") : "";
  /** Absolute path under this app mount (`p` must start with `/`). */
  function appPath(p) {
    return mount + p;
  }

  /** Iframe document URL: `v` is the CDN cache token for the live cid. */
  function iframeSrcForRevision(cid) {
    if (cid) {
      return appPath(`/?v=${encodeURIComponent(cid)}&shell=1`);
    }
    return appPath("/?shell=1");
  }

  // INTENT(links an app builds on its slug host open it there by its fragment): a slug or custom domain is the clean address of a public app, while a host named by the app id is not one to hand out. Inside the Maypop phone app the address to hand out is Maypop's own.
  function surfaceAppUrl() {
    let origin = null;
    try {
      origin = new URL(location.origin);
    } catch {
      return null;
    }
    const label = mount
      ? mount.split("/").pop()
      : origin.hostname.split(".")[0];
    if (typeof cfg.appId !== "string") return null;
    const named = label.toLowerCase() !== cfg.appId.toLowerCase();
    if (window.ReactNativeWebView) {
      return maypopAppUrl(cfg.maypopOrigin, named ? label : cfg.appId);
    }
    return named ? `${origin.origin}${mount}/` : null;
  }

  const statusEl = document.getElementById("status");
  const frame = document.getElementById("app");
  const frameHost = document.getElementById("frame-host");
  const installEl = document.getElementById("install");
  const installBtn = document.getElementById("install-btn");
  const installDismiss = document.getElementById("install-dismiss");

  function setStatus(msg) {
    if (!statusEl) return;
    const text = msg || "";
    statusEl.textContent = text;
    // Empty text still paints an inset:0 overlay (z-index above the iframe);
    // hide the node so "Opening…" can't stick over a loaded app forever.
    statusEl.hidden = !text;
  }

  /**
   * No session to open the app with. On the web this links to the app's
   * page in Maypop, the place that runs it; the native app view handles a
   * refused session itself (`shell-signed-out.ts`).
   */
  function showSignedOut(expired) {
    if (!statusEl) return;
    const view = shellSignedOut({
      native: !!window.ReactNativeWebView,
      expired,
      appUrl: maypopAppUrl(cfg.maypopOrigin, cfg.appId),
    });
    if (!view) return;
    setStatus(view.message);
    if (!view.open) return;
    const link = document.createElement("a");
    link.href = view.open.href;
    link.target = "_top";
    link.textContent = view.open.label;
    statusEl.append(link);
  }

  let launch = null;
  let state = { status: "opening" };
  const gate = updateGate(() => state.status === "offline");
  window.__maypopWhenSaved = gate.whenSaved;

  // INTENT(a renewal that never answers does not stop the next one): every renewal is shared, so a hung one would hold up all that follow.
  async function withAccessDeadline(ask) {
    if (!launch && state.status === "opening") return ask();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ACCESS_DEADLINE_MS);
    try {
      return await ask(controller.signal);
    } finally {
      clearTimeout(timer);
    }
  }

  function accessFromCookie() {
    return withAccessDeadline(requestAccess);
  }

  function accessAsGuest() {
    return withAccessDeadline(requestGuestAccess);
  }

  /**
   * Cookie → short-lived access token + init context.
   * @returns {{ kind: 'ok', session: object } | { kind: 'revoked' } | { kind: 'transient' }}
   */
  async function requestAccess(signal) {
    let res: Response;
    try {
      res = await fetch(appPath("/_maypop/session/access"), {
        method: "POST",
        credentials: "same-origin",
        ...(signal ? { signal } : {}),
      });
    } catch {
      return { kind: "transient" };
    }
    if (res.ok) {
      try {
        const data = await res.json();
        return {
          kind: "ok",
          session: {
            sessionId: data.sessionId,
            token: data.token,
            expiresIn: data.expiresIn,
            scopes: data.scopes,
            appId: data.appId,
            appName: data.appName,
            previewMode: data.previewMode,
            me: data.me,
          },
        };
      } catch {
        return { kind: "transient" };
      }
    }
    if (res.status >= 400 && res.status < 500) return { kind: "revoked" };
    return { kind: "transient" };
  }

  async function requestGuestAccess(signal) {
    let res: Response;
    try {
      res = await fetch(appPath("/_maypop/guest-session"), {
        method: "POST",
        credentials: "same-origin",
        ...(signal ? { signal } : {}),
      });
    } catch {
      return { kind: "transient" };
    }
    if (res.ok) {
      try {
        const data = await res.json();
        return {
          kind: "ok",
          session: {
            sessionId: data.sessionId,
            token: data.token?.token,
            expiresIn: data.token?.expiresIn,
            scopes: data.token?.scopes,
            appId: data.appId ?? data.context?.appId,
            appName: data.appName,
            previewMode: data.previewMode,
            signInRequired: data.signInRequired === true,
            source: "guest",
          },
        };
      } catch {
        return { kind: "transient" };
      }
    }
    if (res.status >= 400 && res.status < 500) return { kind: "revoked" };
    return { kind: "transient" };
  }

  // ── handshake (mirrors frontend use-maypop-app-session) ─────────────────

  const INIT_FAST_MS = 300;
  const INIT_SLOW_MS = 1000;
  const INIT_FAST_ATTEMPTS = 20;
  const INIT_DEADLINE_MS = 30_000;
  const INIT_KEEPALIVE_MS = 5000;
  const TRANSIENT_REFRESH_RETRY_MS = 15_000;
  const SAVED_ACCESS_BUDGET_MS = 250;
  const SAVED_REVISION_BUDGET_MS = 3000;
  const ACCESS_DEADLINE_MS = 30_000;

  const THEME_BG = { light: "#f6f3f0", dark: "#08090b" };

  function osTheme() {
    return window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  /** Keep browser title bar / status bar / color-scheme in sync with OS. */
  function applyChromeTheme(theme) {
    const t = theme === "dark" ? "dark" : "light";
    const bg = THEME_BG[t];
    const root = document.documentElement;
    root.style.colorScheme = t;
    root.style.backgroundColor = bg;
    // Dual media theme-color metas already track OS; keep contents in sync
    // for browsers that ignore media on theme-color.
    for (const meta of document.querySelectorAll('meta[name="theme-color"]')) {
      const media = meta.getAttribute("media");
      if (
        !media ||
        (t === "dark" && media.includes("dark")) ||
        (t === "light" && media.includes("light"))
      ) {
        meta.setAttribute("content", bg);
      }
    }
    const apple = document.querySelector(
      'meta[name="apple-mobile-web-app-status-bar-style"]',
    );
    // Match main Maypop PWA + shell.html boot script: solid dark bar.
    if (apple) {
      apple.setAttribute("content", t === "dark" ? "black" : "default");
    }
  }

  function postLanguage() {
    frame?.contentWindow?.postMessage(
      {
        type: "maypop:language",
        language: window.__maypopLanguage ?? globalThis.navigator?.language,
      },
      window.location.origin,
    );
  }
  window.__maypopSetLanguage = (language) => {
    window.__maypopLanguage = language;
    postLanguage();
  };
  window.addEventListener("languagechange", postLanguage);

  function postTheme() {
    const theme = osTheme();
    applyChromeTheme(theme);
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage(
        { type: "maypop:theme", theme },
        window.location.origin,
      );
    } catch {
      /* ignore */
    }
  }

  // Follow OS light/dark changes live (title bar + iframe).
  try {
    window
      .matchMedia("(prefers-color-scheme: dark)")
      .addEventListener("change", postTheme);
  } catch {
    /* older Safari */
  }
  applyChromeTheme(osTheme());

  const openApp = shellOpensApps(window);
  const connectMcp = shellConnectsMcp(window);

  let port = null;
  let offeredPort = null;
  // Single proactive-refresh handle for this handshake — cleared before
  // each new maypop:ready so iframe reloads don't stack orphaned loops.
  let refreshTimer = null;

  function startHandshake(appId) {
    let attempt = 0;
    let startedAt = Date.now();
    let timer = null;

    // One id. The two legacy names an app reads — `maypop.app.publicationId`
    // and `.templateId` — are produced by the SDK's own getter in `v1.js`,
    // filled from `appId`; they never came from this message. The web host
    // stopped sending them here and every app kept working, which is the
    // evidence that nothing on the supported path reads the raw context.
    const maypopUrl = maypopAppUrl(cfg.maypopOrigin, cfg.appId);
    const appUrl = surfaceAppUrl() ?? maypopUrl;
    const context = {
      appId,
      apiBase: cfg.apiBase,
      ...(appUrl ? { appUrl } : {}),
      ...(window.ReactNativeWebView ? { nativeHaptics: true } : {}),
    };

    function openSignIn() {
      if (
        state.session?.source !== "guest" ||
        window.ReactNativeWebView ||
        !maypopUrl
      ) {
        return;
      }
      try {
        window.location.assign(maypopUrl);
      } catch {}
    }

    function tellNative(type, details = {}) {
      try {
        window.ReactNativeWebView?.postMessage(
          JSON.stringify({ ...details, type }),
        );
      } catch {
        return;
      }
    }

    function kvReported(status) {
      gate.reported(status);
      const { previewMode } = state.session ?? state.launch ?? {};
      if (previewMode !== "template_sandbox")
        tellNative("kv-status", { status });
    }

    const share = shellShares(window, (message) => {
      for (const target of new Set([port, offeredPort])) {
        try {
          target?.postMessage(message);
        } catch {}
      }
    });

    function postInit() {
      if (state.status === "revoked" || !frame?.contentWindow) return;
      const channel = new MessageChannel();
      offeredPort = channel.port1;
      try {
        postLanguage();
        frame.contentWindow.postMessage(
          {
            type: "maypop:init",
            context,
            ...initFor(state),
          },
          window.location.origin,
          [channel.port2],
        );
        postTheme();
      } catch (err) {
        console.warn("[maypop:shell] postMessage failed", err);
        return;
      }

      channel.port1.onmessage = (ev) => {
        const data = ev.data;
        if (!data || typeof data !== "object") return;
        if (data.type === "maypop:ready") {
          if (port && port !== channel.port1) {
            try {
              port.close();
            } catch {
              /* ignore */
            }
          }
          port = channel.port1;
          setStatus("");
          gate.sdkReady();
          serveRefreshes(port);
          return;
        }
        if (data.type === "maypop:kv-status") {
          kvReported(data.status);
          return;
        }
        if (data.type === "maypop:refresh") {
          void renewAccess(channel.port1);
          return;
        }
        if (data.type === "maypop:sign-in") {
          openSignIn();
          return;
        }
        if (data.type === "maypop:ai-limit") {
          tellNative("ai-limit");
          return;
        }
        if (data.type === "maypop:topic-follow") {
          tellNative("topic-follow", data);
          return;
        }
        if (data.type === "maypop:haptics") {
          tellNative("haptics", { haptic: data.haptic });
          return;
        }
        if (data.type === "maypop:open-app") openApp(channel.port1, data);
        if (data.type === "maypop:share") share(data);
        if (data.type === "maypop:mcp-connect") connectMcp(channel.port1, data);
      };
    }

    function schedule() {
      const elapsed = Date.now() - startedAt;
      let delay: number;
      if (attempt < INIT_FAST_ATTEMPTS) delay = INIT_FAST_MS;
      else if (elapsed < INIT_DEADLINE_MS) delay = INIT_SLOW_MS;
      else delay = INIT_KEEPALIVE_MS;
      timer = setTimeout(() => {
        attempt += 1;
        postInit();
        schedule();
      }, delay);
    }

    window.addEventListener("message", (ev) => {
      if (ev.source !== frame?.contentWindow) return;
      if (ev.data?.type === "maypop:hello") {
        gate.documentOpened();
        attempt = 0;
        startedAt = Date.now();
        if (timer) clearTimeout(timer);
        postInit();
        schedule();
      }
    });

    frame.addEventListener("load", () => {
      attempt = 0;
      startedAt = Date.now();
      if (timer) clearTimeout(timer);
      postInit();
      schedule();
      // Static apps (no window.maypop) never send maypop:ready — don't leave
      // "Opening…" over a painted iframe. SDK apps clear earlier on ready.
      setStatus("");
    });

    function serveRefreshes(port) {
      port.onmessage = (ev) => {
        if (ev.data?.type === "maypop:refresh") {
          void renewAccess(port);
          return;
        }
        if (ev.data?.type === "maypop:kv-status") {
          kvReported(ev.data.status);
          return;
        }
        if (ev.data?.type === "maypop:sign-in") {
          openSignIn();
          return;
        }
        if (ev.data?.type === "maypop:ai-limit") {
          tellNative("ai-limit");
          return;
        }
        if (ev.data?.type === "maypop:topic-follow") {
          tellNative("topic-follow", ev.data);
          return;
        }
        if (ev.data?.type === "maypop:haptics") {
          tellNative("haptics", { haptic: ev.data.haptic });
          return;
        }
        if (refusePurchase(ev.data, port, !!window.ReactNativeWebView)) return;
        if (ev.data?.type === "maypop:open-app") openApp(port, ev.data);
        if (ev.data?.type === "maypop:share") share(ev.data);
        if (ev.data?.type === "maypop:mcp-connect") connectMcp(port, ev.data);
      };
      scheduleRefresh();
    }

    postInit();
    schedule();
  }

  function scheduleRefresh(delayMs) {
    clearTimeout(refreshTimer);
    if (state.status !== "online" || !port) return;
    const ms = delayMs ?? Math.max((state.session.expiresIn - 60) * 1000, 5000);
    refreshTimer = setTimeout(async () => {
      const outcome = await renewAccess(port);
      if (outcome === "revoked") return;
      scheduleRefresh(
        outcome === "transient" ? TRANSIENT_REFRESH_RETRY_MS : undefined,
      );
    }, ms);
  }

  function tellApp(ports, message) {
    for (const target of new Set([...ports, port, offeredPort])) {
      try {
        target?.postMessage(message);
      } catch {
        /* closed */
      }
    }
  }

  let renewal = null;
  const askingPorts = new Set();

  // INTENT(simultaneous reconnect triggers send one access request): the app, the timer and the network can all ask at once.
  function renewAccess(asking) {
    if (state.status === "revoked") return Promise.resolve("revoked");
    if (asking) askingPorts.add(asking);
    if (!renewal) {
      answerWith(
        state.session?.source === "guest"
          ? accessAsGuest()
          : accessFromCookie(),
      );
    }
    return renewal;
  }

  window.__maypopRenewSession = () =>
    (renewal ?? Promise.resolve()).then(() => renewAccess());

  function answerWith(access) {
    renewal = access.then((answer) => {
      renewal = null;
      return settleAccess(answer);
    });
  }

  function settleAccess(answer) {
    const before = state;
    state = shellStateAfter(before, answer, launch);
    if (state.status !== before.status) {
      console.log(`[maypop:shell] ${before.status} -> ${state.status}`);
    }
    const ports = [...askingPorts];
    askingPorts.clear();
    if (state.status === "revoked") {
      tellApp(ports, { type: "maypop:revoked" });
      showSignedOut(before.status !== "opening");
      return "revoked";
    }
    if (answer.kind !== "ok") return answer.kind;
    const { session } = state;
    tellApp(ports, {
      type: "maypop:token",
      token: session.token,
      expiresIn: session.expiresIn,
      scopes: session.scopes,
      previewMode: session.previewMode,
      ...viewerMatchingScopes(session),
      ...(session.source === "guest"
        ? { signInRequired: session.signInRequired }
        : {}),
    });
    if (before.status === "offline") {
      scheduleRefresh();
      gate.whenSaved(checkForAppUpdate);
    }
    return answer.kind;
  }

  function reconnectWhenPossible() {
    const reconnect = () => {
      if (state.status === "offline") void renewAccess();
    };
    window.addEventListener("online", reconnect);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") reconnect();
    });
    const retry = setInterval(() => {
      if (state.status === "offline") reconnect();
      else clearInterval(retry);
    }, TRANSIENT_REFRESH_RETRY_MS);
  }

  const { startUpdateCheck, loadedRevision, checkForAppUpdate } =
    watchForAppUpdates({
      appPath,
      frame,
      iframeSrcForRevision,
      whenSaved: gate.whenSaved,
    });
  const install = offerInstall({ installEl, installBtn, installDismiss });
  if (cfg.showBadge === true) {
    mountMaypopBadge(window, {
      href: cfg.badgeUrl,
      label: cfg.badgeLabel,
      zIndex: 2,
      yieldTo: [installEl, document.getElementById("update")],
    });
  }
  const standalone = install.standalone;
  fitAppFrame(frameHost);
  // As a tab's top window the shell is the page that asks before the app
  // reaches the browser's prompt (`shell-permissions.ts`).
  if (shellAsksForApp(window)) answerPermissionRequests({ frame, mount });

  // ── boot ────────────────────────────────────────────────────────────────

  async function initialAccess() {
    const hasNativeBridge = () =>
      Boolean(window.__maypopNativeSession) ||
      typeof window.__maypopSession === "function";
    const awaitingBridge =
      !launch && window.ReactNativeWebView && !hasNativeBridge();
    const result = await accessFromCookie();
    if (result.kind !== "revoked") return result;
    if (!awaitingBridge) {
      return window.ReactNativeWebView ? result : accessAsGuest();
    }

    for (let attempt = 0; attempt < 100 && !hasNativeBridge(); attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return hasNativeBridge()
      ? accessFromCookie()
      : { kind: "native-bridge-timeout" };
  }

  function showShellReload() {
    if (!statusEl) return;
    statusEl.style.setProperty("display", "flex", "important");
    statusEl.style.background = "var(--shell-bg)";
    const link = document.createElement("a");
    link.href = window.location.href;
    link.textContent = "Refresh";
    link.onclick = (event) => {
      event.preventDefault();
      window.location.reload();
    };
    statusEl.append(link);
  }

  function withinSavedBudget(work, ms, fallback) {
    if (!launch) return work;
    return Promise.race([
      work,
      new Promise((resolve) => {
        setTimeout(() => resolve(fallback), ms);
      }),
    ]);
  }

  async function liveRevision() {
    try {
      const res = await fetch(appPath("/_maypop/revision"), {
        cache: "no-store",
      });
      if (res.ok && res.headers.get("content-type")?.includes("json")) {
        const data = await res.json();
        if (typeof data.contentCid === "string" && data.contentCid) {
          return data.contentCid;
        }
      }
    } catch {
      // Bare `/?shell=1` is origin no-store when apps CDN is on.
    }
    return null;
  }

  async function boot() {
    setStatus("Opening…");
    launch = parseSavedLaunch(window.__maypopOfflineLaunch, cfg.appId);
    if (!launch) delete window.__maypopOfflineLaunch;

    const access = initialAccess();
    const late = { kind: "transient" };
    const result = await withinSavedBudget(
      access,
      SAVED_ACCESS_BUDGET_MS,
      late,
    );
    settleAccess(result);
    if (state.status === "revoked") return;
    if (state.status === "opening") {
      setStatus("Could not open app. Check your connection and reload.");
      if (result.kind === "native-bridge-timeout") showShellReload();
      return;
    }
    if (result === late) answerWith(access);
    if (state.status === "offline") reconnectWhenPossible();
    const { appId, appName } = state.session ?? state.launch;
    if (appName) document.title = appName;

    const bootCid =
      state.status === "offline"
        ? launch.contentCid
        : ((await withinSavedBudget(
            liveRevision(),
            SAVED_REVISION_BUDGET_MS,
            null,
          )) ?? launch?.contentCid);
    if (bootCid) loadedRevision(bootCid);

    frame.hidden = false;
    frame.src = iframeSrcForRevision(bootCid);
    startHandshake(appId);
    startUpdateCheck();

    if (!standalone) {
      setTimeout(() => {
        if (
          installEl &&
          (install.deferred() || /iPhone|iPad|iPod/i.test(navigator.userAgent))
        ) {
          installEl.hidden = false;
        }
      }, 4000);
    }
  }

  void boot();
})();
