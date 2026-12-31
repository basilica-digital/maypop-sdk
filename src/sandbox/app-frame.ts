/** The local shell page that frames the app, and the requests that load it. */
import type { IncomingMessage } from "node:http";
import type { DevelopmentMode } from "./development.js";
import type { SandboxIdentity } from "./store.js";

export const SANDBOX_APP_QUERY = "__maypop_app";
export const SANDBOX_LAUNCH_BASE = "/app/local/p";

/** Remove the private iframe marker before application routing starts. */
export function sandboxMarkerCleanupScript(): string {
  const query = JSON.stringify(SANDBOX_APP_QUERY);
  return `const u=new URL(location.href);if(u.searchParams.has(${query})){u.searchParams.delete(${query});history.replaceState(null,"",u.pathname+u.search+u.hash)}`;
}

// What an app may not use, in the sandbox as in production: screen capture,
// clipboard reading and the motion sensors. The app frame's `allow` refuses
// them (the same list as shell.html, which a test compares), and so does a
// response header on every document the sandbox serves: the app shares the
// host page's origin, so it can reach that page's window or open its own.
const REFUSED_APP_FEATURES = [
  "display-capture",
  "clipboard-read",
  "accelerometer",
  "gyroscope",
  "magnetometer",
];
const APP_FRAME_ALLOW = [
  "autoplay",
  "clipboard-write",
  "encrypted-media",
  "fullscreen",
  "web-share",
  "geolocation",
  "microphone",
  "camera",
  ...REFUSED_APP_FEATURES.map((feature) => `${feature} 'none'`),
].join("; ");
/** The `Permissions-Policy` value for every document a development host serves. */
export const APP_PERMISSIONS_POLICY = REFUSED_APP_FEATURES.map(
  (feature) => `${feature}=()`,
).join(", ");

export function sandboxHtml(
  identity: SandboxIdentity,
  token: string,
  scopes: string,
  signInRequired: boolean,
  standalone: boolean,
  mode: DevelopmentMode,
  appRequestToken: string,
  kvPullIntervalMs: number | undefined,
): string {
  const config = JSON.stringify({
    appId: identity.appId,
    appRequestToken,
    kvPullIntervalMs,
    mode,
    token,
    scopes,
    signInRequired,
    standalone,
  }).replaceAll("<", "\\u003c");

  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Maypop sandbox</title>
    <style>
      * { box-sizing: border-box; }
      html, body { width: 100%; height: 100%; margin: 0; background: #111; }
      body { overflow: hidden; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
      iframe { width: 100%; height: 100%; border: 0; background: white; }
      #badge {
        position: fixed; z-index: 2; right: 12px; bottom: 12px;
        padding: 6px 9px; border: 1px solid rgb(255 255 255 / 18%);
        border-radius: 999px; color: rgb(255 255 255 / 72%);
        background: rgb(10 10 10 / 78%); backdrop-filter: blur(10px);
        font-size: 11px; text-decoration: none;
      }
      dialog {
        width: min(520px, calc(100vw - 32px)); border: 1px solid rgb(255 255 255 / 18%);
        border-radius: 16px; color: #f5f5f5; background: #181818; box-shadow: 0 24px 80px rgb(0 0 0 / 55%);
      }
      dialog::backdrop { background: rgb(0 0 0 / 55%); }
      dialog h1 { margin: 0 0 8px; font: 600 18px/1.3 ui-sans-serif, system-ui, sans-serif; }
      dialog p { margin: 0 0 16px; color: #aaa; font: 14px/1.5 ui-sans-serif, system-ui, sans-serif; }
      #share-post { white-space: pre-wrap; overflow-wrap: anywhere; }
      dialog a { display: block; overflow-wrap: anywhere; color: #fff; }
      dialog menu { display: flex; justify-content: flex-end; gap: 8px; margin: 20px 0 0; padding: 0; }
      dialog button { border: 1px solid #444; border-radius: 9px; padding: 8px 12px; color: #fff; background: #282828; cursor: pointer; }
    </style>
  </head>
  <body>
    <iframe
      id="app"
      title="App"
      sandbox="allow-scripts allow-same-origin allow-forms allow-popups allow-modals allow-popups-to-escape-sandbox allow-downloads allow-pointer-lock"
      allow="${APP_FRAME_ALLOW}"
    ></iframe>
    <a id="badge" href="/_maypop/notifications" target="_blank" rel="noreferrer">Maypop development</a>
    <dialog id="share-card">
      <h1 id="share-title">Share local app</h1>
      <p>This development link opens the same local framework host. It is not a published Maypop link.</p>
      <p id="share-post"></p>
      <a id="share-link" target="_blank" rel="noreferrer"></a>
      <menu>
        <button id="share-copy" type="button">Copy link</button>
        <button id="share-close" type="button">Close</button>
      </menu>
    </dialog>
    <script>
      const config = ${config};
      const frame = document.getElementById("app");
      const badge = document.getElementById("badge");
      const shareCard = document.getElementById("share-card");
      const shareTitle = document.getElementById("share-title");
      const sharePost = document.getElementById("share-post");
      const shareLink = document.getElementById("share-link");
      let port = null;
      // The host's deep-link form, as on Maypop: the app path after
      // \`/app/<id>/p\`, handed to the app as its location.hash.
      const appUrl = location.origin + "/";
      const appLink = (path) => {
        const inner = new URL(path, location.origin);
        return location.origin + "${SANDBOX_LAUNCH_BASE}" + inner.pathname + inner.search + inner.hash;
      };

      const theme = () => matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      const postLanguage = () => frame.contentWindow?.postMessage({ type: "maypop:language", language: navigator.language }, location.origin);
      window.addEventListener("languagechange", postLanguage);
      const postTheme = () => frame.contentWindow?.postMessage({ type: "maypop:theme", theme: theme() }, location.origin);
      const cleanFrameUrl = () => {
        try {
          const current = new URL(frame.contentWindow.location.href);
          if (current.searchParams.get("${SANDBOX_APP_QUERY}") !== config.appRequestToken) return;
          current.searchParams.delete("${SANDBOX_APP_QUERY}");
          frame.contentWindow.history.replaceState(null, "", current.pathname + current.search + current.hash);
        } catch {}
      };

      const session = () => fetch("/_maypop/session", { cache: "no-store" })
        .then((response) => {
          if (!response.ok) throw new Error("session refresh failed (" + response.status + ")");
          return response.json();
        });

      function connect() {
        if (!frame.contentWindow) return;
        port?.close();
        const channel = new MessageChannel();
        port = channel.port1;
        port.onmessage = async (event) => {
          if (event.data?.type === "maypop:ready") badge.textContent = "Maypop " + config.mode + " · connected";
          if (event.data?.type === "maypop:refresh") {
            session()
              .then((session) => port.postMessage({ type: "maypop:token", ...session }))
              .catch(() => port.postMessage({ type: "maypop:revoked" }));
          }
          if (event.data?.type === "maypop:sign-in") {
            fetch("/_maypop/sign-in", { method: "POST" })
              .then((response) => {
                if (!response.ok) throw new Error("local sign-in is not available");
                frame.contentWindow?.location.reload();
              })
              .catch(() => {});
            return;
          }
          if (event.data?.type === "maypop:sign-out") {
            fetch("/_maypop/sign-out", { method: "POST" })
              .then((response) => {
                if (!response.ok) throw new Error("local sign-out is not available");
                return response.json();
              })
              .then((next) => port.postMessage({ type: "maypop:token", ...next, signOutId: event.data.signOutId }))
              .catch(() => port.postMessage({ type: "maypop:sign-out-error", signOutId: event.data.signOutId }));
            return;
          }
          if (event.data?.type === "maypop:share" && event.data?.id != null) {
            const asked = event.data.path === undefined ? "/" : event.data.path;
            const path = typeof asked === "string" ? asked : "";
            if (!path.startsWith("/") || path.startsWith("//") || path.includes("\\\\")) {
              port.postMessage({
                type: "maypop:share-error",
                id: event.data.id,
                code: "maypop/invalid-path",
                error: "share path must be site-relative",
              });
              return;
            }
            const post = event.data.post;
            const id = event.data.id;
            const stats = [];
            if (post?.blocks !== undefined) {
              const asker = port;
              const { blocks, error } = await fetch("/_maypop/feed/blocks", {
                method: "POST",
                headers: { "content-type": "application/json" },
                body: JSON.stringify(post.blocks),
              })
                .then((response) => response.json())
                .catch(() => ({ error: "the local dev host did not answer" }));
              if (port !== asker) return;
              if (error) {
                port.postMessage({ type: "maypop:share-error", id, code: "maypop/invalid-post", error });
                return;
              }
              for (const { items } of blocks)
                for (const { label, value } of items) stats.push(label + ": " + value);
            }
            const link = path === "/" ? appUrl : appLink(path);
            shareTitle.textContent = typeof event.data.title === "string" && event.data.title.trim()
              ? event.data.title.trim()
              : "Share local app";
            sharePost.hidden = !post;
            sharePost.textContent = post
              ? ["Post to your feed (preview only)", post.caption, post.title, ...stats].filter(Boolean).join("\\n")
              : "";
            shareLink.href = link;
            shareLink.textContent = link;
            if (!shareCard.open) shareCard.showModal();
            port.postMessage({ type: "maypop:share-done", id });
            return;
          }
          if (event.data?.type === "maypop:mcp-connect" && event.data?.id != null) {
            const id = event.data.id;
            const ask = event.data.request ?? {};
            port.postMessage({ type: "maypop:mcp-connect-open", id });
            const label = ask.name || ask.toolkit || ask.host || "an account";
            const reply = (result) => port.postMessage({ type: "maypop:mcp-connect-result", id, result });
            if (!confirm("Connect your own " + label + " to this local app?" + (ask.reason ? "\\n\\n" + ask.reason : ""))) {
              reply({ status: "cancelled" });
              return;
            }
            fetch("/_maypop/mcp/connect", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: JSON.stringify({ toolkit: ask.toolkit, host: ask.host }),
            })
              .then((response) => response.ok ? response.json() : Promise.reject(response.status))
              .then((body) => reply({ status: "connected", serverId: body.serverId }))
              .catch(() => reply({ status: "unavailable", reason: "unsupported" }));
            return;
          }
          const unsupportedReplies = {
            "maypop:open-app": "maypop:open-app-error",
            "maypop:open-group-settings": "maypop:open-group-settings-error",
          };
          const replyType = unsupportedReplies[event.data?.type];
          if (replyType && event.data?.id != null) {
            port.postMessage({
              type: replyType,
              id: event.data.id,
              code: "maypop/unsupported",
              error: "This capability is not available in the local Maypop sandbox.",
            });
          }
        };
        port.start();
        session().catch(() => config).then((current) => {
          if (port !== channel.port1 || !frame.contentWindow) return;
          frame.contentWindow.postMessage({
            type: "maypop:init",
            context: {
              appId: config.appId,
              apiBase: location.origin,
              appUrl,
              kvPullIntervalMs: config.kvPullIntervalMs,
              standalone: config.standalone === true,
            },
            token: { token: current.token, expiresIn: current.expiresIn ?? 86400, scopes: current.scopes },
            signInRequired: current.signInRequired === true,
          }, location.origin, [channel.port2]);
        });
        postLanguage();
        postTheme();
      }

      addEventListener("message", (event) => {
        if (event.source === frame.contentWindow && event.data?.type === "maypop:hello") connect();
      });
      frame.addEventListener("load", () => {
        cleanFrameUrl();
        connect();
      });
      matchMedia("(prefers-color-scheme: dark)").addEventListener("change", postTheme);
      document.getElementById("share-close").addEventListener("click", () => shareCard.close());
      document.getElementById("share-copy").addEventListener("click", async () => {
        await navigator.clipboard.writeText(shareLink.href);
      });
      const frameUrl = new URL(location.href);
      const launchPath = frameUrl.searchParams.get("launchPath");
      if (frameUrl.pathname.startsWith("${SANDBOX_LAUNCH_BASE}/")) {
        const path = frameUrl.pathname.slice("${SANDBOX_LAUNCH_BASE}".length) + frameUrl.search + frameUrl.hash;
        frameUrl.pathname = "/";
        frameUrl.search = "";
        frameUrl.hash = path;
      } else if (launchPath?.startsWith("/") && !launchPath.startsWith("//")) {
        frameUrl.searchParams.delete("launchPath");
        frameUrl.hash = launchPath;
      }
      frameUrl.searchParams.set("${SANDBOX_APP_QUERY}", config.appRequestToken);
      frame.src = frameUrl.pathname + frameUrl.search + frameUrl.hash;
    </script>
  </body>
</html>`;
}

export function isSandboxDocumentRequest(
  method: string,
  request: IncomingMessage,
  url: URL,
  token: string,
): boolean {
  if (
    method !== "GET" ||
    url.searchParams.get(SANDBOX_APP_QUERY) === token ||
    request.headers["sec-fetch-dest"] === "iframe"
  ) {
    return false;
  }
  return request.headers.accept?.includes("text/html") ?? false;
}
