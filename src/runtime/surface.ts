  // --------------------------------------------------------------- surface
  const functions = Object.freeze({
    async list() {
      await readyPromise;
      return api("GET", "/functions");
    },
    async invoke(name, payload) {
      await readyPromise;
      if (typeof name !== "string" || !name.trim()) {
        throw err("maypop/error", "functions.invoke: name is required");
      }
      return api(
        "POST",
        `/functions/${encodeURIComponent(name)}/invoke`,
        payload === undefined ? {} : payload,
        false,
        true,
        undefined,
        undefined,
        true,
      );
    },
    async status(executionId) {
      await readyPromise;
      if (typeof executionId !== "string" || !executionId.trim()) {
        throw err("maypop/error", "functions.status: executionId is required");
      }
      return api(
        "GET",
        `/functions/executions/${encodeURIComponent(executionId)}`,
        undefined,
        false,
        true,
      );
    },
    async stats(filter) {
      await readyPromise;
      const params = new URLSearchParams();
      if (filter && typeof filter === "object") {
        if (typeof filter.function === "string" && filter.function.length > 0) {
          params.set("function", filter.function);
        }
        if (typeof filter.user === "string" && filter.user.length > 0) {
          params.set("user", filter.user);
        }
        if (typeof filter.days === "number" && Number.isFinite(filter.days)) {
          params.set("days", String(Math.trunc(filter.days)));
        }
      }
      const query = params.toString();
      return api(
        "GET",
        query ? `/functions/stats?${query}` : "/functions/stats",
      );
    },
  });

  window.maypop = Object.freeze({
    /** Resolves after the host handshake + identity load. Idempotent. */
    ready: () => readyPromise,

    get app() {
      return context
        ? {
            id: context.appId,
            // The same id, under the two names this SDK exposed before apps
            // had one. Deliberately absent from `v1.d.ts`: that file is what
            // the studio writes new apps against, and nothing new should
            // learn these. They stay at runtime forever, because bundles
            // built against them are immutable and still run.
            publicationId: context.appId,
            templateId: context.appId,
          }
        : null;
    },
    /** The current viewer (pseudonymous id). Available after ready(). */
    get user() {
      return me;
    },
    /** "read-write" | "read-only" */
    get mode() {
      return mode();
    },
    session: Object.freeze({
      get isPreview() {
        return templatePreview;
      },
    }),
    get preview() {
      return previewing;
    },
    get language() {
      return language;
    },
    /** The host UI's theme ("light" | "dark"). Updates live — see "themechange". */
    get theme() {
      return theme ?? "dark";
    },
    /**
     * Glow colour for the host, `[r, g, b]` 0–255, or null to let the host
     * sample. Handed to the injected ambient-palette reporter, which owns
     * posting to the host.
     */
    setAmbientColor(rgb) {
      if (
        rgb !== null &&
        !(
          Array.isArray(rgb) &&
          rgb.length === 3 &&
          rgb.every((c) => typeof c === "number" && c >= 0 && c <= 255)
        )
      ) {
        throw new TypeError(
          "setAmbientColor: expected [r, g, b] with 0-255 channels, or null",
        );
      }
      dispatchEvent(new CustomEvent("maypop:ambient-color", { detail: rgb }));
    },
    /** Granted scopes, for capability sniffing. */
    get permissions() {
      return scopes();
    },
    /**
     * True when `mode` is "read-only" ONLY because nobody is signed in —
     * signing in through this same URL would make the session read-write.
     * False for a viewer who is already signed in, and for an app that is
     * read-only for everyone (nothing to unlock).
     *
     * Use it to turn a dead read-only state into an offer: show your save /
     * post / edit control and label it "Sign in to save", then call
     * `maypop.signIn()` from it.
     */
    get signInRequired() {
      return signInRequired;
    },
    get standalone() {
      return isStandalone();
    },
    /**
     * Ask the host to open its sign-in card. Returns immediately: signing in
     * re-mints the session and re-inits this app, so there is nothing here to
     * await.
     */
    signIn: requestSignIn,
    signOut: requestSignOut,

    /**
     * The path this app was opened at, when launched from a deep-linked
     * notification (the `path` you passed to `maypop.notify`). `null` on a
     * normal open. Read it once at startup to route your initial screen —
     * with a HashRouter it is already applied as `location.hash`.
     */
    launchPath,

    kv,

    drive,

    ai,

    mcp,

    link,

    share,

    haptics,

    agent,

    /**
     * Everyone who can reach this app, with pseudonymous ids, roles, and
     * connected flags, plus a count of live anonymous share-link viewers:
     * { members: [{ id, username, role, avatarUrl, connected }], guestCount }.
     * Replaces maypop.group.members().
     */
    members: fetchMembers,

    /**
     * DEPRECATED namespace, kept only so published bundles keep running. A
     * group is launch context, not something an app belongs to, so none of
     * this describes the app:
     *   - info()    inert; a neutral { name: "Group" } placeholder
     *   - members() moved to maypop.members(), which this now aliases
     *   - openSettings() still works, but it is a host action about the
     *     group's own UI, not about this app
     * All of it is gone from v1.d.ts so new apps never learn it.
     */
    group: {
      info: fetchGroupInfo,
      members: fetchMembers,
      openSettings: openGroupSettings,
    },

    apps,

    multiplayer,

    notify,

    functions,

    /** Ask Maypop's own sheet to sell one product; see "purchases". */
    purchase,
    /** The app's products with display prices, or why there are none. */
    products,
    /** The SKUs the viewer owns; re-read on "ownedchange". */
    owned,

    on(event, cb) {
      listeners[event]?.add(cb);
      return () => listeners[event]?.delete(cb);
    },
  });

  // Start the kv engine once identity is in.
  readyPromise.then(() => kv.start()).catch(() => {});
})();
