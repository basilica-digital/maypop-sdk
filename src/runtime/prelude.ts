// @ts-nocheck -- This classic script receives dynamic host data; v1.ts is the
// checked public boundary and capability modules own their local types.
/**
 * window.maypop — SDK v1 for embedded Maypop apps.
 *
 * Loaded inside the sandboxed, cross-origin app iframe. The host page
 * completes a MessagePort handshake and hands over a short-lived, scoped
 * app token; everything else talks to /app-api directly. The app never
 * sees the user's real session, real user UUIDs, or anything beyond its
 * granted scopes.
 *
 * Host handshake protocol (host page side):
 *
 *   const channel = new MessageChannel();
 *   iframe.contentWindow.postMessage(
 *     {
 *       type: "maypop:init",
 *       context: { appId, apiBase, appUrl },
 *       token: { token, expiresIn, scopes },
 *     },
 *     appOrigin,
 *     [channel.port2],
 *   );
 *   channel.port1.onmessage = async (e) => {
 *     if (e.data.type === "maypop:refresh") {
 *       const t = await refreshAppToken(); // POST /app-sessions/refresh
 *       channel.port1.postMessage({ type: "maypop:token", ...t });
 *     }
 *   };
 *   // Optional pushes: { type: "maypop:token", ... } (proactive rotate),
 *   //                  { type: "maypop:revoked" }.
 *
 * Guest sessions (a visitor who opened a public app by its URL) can carry one
 * extra field on init:
 *
 *   { type: "maypop:init", context, token, signInRequired: true }
 *
 * The token of a signed-out visitor holds no write scopes — the server caps an
 * account-less guest at reader whatever the app's link access says — so such a
 * session is read-only like any other, and `mode` reports it. What the flag
 * adds is the REASON: this one is read-only only because nobody is signed in,
 * and signing in through the same URL would make it read-write. That is worth
 * offering, where an app whose link only grants `view` has nothing to offer.
 *
 * So the flag is a signal, not a permission: apps read `maypop.signInRequired`
 * and show "Sign in to save" where they would otherwise show a dead read-only
 * state. Either that affordance or an actual write attempt asks the host for
 * its login card:
 *
 *   { type: "maypop:sign-in" }          // SDK -> host, over the port, no payload
 *
 * A write attempt also rejects with `maypop/sign-in-required` rather than
 * `maypop/read-only`, so an app that never checks the flag still surfaces
 * something actionable. The message carries no copy on purpose: the app is
 * untrusted content and must not get to write the words on a login card.
 * Signing in re-mints an identified session and re-runs this handshake, so the
 * app comes back able to write.
 *
 * Re-inits: the host may post `maypop:init` again at any time (it re-sends
 * with a fresh channel until it sees an ack, and re-runs the whole handshake
 * when its side remounts — closing the port it had adopted). The SDK adopts
 * EVERY init it receives, newest port wins, and acks each one; the host must
 * likewise treat the newest ack as the live channel. A MessagePort has no
 * close event, so "first init wins" would leave the SDK holding a silently
 * dead channel — refreshes unanswered, every call 401 once the first access
 * token expired.
 *
 * Hello: the SDK also announces itself to the parent as a plain window
 * message the moment its init listener is registered (and again on a bfcache
 * restore / on returning to visible while un-inited):
 *
 *   { type: "maypop:hello" }        // SDK → parent, no payload
 *
 * A host that understands it should treat a hello as "(re)send init now" —
 * this closes every timing race the blind retry loop has (slow bundles,
 * suspended timers, a host that already gave up, a reloaded document holding
 * no port while the host still holds the old one). Hosts that predate hello
 * simply ignore it; the retry loop remains the fallback.
 *
 * Opening sibling apps: maypop.apps.open() is a HOST action (the host page
 * navigates its own UI), so it rides the port. The SDK posts:
 *
 *   { type: "maypop:open-app", id, app }   // app: id of the target app, from
 *                                          // maypop.apps.list()
 *
 * and the host validates the target against whatever it can actually switch
 * to, switches to it, and replies keyed by the same `id`:
 *
 *   { type: "maypop:open-app-done",  id }
 *   { type: "maypop:open-app-error", id, error, code? }  // e.g.
 *                                          // "maypop/app-not-found",
 *                                          // "maypop/unsupported"
 *
 * Opening group settings is the same pattern (host owns the manage modal):
 *
 *   { type: "maypop:open-group-settings", id, tab? }
 *   // tab: "details" | "members" | "settings" | "analytics" | "advanced"
 *
 *   { type: "maypop:open-group-settings-done",  id }
 *   { type: "maypop:open-group-settings-error", id, error, code? }
 *                                          // "maypop/invalid-tab",
 *                                          // "maypop/unsupported"
 *
 * Hosts that predate these messages (or surfaces where switching apps /
 * opening settings makes no sense — share-link guest pages, the phone-handoff
 * shell) never reply, so the SDK also rejects on a timeout rather than
 * leaving the call pending.
 *
 * Theme: the host posts its UI theme as a plain window message (not over the
 * port, so apps without the SDK can listen for it too) — once shortly after
 * load and again on every change:
 *
 *   { type: "maypop:theme", theme: "light" | "dark" }
 *
 * The SDK mirrors it onto the document (`<html data-theme>` + `color-scheme`,
 * which app styles can target), exposes `maypop.theme`, and emits
 * "themechange".
 */
(() => {
  // biome-ignore lint/suspicious/noRedundantUseStrict: a classic script, not a module; contract tests evaluate this text as one.
  "use strict";

  // Package imports can be evaluated during SSR. Install the SDK only in the
  // browser; the package entry reports a targeted error if server code tries
  // to use a browser capability.
  if (typeof window === "undefined") return;

  if (window.maypop) return; // idempotent

