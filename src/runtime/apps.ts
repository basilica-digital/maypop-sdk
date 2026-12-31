  function trustedHttpUrl(raw) {
    if (typeof raw !== "string") return null;
    try {
      const url = new URL(raw);
      return url.protocol === "https:" || url.protocol === "http:"
        ? url.href
        : null;
    } catch {
      return null;
    }
  }

  // --------------------------------------------------------------- link ---
  // Server-side link unfurling: hand the backend a URL and get back preview
  // metadata (title, description, a real image, site name, favicon). Apps run
  // cross-origin in a sandboxed iframe and can't fetch a third-party page (or
  // its og:image) themselves, so this is the platform's way to turn a
  // web-search result URL into a picture + link card. Gated by identity:read,
  // which every session (member or guest) holds.

  const link = {
    to(path) {
      if (!context) {
        throw err("maypop/not-ready", "link.to: await maypop.ready() first");
      }
      if (typeof context.appUrl !== "string") {
        throw err(
          "maypop/unsupported",
          "link.to: this host does not provide app links",
        );
      }
      if (path === undefined || path === "/") return context.appUrl;
      if (!isLaunchPath(path)) {
        throw err(
          "maypop/invalid-path",
          'link.to: path must be a site-relative string like "/item/42"',
        );
      }
      return deepLink(new URL(context.appUrl), path);
    },
    /**
     * Fetch link-preview metadata for a URL, resolving with
     * `{ url, title?, description?, image?, siteName?, favicon? }` — `url` is
     * the final URL after redirects; every other field is best-effort (a page
     * may expose none). `image` is an absolute URL (og:image / Twitter card),
     * which is how you get a REAL picture for a web-search result: search
     * returns article URLs, unfurl one to read its og:image. Rejects
     * "maypop/error" for an invalid/blocked URL (only public http/https hosts
     * are allowed) or a page that isn't HTML.
     */
    async unfurl(url) {
      await readyPromise;
      if (typeof url !== "string" || !url.trim())
        throw err("maypop/error", "unfurl requires a URL");
      return api("POST", "/unfurl", { url: url.trim() });
    },
  };

  // INTENT(links an app builds on its slug host open it there by its fragment): the app's own host opens a deep path from its fragment, which the runtime reads as `launchPath`; Maypop's page reads what follows `/p`. Resolving the path first keeps its dot segments inside the app's address.
  function deepLink(base, path) {
    if (base.origin === location.origin) base.hash = path;
    else {
      const inner = new URL(path, base.origin);
      base.pathname = `${base.pathname.replace(/\/$/, "")}/p${inner.pathname}`;
      base.search = [base.search.slice(1), inner.search.slice(1)]
        .filter(Boolean)
        .join("&");
      base.hash = inner.hash;
    }
    return base.href;
  }

  const FRAME_PARAMS = ["v", "reload", "shell"];

  function parseUrl(raw, base) {
    try {
      return new URL(raw, base);
    } catch {
      return null;
    }
  }

  // INTENT(an app sharing its own location shares the Maypop link with its path in the address): the frame's address carries the host's cache and reload parameters and its document path, none of which open the app for someone else.
  function surfaceUrl(raw) {
    const url = parseUrl(raw, location.href);
    if (!url || !hasWebOrigin() || url.origin !== location.origin) return raw;
    url.pathname = url.pathname.replace(/\/index\.html$/, "/");
    for (const name of FRAME_PARAMS) url.searchParams.delete(name);
    const base = parseUrl(context?.appUrl);
    if (!base || base.origin === location.origin) return url.href;
    for (const [name, value] of url.searchParams) {
      base.searchParams.append(name, value);
    }
    const hashPath = url.hash.slice(1);
    if (isLaunchPath(hashPath)) return deepLink(base, hashPath);
    base.hash = url.hash;
    return base.href;
  }

  function hasWebOrigin() {
    return /^https?:\/\//.test(location.origin);
  }

  function surfaceText(text) {
    if (typeof text !== "string" || !hasWebOrigin()) return text;
    const origin = location.origin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const own = new RegExp(`${origin}[^\\s"'<>]*`, "g");
    return text.replace(own, (match) => {
      const tail = /[.,;:!?)\]]+$/.exec(match)?.[0] ?? "";
      return surfaceUrl(match.slice(0, match.length - tail.length)) + tail;
    });
  }

  function surfaceShareData(data) {
    if (!data || typeof data !== "object") return data;
    const out = { ...data };
    if (typeof data.url === "string") out.url = surfaceUrl(data.url);
    if (typeof data.text === "string") out.text = surfaceText(data.text);
    return out;
  }

  function wrapMethod(owner, name, rewrite) {
    try {
      const target = owner();
      const original = target?.[name];
      if (typeof original !== "function") return;
      Object.defineProperty(target, name, {
        configurable: true,
        writable: true,
        value: function (arg, ...rest) {
          return original.call(this, rewrite(arg), ...rest);
        },
      });
    } catch {
      return;
    }
  }

  wrapMethod(() => navigator, "share", surfaceShareData);
  wrapMethod(() => navigator.clipboard, "writeText", surfaceText);

  // --------------------------------------------------------------- apps ---
  // DEPRECATED namespace, retained only so published bundles keep running.
  //
  // This enumerated the *group's* published apps, which made an app's view of
  // the world depend on which door its viewer came through — the same app in
  // two groups saw two different rosters, and outside a group it saw nothing.
  // list()/subscribe() are now inert (always []); open() still works, since a
  // bundle may hold an id of its own, but nothing hands ids out. The
  // whole namespace is gone from v1.d.ts so new apps never learn it.
  //
  // Opening is host-side navigation, so it rides the handshake port: we post
  // maypop:open-app and the host validates the target, switches its UI to it,
  // and replies done/error keyed by request id — see the header. Hosts that
  // predate the message (or surfaces that can't switch apps, like share-link
  // guest pages) never reply, so open() also fails on a timeout instead of
  // hanging forever.
  const OPEN_APP_TIMEOUT_MS = 10_000;
  const STANDALONE_UUID =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  let standaloneOpenInFlight = false;

  const apps = {
    /**
     * DEPRECATED, and inert: always resolves to []. This listed the *group's*
     * published apps, which made an app's view of the world depend on the door
     * its viewer came through. Kept callable so published bundles keep running
     * (they already handle the empty list — that was the documented
     * behaviour); removed from v1.d.ts so new apps never learn it.
     */
    async list() {
      await readyPromise;
      return [];
    },
    /**
     * DEPRECATED, and inert: fires once with [] and never again, since list()
     * is now constant. Delivered asynchronously so callers that unsubscribe
     * synchronously still see nothing after their teardown, and with no poll
     * timer or window listeners left behind. Removed from v1.d.ts.
     */
    subscribe(cb) {
      if (typeof cb !== "function") {
        throw err("maypop/error", "subscribe requires a callback");
      }
      let stopped = false;
      void readyPromise.then(() => {
        if (stopped) return;
        try {
          cb([]);
        } catch (_) {
          /* app callback errors are the app's problem, not ours */
        }
      });
      return () => {
        stopped = true;
      };
    },
    /**
     * Ask the host to switch to another app. `id` is an app id. Resolves once
     * the host accepts; rejects with "maypop/app-not-found" for an unknown
     * target or "maypop/unsupported" when this surface can't switch apps
     * (including hosts that never reply — timeout).
     *
     * DEPRECATED along with the rest of this namespace, and removed from
     * v1.d.ts, but still wired to the host: list() hands out no ids,
     * so only a published bundle holding one of its own can reach it.
     */
    async open(id) {
      await readyPromise;
      if (typeof id !== "string" || !id.trim())
        throw err("maypop/error", "open requires an app id");
      const app = id.trim();
      if (!port && standalone.status === "active") {
        if (standaloneOpenInFlight) {
          throw err("maypop/error", "an open is already in progress");
        }
        if (!STANDALONE_UUID.test(app)) {
          throw err(
            "maypop/app-not-found",
            "no such app, or you can't open it",
          );
        }
        standaloneOpenInFlight = true;
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 8_000);
        try {
          const data = await api(
            "GET",
            `/apps/${encodeURIComponent(app)}/resolve`,
            undefined,
            false,
            true,
            controller.signal,
          );
          const url = trustedHttpUrl(data?.url);
          if (!url) {
            throw err("maypop/error", "could not check the app; try again");
          }
          try {
            location.assign(url);
          } catch {}
          return;
        } catch (cause) {
          if (cause?.code === "maypop/not-found" || cause?.status === 404) {
            throw err(
              "maypop/app-not-found",
              "no such app, or you can't open it",
            );
          }
          throw err("maypop/error", "could not check the app; try again");
        } finally {
          clearTimeout(timer);
          standaloneOpenInFlight = false;
        }
      }
      return new Promise((resolve, reject) => {
        if (!port)
          return reject(
            previewing ? noSession() : err("maypop/error", "no host channel"),
          );
        const reqId = `open-${aiSeq++}`;
        const timer = setTimeout(() => {
          aiPending.delete(reqId);
          reject(
            err(
              "maypop/unsupported",
              "the host did not respond — opening apps is not supported here",
            ),
          );
        }, OPEN_APP_TIMEOUT_MS);
        aiPending.set(reqId, {
          resolve: (v) => {
            clearTimeout(timer);
            resolve(v);
          },
          reject: (e) => {
            clearTimeout(timer);
            reject(e);
          },
          mode: "open-app",
        });
        try {
          port.postMessage({ type: "maypop:open-app", id: reqId, app });
        } catch (e) {
          clearTimeout(timer);
          aiPending.delete(reqId);
          reject(
            err("maypop/error", `failed to reach host: ${e?.message || e}`),
          );
        }
      });
    },
  };

