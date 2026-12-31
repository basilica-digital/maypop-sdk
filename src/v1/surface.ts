// #region capability:link

/**
 * Link-preview metadata for a URL, from {@link MaypopLink.unfurl}. `url` is
 * always present (the final URL after redirects); every other field is
 * best-effort — a page may expose none of them, so always null-check before
 * rendering.
 */
interface LinkPreview {
  /** The final URL after redirects — what this metadata describes. */
  url: string;
  /** Page title (og:title / twitter:title / <title>). */
  title?: string;
  /** Short description (og:description / twitter:description / meta description). */
  description?: string;
  /**
   * Absolute URL of the preview image (og:image / Twitter card image) — this is
   * the REAL picture for the page. Relative image paths are already resolved to
   * absolute, so it's safe to drop straight into an `<img src>`.
   */
  image?: string;
  /** Human-readable site name (og:site_name), e.g. `"The Verge"`. */
  siteName?: string;
  /** Absolute URL of the site's favicon (falls back to `/favicon.ico`). */
  favicon?: string;
}

/**
 * Server-side link unfurling — the platform's way to "fetch a picture from the
 * internet" for a link.
 *
 * An app runs cross-origin in a sandboxed iframe, so it CANNOT `fetch()` an
 * arbitrary web page (browser CORS blocks it) and therefore can't read a page's
 * OpenGraph tags or its `og:image` on its own. `maypop.link.unfurl(url)` does
 * that fetch server-side and returns a compact {@link LinkPreview}.
 *
 * This is how you turn a WEB-SEARCH RESULT into a rich card with a real image:
 * web search (via {@link MaypopAi}) gives you article URLs and citations, but
 * not their images — unfurl a result's URL and use the returned `image`
 * (og:image) as the card's picture, plus `title`/`description`/`siteName` for
 * the text. Do NOT try to guess an image URL or hit a third-party image API
 * from app code; it will fail in the sandbox.
 *
 * ```js
 * const preview = await maypop.link.unfurl(result.url);
 * if (preview.image) img.src = preview.image;
 * title.textContent = preview.title ?? preview.url;
 * ```
 *
 * Only public `http`/`https` URLs are allowed (internal/private hosts are
 * rejected server-side), and the target must return an HTML page. Gated by
 * `identity:read`, which every session holds, so it works for members and
 * read-only guests alike.
 */
interface MaypopLink {
  /**
   * The link that opens this app — or, given a deep `path`, the link that
   * opens it on that screen. `path` is a site-relative deep path like
   * `"/item/42"`, the same form as {@link Maypop.launchPath}; whoever opens
   * the link lands with `launchPath` set to it (with a HashRouter,
   * automatically). Omit `path`, or pass `"/"`, for the app's main screen,
   * where `launchPath` is `null`. Who can open it is the app's own reach — the
   * same as its plain URL.
   *
   * Synchronous, so it can fill an `href` or go straight to the clipboard
   * inside a click handler; call it after `maypop.ready()`.
   *
   * ```js
   * copyBtn.onclick = () =>
   *   navigator.clipboard.writeText(maypop.link.to(`/item/${item.id}`));
   * ```
   *
   * Throws `maypop/invalid-path` for a path that isn't site-relative,
   * `maypop/not-ready` before `ready()`, and `maypop/unsupported` on a host
   * that doesn't provide app links.
   */
  to(path?: string): string;
  /**
   * Fetch preview metadata for a URL. Resolves with a {@link LinkPreview}
   * (`url` always set; the rest best-effort). Rejects with `maypop/error` for
   * an invalid or blocked URL (non-public host, non-http scheme) or a page that
   * isn't HTML — catch it and fall back to showing the bare URL.
   */
  unfurl(url: string): Promise<LinkPreview>;
}

// #endregion capability:link

// #region capability:haptics

/** Weight or feel of a {@link MaypopHaptics.impact}. */
export type MaypopHapticImpact =
  | "light"
  | "medium"
  | "heavy"
  | "rigid"
  | "soft";

/** Outcome a {@link MaypopHaptics.notification} signals. */
export type MaypopHapticNotification = "success" | "warning" | "error";

/**
 * Short tactile feedback for key moments.
 *
 * In Maypop's iPhone and Android apps these play the device's own haptics. In
 * a browser they fall back to a short vibration where the browser supports it
 * (such as Chrome on Android) and do nothing elsewhere, including Safari on
 * iPhone and desktop browsers.
 *
 * Every call returns at once and never throws: it is ignored before
 * `ready()`, on a device without haptics, while the app is not on screen, and
 * until about 50 ms after the previous haptic ends. Never make a haptic the
 * only feedback, and don't fire one every frame, on scroll or on every tap.
 *
 * ```js
 * maypop.haptics.impact("light"); // a piece snaps into place
 * maypop.haptics.notification("success"); // the level is won
 * ```
 */
export interface MaypopHaptics {
  /** A single tap, for something landing, snapping or colliding. Defaults to `"medium"`. */
  impact(style?: MaypopHapticImpact): void;
  /** A faint tick, for moving between choices in a picker or slider. */
  selection(): void;
  /** A distinct pattern for how an action turned out. */
  notification(type: MaypopHapticNotification): void;
}

// #endregion capability:haptics

// #region capability:functions

/** Runtime kind of a deployed server function. */
export type MaypopFunctionKind = "js" | "wasm";

/**
 * Who may invoke a server function before role filtering. `"member"` refuses
 * someone who only opened a public app's link, even signed in; `"signed_in"`
 * accepts them. `"any"` also accepts signed-out visitors.
 */
export type MaypopFunctionAccess =
  | "none"
  | "owner"
  | "admin"
  | "member"
  | "signed_in"
  | "any";

/** App role accepted in a server function's optional role allow-list. */
export type MaypopFunctionRole = "reader" | "writer" | "editor" | "admin";

/** Metadata for one active server function callable by the current viewer. */
export interface MaypopFunction {
  name: string;
  kind: MaypopFunctionKind;
  revision: string;
  title: string | null;
  description: string | null;
  inputSchema: Record<string, unknown>;
  access: MaypopFunctionAccess;
  roles: MaypopFunctionRole[];
  elevated: boolean;
  notify: boolean;
}

/** Structured rejection returned when a server function calls `reject()`. */
export interface MaypopFunctionRejection {
  reason: string;
  code?: string;
  details?: unknown;
}

/** Daily call cap counters when a quota bucket enforces a daily limit. */
export interface MaypopFunctionDailyQuota {
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string;
}

/** Snapshot of a refilling per-user or per-app server function quota bucket. */
export interface MaypopFunctionQuota {
  scope: "user" | "app";
  resource: "calls" | "fuel" | "daily";
  limit: number;
  used: number;
  remaining: number;
  resetsAt: string;
  retryAfterSeconds: number;
  daily?: MaypopFunctionDailyQuota;
}

/** Fields shared by persisted server function execution records. */
export interface MaypopExecutionRecord {
  executionId: string;
  name: string;
  revision: string;
  userId: string | null;
  triggerSource: string;
  logs: unknown[];
  durationMs: number | null;
  fuelUsed: number | null;
  startedAt: string | null;
  finishedAt: string | null;
}

/** Outcome returned on HTTP 429 when a per-user or per-app quota bucket rejects an invocation before execution begins. */
export interface MaypopFunctionQuotaLimited {
  status: "rate_limited";
  name: string;
  retryAfterSeconds: number;
  quota: MaypopFunctionQuota;
  executionId?: undefined;
}

/**
 * Outcome of {@link MaypopFunctions.invoke} or {@link MaypopFunctions.status}.
 * Switch on `status`:
 * - `"accepted"`: the function returned `accept(data)`.
 * - `"rejected"`: the function returned `reject(reason, extra)`.
 * - `"rate_limited"`: either throttled by concurrency (carries `executionId`) or
 *   limited by quota (carries `quota` and `retryAfterSeconds`, without `executionId`).
 * - `"error"`, `"timed_out"`, `"fuel_exhausted"`: runtime failures.
 * - `"queued"`, `"running"`: non-terminal states reported by `status()`.
 */
export type MaypopExecution<T = unknown> =
  | (MaypopExecutionRecord & {
      status: "queued";
      decision: null;
      data: null;
      rejection: null;
      error: null;
    })
  | (MaypopExecutionRecord & {
      status: "running";
      decision: null;
      data: null;
      rejection: null;
      error: null;
    })
  | (MaypopExecutionRecord & {
      status: "accepted";
      decision: "accept";
      data: T;
      rejection: null;
      error: null;
    })
  | (MaypopExecutionRecord & {
      status: "rejected";
      decision: "reject";
      data: null;
      rejection: MaypopFunctionRejection;
      error: null;
    })
  | (MaypopExecutionRecord & {
      status: "error";
      decision: null;
      data: null;
      rejection: null;
      error: string | null;
    })
  | (MaypopExecutionRecord & {
      status: "timed_out";
      decision: null;
      data: null;
      rejection: null;
      error: string | null;
    })
  | (MaypopExecutionRecord & {
      status: "fuel_exhausted";
      decision: null;
      data: null;
      rejection: null;
      error: string | null;
    })
  | (MaypopExecutionRecord & {
      status: "rate_limited";
      decision: null;
      data: null;
      rejection: null;
      error: string | null;
      retryAfterSeconds?: undefined;
      quota?: undefined;
    })
  | MaypopFunctionQuotaLimited;

/** Aggregated execution outcome counts over a reporting window. */
export interface MaypopFunctionUsageCounters {
  calls: number;
  accepted: number;
  rejected: number;
  errored: number;
  timedOut: number;
  fuelExhausted: number;
  rateLimited: number;
  durationMs: number;
  fuelUsed: number;
}

/** Per-function usage totals from {@link MaypopFunctions.stats}. */
export interface MaypopFunctionUsage extends MaypopFunctionUsageCounters {
  name: string;
}

/** Per-caller usage totals from {@link MaypopFunctions.stats}. */
export interface MaypopFunctionCallerUsage extends MaypopFunctionUsageCounters {
  userId: string;
}

/** Current quota balances returned by {@link MaypopFunctions.stats}. */
export interface MaypopFunctionQuotaSummary {
  app: MaypopFunctionQuota;
  user?: MaypopFunctionQuota;
}

/** Usage breakdown and quota balances returned by {@link MaypopFunctions.stats}. */
export interface MaypopFunctionStats {
  since: string;
  totals: MaypopFunctionUsageCounters;
  functions: MaypopFunctionUsage[];
  users: MaypopFunctionCallerUsage[];
  quota: MaypopFunctionQuotaSummary;
}

/** Optional filters for {@link MaypopFunctions.stats}. */
export interface MaypopFunctionStatsFilter {
  function?: string;
  user?: string;
  /** Number of UTC days to include (`1` to `90`, default `30`). */
  days?: number;
}

/** Invoke and inspect this app's server functions. */
export interface MaypopFunctions {
  /** List the active server functions callable by the current viewer. */
  list(): Promise<MaypopFunction[]>;
  /**
   * Synchronously invoke a server function by name. Resolves with a
   * {@link MaypopExecution} discriminated on `status`, including HTTP 429
   * concurrency and quota rate-limit outcomes.
   */
  invoke<T = unknown>(
    name: string,
    payload?: Record<string, unknown>,
  ): Promise<MaypopExecution<T>>;
  /** Read a recorded execution by id (logs are included for editors and admins). */
  status<T = unknown>(executionId: string): Promise<MaypopExecution<T>>;
  /** Read usage totals and current quota balances (app editors and admins only). */
  stats(filter?: MaypopFunctionStatsFilter): Promise<MaypopFunctionStats>;
}

// #endregion capability:functions

// #region capability:notify

/**
 * Notification topic subscriptions for the current viewer, plus the legacy
 * direct-send call signature for private apps without server functions.
 */
export interface MaypopNotify {
  /**
   * Send a notification to people who use this app. It shows in their Maypop
   * notification bell, and on their lock screen if they enabled push.
   * Requires the `notify:send` scope — check `maypop.user.scopes` before
   * calling.
   *
   * `to` is `"all"` (everyone in the app except the sender) or an array of
   * member ids from `maypop.members()`. The reach is the app's own audience,
   * so it matches `members()` exactly; unknown or unreachable ids are dropped
   * silently, and an app can never address anyone outside it.
   *
   * `title` is plain text, max 120 chars; `body` plain text, max 500 chars.
   * `path` (optional) deep-links into your app: the recipient opening the
   * notification lands on that site-relative path (e.g. `"/poll/7"`). Read it
   * back on open via `maypop.launchPath`; with a HashRouter your router picks
   * it up automatically.
   *
   * Rate limits: 30 sends/hour per app instance (burst 10) and 5/hour to
   * the same recipient. Over-limit calls reject with `Error("rate_limited")`
   * and deliver nothing. Recipients can mute this app; muted sends are
   * silently dropped — apps get no delivery or read signal.
   *
   * @deprecated Direct client-side sends are deprecated and return 403 once an
   * app defines server functions. Subscribe viewers to topics with
   * {@link MaypopNotify.subscribe} and send notifications from a server
   * function with `notify = true`.
   */
  (opts: {
    to: "all" | string[];
    title: string;
    body?: string;
    path?: string;
  }): Promise<void>;
  /** List the notification topics this app subscribed the current viewer to. */
  list(): Promise<string[]>;
  /**
   * Subscribe the current viewer to a notification topic (e.g. `"post:42"`).
   * Works for anyone signed in. Success doesn't mean they will be notified,
   * and Maypop doesn't tell your app when they won't be.
   */
  subscribe(topic: string): Promise<void>;
  /** Unsubscribe the current viewer from a notification topic. */
  unsubscribe(topic: string): Promise<void>;
}

// #endregion capability:notify

/**
 * `window.maypop` — the frozen SDK surface.
 *
 * As capabilities are added they appear here as new namespaces. Fetch the
 * relevant section before using one; do not assume a method exists from its
 * name.
 */
interface Maypop {
  /**
   * Resolves after the host handshake and identity load complete. Idempotent —
   * safe to await repeatedly. ALWAYS await this before reading `user`/`mode` or
   * calling any capability; everything is null/unusable beforehand.
   *
   * ```js
   * await maypop.ready();
   * console.log("hello", maypop.user.username);
   * ```
   */
  ready(): Promise<void>;

  /** Which app instance this is. Null until `ready()`. See {@link MaypopAppContext}. */
  readonly app: MaypopAppContext | null;

  // #region capability:identity
  /** The current pseudonymous viewer. Null until `ready()`. See {@link MaypopUser}. */
  readonly user: MaypopUser | null;
  /**
   * "read-write" when the viewer may mutate (has `kv:write`), else
   * "read-only". A visitor who opened the app by its URL gets whatever that
   * URL grants — read-only for a `view` link, read-write for a `use` one —
   * except that a visitor with no account at all is always read-only, since a
   * write has to belong to somebody. Gate write UI on this, and listen for
   * `"modechange"` since it can flip at runtime.
   *
   * When it is "read-only", check {@link Maypop.signInRequired} before
   * settling for a view-only UI: it tells you whether signing in would make
   * this same viewer a writer.
   */
  readonly mode: MaypopMode;
  /** Granted scopes, for fine-grained capability sniffing (e.g. `"kv:write"`). */
  readonly permissions: string[];
  /**
   * True when `mode` is "read-only" ONLY because nobody is signed in: this
   * viewer opened the app by its URL without an account, and the link grants
   * writing to anyone who has one. Signing in through the same URL makes them
   * a writer. False when the viewer is already signed in, and false for an app
   * whose link is read-only for everybody — there, read-only is the answer and
   * a login would change nothing.
   *
   * It covers everything an account carries, not just writing: `ai:use` and
   * `mcp:use` are withheld from an account-less viewer too, and lifted by the
   * same sign-in.
   *
   * So when a capability is missing, this is what turns a dead end into an
   * offer: render your save / post / ask-the-AI control anyway, label it for
   * what it does, and call {@link Maypop.signIn} from it.
   *
   * ```js
   * if (maypop.mode === "read-only" && maypop.signInRequired) {
   *   saveBtn.textContent = "Sign in to save";
   *   saveBtn.onclick = () => maypop.signIn();
   * }
   * ```
   *
   * A write, or an AI or integration call, attempted anyway rejects with
   * `maypop/sign-in-required` (rather than `maypop/read-only` /
   * `maypop/forbidden`) and asks for the card on its own, so an app that
   * ignores all of this still leads somewhere. Discovery calls
   * (`ai.models()`, `mcp.servers()`, `mcp.tools()`) never raise it — they
   * answer, so you can build the offer before anyone presses anything.
   */
  readonly signInRequired: boolean;
  /**
   * True when the app is running top-level on its own hosted address (or
   * custom domain) outside the Maypop shell; false when embedded inside Maypop
   * web, mobile, or Studio.
   *
   * Inside Maypop, the surrounding shell already provides global account
   * controls, so apps should not add a duplicate header sign-in or sign-out
   * button. When `standalone` is `true`, there is no Maypop chrome, so apps can
   * offer subtle sign-in / sign-out controls for owners and members:
   *
   * ```js
   * if (maypop.standalone && maypop.user?.isAnonymous) {
   *   accountBtn.textContent = "Sign in";
   *   accountBtn.onclick = () => maypop.signIn();
   * } else if (maypop.standalone && !maypop.user?.isAnonymous) {
   *   accountBtn.textContent = "Sign out";
   *   accountBtn.onclick = () => maypop.signOut();
   * }
   * ```
   */
  readonly standalone: boolean;
  /**
   * Ask the host to open its sign-in card — for a "Sign in to save" control of
   * your own. Returns immediately and resolves nothing: signing in re-mints
   * the session and re-inits the app, so there is no result to await. Never
   * build a login screen inside the app; this is the only sign-in an app owns.
   */
  signIn(): void;
  /**
   * Sign out of this standalone app without signing out of Maypop itself.
   *
   * When {@link Maypop.standalone} is `true`, revokes the app's standalone
   * session and transitions back to an anonymous guest session (updating
   * `user`, `mode`, `permissions`, and `signInRequired`, and emitting
   * `"modechange"` if `mode` changed) — or `"revoked"` if the app refuses
   * anonymous guests. Resolves once the transition settles.
   *
   * Inside Maypop (`standalone === false`), resolves immediately as a no-op:
   * account sign-out belongs to the surrounding Maypop shell.
   */
  signOut(): Promise<void>;
  /**
   * The deep path this app was opened at — from a {@link MaypopLink.to} link,
   * a `share()` card, or a notification's `path` — else `null`. Set as soon
   * as the SDK loads, before `ready()`: use it as the initial screen or the
   * router's initial location so the app opens there in its first render,
   * rather than waiting for `ready()` and navigating. A HashRouter applies it
   * automatically.
   */
  readonly launchPath: string | null;
  // #endregion capability:identity

  // #region capability:kv
  /** The app's shared key-value store — one per app. See {@link MaypopKv}. */
  readonly kv: MaypopKv;
  // #endregion capability:kv

  // #region capability:drive
  /** The app's private storage — durable file storage. See {@link MaypopDrive}. */
  readonly drive: MaypopDrive;
  // #endregion capability:drive

  // #region capability:ai
  /** The app's AI gateway (chat, decisions, images, music, audio, voices, sound effects, transcription) — gated by `ai:use`. See {@link MaypopAi}. */
  readonly ai: MaypopAi;
  // #endregion capability:ai

  // #region capability:members
  /**
   * Everyone who can reach this app — pseudonymous ids, roles, and who is
   * online right now. Requires the `group:read` scope.
   *
   * One round-trip snapshot, not a live stream: call it again to refresh (on
   * focus, or after your own writes land). `connected` is a few-minute
   * activity heuristic, so poll it rather than trusting it as presence.
   *
   * ```js
   * const { members, guestCount } = await maypop.members();
   * const online = members.filter((m) => m.connected);
   * renderFaces(online, guestCount);
   * ```
   *
   * The roster is the app's audience: its author, the members of groups it is
   * shared with, and people it is shared with directly. It does not change with
   * how the current viewer opened the app.
   */
  members(): Promise<MaypopMemberList>;
  // #endregion capability:members

  // #region capability:apps
  /** Switch the viewer to another app by id. See {@link MaypopApps}. */
  readonly apps: MaypopApps;
  // #endregion capability:apps

  // #region capability:multiplayer
  /** Ephemeral live-session rooms over kv sync. See {@link MaypopMultiplayer}. */
  readonly multiplayer: MaypopMultiplayer;
  // #endregion capability:multiplayer

  // #region capability:agent
  /** Embedded conversational agent (chat + tool calling) — gated by `ai:use`. See {@link MaypopAgent}. */
  readonly agent: MaypopAgent;
  // #endregion capability:agent

  // #region capability:mcp
  /** Integrations available to this session — gated by `mcp:use`. See {@link MaypopMcp}. */
  readonly mcp: MaypopMcp;
  // #endregion capability:mcp

  // #region capability:link
  /** Deep links into this app, and preview metadata + real og:image for any URL. See {@link MaypopLink}. */
  readonly link: MaypopLink;
  // #endregion capability:link

  // #region capability:share
  /**
   * Open Maypop's Share card with the {@link MaypopLink.to} link for `path`,
   * a site-relative deep path (e.g. `"/item/42"`), and an optional `title` and
   * `text` to send with it. Pass a `path` whenever the person is sharing
   * something specific; omit it, or pass `"/"`, to share the app's main
   * screen, as in "Invite friends to play". The person can send it to a Maypop
   * chat, copy the link, or go on to the device's share sheet. On the app's own
   * public address there is no card: the browser's share sheet opens, or the
   * link is copied, so call this from a tap or click. To copy or share the link
   * from your own UI, call `maypop.link.to(path)` instead. Resolves once Maypop
   * has taken the request, whether or not the person goes on to share.
   *
   * With a `post`, a signed-in person can also post it to their feed, once they
   * confirm. `title` is at most 120 characters. `caption`, at most 500, shows as
   * the person's own words, so pass only what they typed. `blocks` shows stats,
   * with the same rules as on a card your app posts. In preview.
   *
   * Rejects with `maypop/invalid-path` for an invalid `path`,
   * `maypop/invalid-post` for an invalid `post`, or with
   * `maypop/share-unavailable` and a message written for end users when this
   * surface can't share (show it directly — a toast is ideal).
   */
  share(opts?: {
    path?: string;
    title?: string;
    text?: string;
    post?: {
      title: string;
      caption?: string;
      blocks?: {
        type: "stats";
        items: { label: string; value: number | string }[];
      }[];
    };
  }): Promise<void>;
  // #endregion capability:share

  // #region capability:haptics
  /** Short tactile feedback for key moments. Never throws. See {@link MaypopHaptics}. */
  readonly haptics: MaypopHaptics;
  // #endregion capability:haptics

  // #region capability:notify
  /**
   * Manage notification topic subscriptions for the current viewer
   * (`list()`, `subscribe(topic)`, `unsubscribe(topic)`), or invoke the legacy
   * direct-send signature on private apps without server functions.
   * See {@link MaypopNotify}.
   */
  readonly notify: MaypopNotify;
  // #endregion capability:notify

  // #region capability:functions
  /** Invoke and inspect this app's server functions. See {@link MaypopFunctions}. */
  readonly functions: MaypopFunctions;
  // #endregion capability:functions

  // #region capability:purchases
  /**
   * Selling is in preview for eligible apps on Maypop web. Other hosts
   * can return `unavailable`. Add a purchase flow only when the app's
   * author asks to sell something.
   *
   * Ask Maypop to sell the viewer one of this app's products. Maypop shows
   * its own sheet with the product, price and seller from its catalog, and
   * the buyer confirms and pays there; the app passes only the product's id
   * (or its SKU) and never sees payment details. Call it from a button the
   * viewer pressed.
   *
   * Never rejects for a business outcome: switch on the result's `status`.
   * Rejects only for a missing `productId`.
   *
   * ```js
   * const result = await maypop.purchase(product.id);
   * if (result.status === "purchased") unlock(result.product.sku);
   * else if (result.status === "unavailable") showNote(result.reason);
   * ```
   *
   * For a tier of one of the app's plans, call it even while the viewer
   * holds another tier: Maypop upgrades or downgrades their one
   * subscription, and a higher tier owns every lower tier's SKU.
   *
   * The result is for the UI. Paid data stays protected only when the app's
   * KV or Drive policy gates it on the SKU; read {@link Maypop.owned} to
   * decide what the UI shows.
   */
  purchase(productId: string): Promise<MaypopPurchaseResult>;
  /**
   * The products this app sells, with display prices. Resolves
   * `{ status: "unavailable", reason }` where this host can't sell, so show
   * no paywall rather than a broken one.
   */
  products(): Promise<MaypopProductList>;
  /**
   * The SKUs the viewer owns in this app. Listen for `"ownedchange"` and
   * call it again when a purchase lands, a subscription ends or a refund
   * takes access away.
   */
  owned(): Promise<MaypopOwnership>;
  // #endregion capability:purchases

  /**
   * `true` only inside a live thumbnail on a Maypop discovery card, where the
   * app runs without a session: `user` is `null`, KV reads return nothing and
   * other calls reject with `maypop/read-only`. `false` everywhere the app is
   * opened, which always has a real session.
   */
  readonly preview: boolean;
  /** In a template preview, KV edits and Drive changes last only until reload. */
  readonly session: { readonly isPreview: boolean };

  /**
   * The host UI's light/dark theme. The SDK mirrors it onto
   * `<html data-theme>` and `color-scheme` for you, so theme-aware app styles
   * can follow it — read this (and listen for `"themechange"`) only for
   * visuals you render yourself, e.g. picking canvas or chart colors.
   * Defaults to `"dark"` until the host's first report.
   *
   * An app that deliberately pins a single theme can opt out of the automatic
   * document mutation with `<html data-maypop-theme="manual">`; this property
   * and `"themechange"` still track the host.
   */
  readonly theme: MaypopTheme;

  /** Maypop's UI language as a base code, e.g. "pt". Defaults to the browser language or "en". */
  readonly language: string;

  /**
   * Tell the host which colour to glow behind the app, as `[r, g, b]` with
   * each channel 0–255. Pass `null` to hand the choice back to the host.
   *
   * The host otherwise picks the colour itself from the app's largest
   * video or image, or from its CSS backgrounds. It never reads a
   * `<canvas>`, so a canvas-drawn app (a game, a visualiser) glows its
   * page background unless it calls this. Call it whenever the scene's
   * dominant colour changes; repeats of a near-identical colour are free.
   *
   * ```js
   * maypop.setAmbientColor([24, 40, 96]); // night level
   * ```
   */
  setAmbientColor(rgb: [number, number, number] | null): void;

  /**
   * Hear about a KV write Maypop refused after it had applied on this device.
   * By the time this fires, the `set` or `delete` has settled and the refused
   * value is gone from `maypop.kv` and from every `subscribe` list, so use it to
   * undo anything your app keeps outside `maypop.kv`, or to put the value back
   * in a form. Maypop already tells the viewer, if the write came within two
   * seconds of something they did. If the rollback cannot sync within five
   * seconds, this stops waiting for it and the value stays until it can.
   *
   * ```js
   * maypop.on("writerefused", ({ key, value }) => restoreDraft(key, value));
   * ```
   */
  on(
    event: "writerefused",
    callback: (refusal: MaypopWriteRefusal) => void,
  ): () => void;
  /**
   * Subscribe to a lifecycle event. Returns an unsubscribe function.
   *
   * ```js
   * const off = maypop.on("modechange", () => render());
   * // later: off();
   * ```
   */
  on(event: MaypopEvent, callback: () => void): () => void;
}

/** The complete public SDK type exported by the npm package. */
export type MaypopSdk = Maypop;
