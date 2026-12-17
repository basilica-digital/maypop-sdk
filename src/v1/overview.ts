/**
 * window.maypop — typed reference for the Maypop embedded-app SDK (v1).
 *
 * This is the SOURCE OF TRUTH for the SDK's public surface. It is served at
 * `/sdk/v1.d.ts` (next to the runtime `/sdk/v1.js`) so two audiences consume
 * the exact same contract:
 *   1. app developers — drop it into an editor for autocomplete + type checks;
 *   2. the Maypop Studio model — fetched on demand to write correct app code.
 *
 * The API is CUSTOM and cannot be guessed from generic web knowledge — the
 * names and shapes below are specific to Maypop. Read the JSDoc, don't infer.
 *
 * ## Loading the SDK
 *
 * The host never injects anything into your bundle — you opt in by adding the
 * script tag yourself, pointing at the Maypop API origin (NOT a relative path:
 * on a per-app origin `/sdk/v1.js` would resolve to a file inside your own
 * bundle):
 *
 * ```html
 * <script src="https://api.dev.maypop.ai/sdk/v1.js"></script>
 * ```
 *
 * It defines a frozen global `window.maypop`. Nothing is usable until the host
 * handshake completes — always `await maypop.ready()` first.
 *
 * ## Everything is attached, everywhere
 *
 * There is no sandbox mode. Wherever an app runs — including the Studio's
 * live preview while it is being built — it holds a real session against a
 * real app: its own database and file storage, AI, notifications, and any
 * connected integrations. What the app saves is really saved. When no session
 * is available at all, `ready()` stays pending rather than resolving against
 * a local stand-in.
 *
 * The one exception is a live thumbnail: Maypop can show a running, scaled-down
 * copy of a public app on a discovery card. There `ready()` resolves without a
 * session, `preview` is `true`, `user` is `null` and `mode` is `"read-only"`;
 * KV reads return nothing and every other call rejects with
 * `maypop/read-only`. Render your empty state and the card shows it.
 */

declare global {
  interface Window {
    /** The Maypop SDK, present once `/sdk/v1.js` has loaded. */
    maypop: Maypop;
  }
}

/** The lifecycle/identity events `maypop.on` can subscribe to. */
type MaypopEvent =
  /**
   * The viewer's permissions changed at runtime — typically a read-only
   * session being upgraded to read-write (or vice versa). Re-read
   * `maypop.mode` / `maypop.permissions` and update any gated UI.
   */
  | "sessionchange"
  | "modechange"
  /**
   * The session was revoked (host kicked it, membership lost, refresh
   * rejected). Calls into the backend will now reject; tear down or show a
   * "disconnected" state.
   */
  | "revoked"
  /**
   * The host UI's light/dark theme changed. The SDK has already mirrored the
   * new value onto `<html data-theme>` and `color-scheme` (app styles can
   * target that attribute); subscribe only to update visuals you render
   * yourself (canvas, charts). Read the new value from `maypop.theme`.
   */
  | "themechange"
  /** Read the new UI language from `maypop.language`. */
  | "languagechange"
  /**
   * The SKUs the viewer owns may have changed: a purchase landed, a
   * subscription ended, or a refund took access away. Call `maypop.owned()`
   * again.
   */
  | "ownedchange";

/** Coarse capability mode, derived from whether `kv:write` was granted. */
type MaypopMode = "read-write" | "read-only";

/** The host UI's color theme, as reported over `maypop:theme` messages. */
type MaypopTheme = "light" | "dark";

// #region capability:identity

/**
 * The current viewer, as the app is allowed to see them — a PSEUDONYMOUS
 * identity. `id` is stable for this viewer within this app instance but is NOT
 * the person's real Maypop user id, and differs across apps. Available after
 * `ready()`.
 */
interface MaypopUser {
  /**
   * Pseudonymous, app-scoped viewer id (UUID). Stable per viewer per app
   * instance; safe to use as a key for per-user data. Never the real user id.
   */
  id: string;
  /** Display name. */
  username: string;
  /**
   * What this viewer may do with the app: `"admin"`, `"editor"`, `"writer"`,
   * or `"reader"`. The app's author is always `"admin"`; anyone else gets the
   * strongest role granted by the groups the app is shared with and a direct
   * share with them. Someone with neither who opens the app by its link gets
   * the link's role: `"reader"` for view access, `"writer"` for use access
   * (`"reader"` while signed out).
   *
   * A hint for labels and optional UI — never your own permission check. The
   * server decides what a caller may actually do.
   */
  role: string;
  /** Avatar URL, or null if none. */
  avatarUrl: string | null;
  /** Whether the viewer is currently connected. */
  connected: boolean;
  /**
   * True when the viewer has no Maypop identity at all — a share-link visitor
   * who wasn't signed in. A signed-in visitor on a share link is *not*
   * anonymous (`username` and `avatarUrl` are real) but is still a read-only
   * guest, so gate write UI on {@link Maypop.mode}, never on this.
   */
  isAnonymous: boolean;
  /** Space-separated granted scopes (same data as `maypop.permissions`). */
  scopes: string;
}

/** Which app the iframe is running as. Null before `ready()`. */
interface MaypopAppContext {
  /**
   * The app's id — its identity, independent of any group.
   */
  id?: string;
}

// #endregion capability:identity

