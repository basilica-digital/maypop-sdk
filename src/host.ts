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
import { fitAppFrame } from "./shell-layout";
import { shellConnectsMcp } from "./shell-mcp-connect";
import { shellOpensApps } from "./shell-open-app";
import { answerPermissionRequests } from "./shell-permission-card";
import { shellAsksForApp } from "./shell-permissions";
import { refusePurchase } from "./shell-purchases";
import { maypopAppUrl, shellSignedOut } from "./shell-signed-out";
import { watchForAppUpdates } from "./shell-update-check";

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

  /**
   * Cookie → short-lived access token + init context.
   * @returns {{ kind: 'ok', session: object } | { kind: 'revoked' } | { kind: 'transient' }}
   */
  async function accessFromCookie() {
    let res: Response;
    try {
      res = await fetch(appPath("/_maypop/session/access"), {
        method: "POST",
        credentials: "same-origin",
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
          },
        };
      } catch {
        return { kind: "transient" };
      }
    }
    if (res.status >= 400 && res.status < 500) return { kind: "revoked" };
    return { kind: "transient" };
  }

  async function accessAsGuest() {
    let res: Response;
    try {
      res = await fetch(appPath("/_maypop/guest-session"), {
        method: "POST",
        credentials: "same-origin",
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

  function startHandshake(session) {
    let port = null;
    let attempt = 0;
    let startedAt = Date.now();
    let timer = null;
    // Single proactive-refresh handle for this handshake — cleared before
    // each new maypop:ready so iframe reloads don't stack orphaned loops.
    let refreshTimer = null;
    const alive = true;

    // One id. The two legacy names an app reads — `maypop.app.publicationId`
    // and `.templateId` — are produced by the SDK's own getter in `v1.js`,
    // filled from `appId`; they never came from this message. The web host
    // stopped sending them here and every app kept working, which is the
    // evidence that nothing on the supported path reads the raw context.
    const maypopUrl = maypopAppUrl(cfg.maypopOrigin, cfg.appId);
    const appUrl = surfaceAppUrl() ?? maypopUrl;
    const context = {
      appId: session.appId,
      apiBase: cfg.apiBase,
      ...(appUrl ? { appUrl } : {}),
    };

    function clearRefreshTimer() {
      if (refreshTimer !== null) {
        clearTimeout(refreshTimer);
        refreshTimer = null;
      }
    }

    function openSignIn() {
      if (
        session.source !== "guest" ||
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

    function postInit() {
      if (!alive || !frame?.contentWindow) return;
      const channel = new MessageChannel();
      const tokenMsg = {
        token: session.token,
        expiresIn: session.expiresIn,
        scopes: session.scopes,
      };
      try {
        postLanguage();
        frame.contentWindow.postMessage(
          {
            type: "maypop:init",
            context,
            token: tokenMsg,
            previewMode: session.previewMode,
            ...(session.signInRequired ? { signInRequired: true } : {}),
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
          serveRefreshes(port, session);
          return;
        }
        if (data.type === "maypop:refresh") {
          void handleRefresh(channel.port1, session);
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
        if (data.type === "maypop:open-app") openApp(channel.port1, data);
        if (data.type === "maypop:mcp-connect") connectMcp(channel.port1, data);
      };
    }

    function schedule() {
      if (!alive) return;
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

    function serveRefreshes(port, session) {
      clearRefreshTimer();
      port.onmessage = (ev) => {
        if (ev.data?.type === "maypop:refresh") {
          void handleRefresh(port, session);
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
        if (refusePurchase(ev.data, port, !!window.ReactNativeWebView)) return;
        if (ev.data?.type === "maypop:open-app") openApp(port, ev.data);
        if (ev.data?.type === "maypop:mcp-connect") connectMcp(port, ev.data);
      };
      const scheduleRefresh = (delayMs) => {
        const ms = delayMs ?? Math.max((session.expiresIn - 60) * 1000, 5000);
        refreshTimer = setTimeout(async () => {
          const outcome = await handleRefresh(port, session);
          if (!alive || outcome === "revoked") return;
          scheduleRefresh(
            outcome === "transient" ? TRANSIENT_REFRESH_RETRY_MS : undefined,
          );
        }, ms);
      };
      scheduleRefresh();
    }

    postInit();
    schedule();
  }

  async function handleRefresh(port, session) {
    const result =
      session.source === "guest"
        ? await accessAsGuest()
        : await accessFromCookie();
    if (result.kind === "ok") {
      session.token = result.session.token;
      session.expiresIn = result.session.expiresIn;
      session.scopes = result.session.scopes;
      session.previewMode = result.session.previewMode;
      session.signInRequired = result.session.signInRequired === true;
      try {
        port.postMessage({
          type: "maypop:token",
          token: result.session.token,
          expiresIn: result.session.expiresIn,
          scopes: result.session.scopes,
          previewMode: session.previewMode,
          ...(session.source === "guest"
            ? { signInRequired: session.signInRequired }
            : {}),
        });
      } catch {
        /* closed */
      }
      return result.kind;
    }
    if (result.kind === "revoked") {
      try {
        port.postMessage({ type: "maypop:revoked" });
      } catch {
        /* closed */
      }
      showSignedOut(true);
    }
    return result.kind;
  }

  const { startUpdateCheck, loadedRevision } = watchForAppUpdates({
    appPath,
    frame,
    iframeSrcForRevision,
  });
  const install = offerInstall({ installEl, installBtn, installDismiss });
  if (cfg.showBadge === true) {
    mountMaypopBadge(window, {
      href: cfg.badgeUrl,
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
    const awaitingBridge =
      window.ReactNativeWebView && typeof window.__maypopSession !== "function";
    const result = await accessFromCookie();
    if (result.kind !== "revoked") return result;
    if (!awaitingBridge) {
      return window.ReactNativeWebView ? result : accessAsGuest();
    }

    for (
      let attempt = 0;
      attempt < 100 && typeof window.__maypopSession !== "function";
      attempt++
    ) {
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return typeof window.__maypopSession === "function"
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

  async function boot() {
    setStatus("Opening…");
    const result = await initialAccess();
    if (result.kind === "revoked") {
      showSignedOut(false);
      return;
    }
    if (
      result.kind === "transient" ||
      result.kind === "native-bridge-timeout"
    ) {
      setStatus("Could not open app. Check your connection and reload.");
      if (result.kind === "native-bridge-timeout") showShellReload();
      return;
    }
    const session = result.session;
    if (session.appName) document.title = session.appName;

    let bootCid = null;
    try {
      const res = await fetch(appPath("/_maypop/revision"), {
        cache: "no-store",
      });
      if (res.ok && res.headers.get("content-type")?.includes("json")) {
        const data = await res.json();
        if (typeof data.contentCid === "string" && data.contentCid) {
          bootCid = data.contentCid;
          loadedRevision(bootCid);
        }
      }
    } catch {
      // Bare `/?shell=1` is origin no-store when apps CDN is on.
    }

    frame.hidden = false;
    frame.src = iframeSrcForRevision(bootCid);
    startHandshake(session);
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
