  // ----------------------------------------------------------------- state
  let port = null;
  let context = null; // { appId, apiBase }
  // The deep-link fragment the host put in the iframe URL — the path of a
  // `link.to()` link, a `share()` card, or a `notify({ path })`. Captured once
  // at load, before any in-app router rewrites location.hash.
  const launchPath = location.hash ? location.hash.slice(1) : null;
  let token = null; // { token, expiresIn, scopes }
  let me = null; // /app-api/me response
  // Read-only *because* nobody is signed in — signing in would grant writes.
  let signInRequired = false;
  let previewing = false;
  let templatePreview = false;

  function setPreviewMode(mode) {
    const next = mode === "template_sandbox";
    if (templatePreview === next) return;
    templatePreview = next;
    retireKv();
  }
  function baseLanguage(tag) {
    if (typeof tag !== "string") return null;
    return (
      /^([a-z]{2})(?:-[a-z0-9]{1,8})*$/i.exec(tag)?.[1].toLowerCase() ?? null
    );
  }
  let language = baseLanguage(globalThis.navigator?.language) ?? "en";
  let theme = null; // host UI theme; null until the host first reports it
  let refreshTimer = null;
  const listeners = {
    sessionchange: new Set(),
    modechange: new Set(),
    revoked: new Set(),
    themechange: new Set(),
    languagechange: new Set(),
    ownedchange: new Set(),
    writerefused: new Set(),
  };

  // A real gesture arms one sign-in prompt, consumed when it fires, so a write
  // retry loop (or an on-mount seed write) can't re-nag before the next gesture.
  let promptArmed = false;
  try {
    const armPrompt = () => {
      promptArmed = true;
    };
    for (const type of ["pointerdown", "keydown"]) {
      window.addEventListener(type, armPrompt, {
        capture: true,
        passive: true,
      });
    }
  } catch {
    // No window (non-browser host).
  }

  const PERSON_ACTION_MS = 2000;
  let lastPersonActionAt = Number.NEGATIVE_INFINITY;
  const writeActor = () =>
    Date.now() - lastPersonActionAt < PERSON_ACTION_MS ? "person" : "app";
  for (const type of [
    "pointerdown",
    "pointerup",
    "pointercancel",
    "keydown",
    "click",
    "submit",
    "input",
    "change",
    "drop",
  ]) {
    window.addEventListener(
      type,
      (event) => {
        if (!event?.isTrusted) return;
        lastPersonActionAt =
          type === "pointercancel" ? Number.NEGATIVE_INFINITY : Date.now();
      },
      { capture: true, passive: true },
    );
  }

  let boot = { status: "waiting" };
  let standalone = { status: "idle" };
  let signOutSequence = 0;
  let generation = 0;
  let signOutState = { status: "idle" };
  const STANDALONE_RETRY_BASE_MS = 5000;
  const STANDALONE_RETRY_MAX_MS = 30000;
  let standaloneRetryTimer = null;
  let standaloneRetryDelay = STANDALONE_RETRY_BASE_MS;
  let readiness = newReadiness();
  let readyPromise = readiness.promise;

  function newReadiness() {
    let resolveReady = null;
    let rejectReady = null;
    const promise = new Promise((resolve, reject) => {
      resolveReady = resolve;
      rejectReady = reject;
    });
    promise.catch(() => {});
    return { promise, resolve: resolveReady, reject: rejectReady };
  }

  async function retryStartup(attempt, isTransient) {
    for (let delay = 100; ; delay *= 2) {
      try {
        return await attempt();
      } catch (error) {
        if (delay > 400 || !isTransient(error)) throw error;
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  const err = (code, message) => {
    const e = new Error(message || code);
    e.code = code;
    return e;
  };

  const emit = (event) =>
    listeners[event]?.forEach((cb) => {
      cb();
    });

  const scopes = () => {
    return token ? token.scopes.split(" ") : [];
  };
  const can = (scope) => scopes().includes(scope);
  // `kv:write-trial` (an anonymous guest on a `use` app) reads as writable so
  // the app stays interactive; the write itself is still refused and prompts.
  const mode = () =>
    can("kv:write") || can("kv:write-trial") ? "read-write" : "read-only";

  const isStandalone = () =>
    typeof context?.standalone === "boolean"
      ? context.standalone
      : isStandaloneTopLevel() && (!port || !!window.__maypopStandaloneBridge);

  // ------------------------------------------------------------- sign-in gate
  // Ask the host to open its own sign-in card. No payload: the copy on that
  // card is the host's, and an app — untrusted content — must never get to
  // put words on it.
  const requestSignIn = () => {
    if (port) {
      port.postMessage({ type: "maypop:sign-in" });
      return;
    }
    if (standalone.status !== "active") return;
    const url = standalone.signInUrl;
    if (!url) return;
    try {
      location.assign(url);
    } catch {}
  };

  function finishPendingSignOut(error, reconnect = true) {
    if (signOutState.status !== "pending") return;
    const { settle, timer } = signOutState;
    signOutState = { status: "idle" };
    clearTimeout(timer);
    if (reconnect) resumeKvPoke();
    settle(error);
  }

  function signOutPath() {
    return `${appMount()}/_maypop/auth/sign-out`;
  }

  function revokeSession() {
    generation++;
    clearTimeout(refreshTimer);
    clearStandaloneRetry();
    standalone = { status: "revoked" };
    token = null;
    me = null;
    signInRequired = false;
    templatePreview = false;
    retireKv();
    emit("revoked");
  }

  async function updateSession(next, viewer, required, prev = mode()) {
    const current = ++generation;
    // INTENT(a reconnect that names no viewer never uploads another viewer's writes): the saved viewer stands until the new token's own is known.
    const reconnected = token?.token === "" && !!next.token;
    const needsIdentity = !isValidMe(viewer) && (isStandalone() || reconnected);
    const keepViewer = needsIdentity && (me?.isAnonymous || reconnected);
    const installToken = () => {
      if (typeof required === "boolean") signInRequired = required;
      if ("previewMode" in next) setPreviewMode(next.previewMode);
      setToken(next);
    };
    if (!keepViewer) installToken();
    if (needsIdentity) {
      if (me && !keepViewer) {
        me = null;
        retireKv();
      }
      try {
        viewer = await bootstrap(next);
        if (!isValidMe(viewer)) throw err("maypop/error", "invalid viewer");
      } catch (error) {
        if (generation === current) {
          if (keepViewer && isTransientBootstrapError(error)) {
            scheduleRefreshRetry();
          } else {
            revokeSession();
          }
        }
        throw error;
      }
      if (generation !== current) throw err("maypop/error", "session replaced");
    }
    if (isValidMe(viewer)) {
      const changed = me && viewer.id !== me.id;
      if (keepViewer) installToken();
      me = viewer;
      if (changed) retireKv();
    }
    flushTokenWaiters();
    resumeKvSubscriptions();
    if (reconnected) reconnectKv();
    emit("sessionchange");
    if (mode() !== prev) emit("modechange");
  }

  async function signOutDirect() {
    const current = ++generation;
    standalone.refreshing = null;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 10000);
    try {
      const res = await fetch(signOutPath(), {
        method: "POST",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (current !== generation) throw err("maypop/error", "session replaced");
      if (!res.ok) {
        if (res.status >= 400 && res.status < 500 && res.status !== 408) {
          revokeSession();
          return;
        }
        const error = err(
          "maypop/error",
          `POST /_maypop/auth/sign-out -> ${res.status}`,
        );
        error.status = res.status;
        throw error;
      }
      const data = await res.json();
      if (current !== generation) throw err("maypop/error", "session replaced");
      if (!data?.token) {
        revokeSession();
        return;
      }
      const signInUrl =
        trustedHttpUrl(data.appUrl) || trustedHttpUrl(data.context?.appUrl);
      if (standalone.status === "active" && signInUrl) {
        standalone.signInUrl = signInUrl;
      }
      await updateSession(
        { ...data.token, previewMode: data.previewMode },
        data.me,
        data.signInRequired === true,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  const requestSignOut = () => {
    if (!isStandalone()) return Promise.resolve();
    if (signOutState.status !== "idle") return signOutState.promise;
    if (port) {
      let settle = null;
      const promise = new Promise((resolve, reject) => {
        settle = (error) => {
          if (error) reject(error);
          else resolve();
        };
      });
      const timer = setTimeout(() => {
        finishPendingSignOut(err("maypop/error", "sign-out timed out"));
      }, 10000);
      const signOutId = ++signOutSequence;
      signOutState = { status: "pending", promise, settle, timer, signOutId };
      pauseKvPoke();
      port.postMessage({ type: "maypop:sign-out", signOutId });
      return promise;
    }
    if (standalone.status !== "active") return Promise.resolve();
    pauseKvPoke();
    const promise = signOutDirect().finally(() => {
      if (
        signOutState.status === "direct" &&
        signOutState.promise === promise
      ) {
        signOutState = { status: "idle" };
        resumeKvPoke();
      }
    });
    signOutState = { status: "direct", promise };
    return promise;
  };

  // Tell the host the viewer is out of AI credits, so it can explain that an
  // app's AI runs on the viewer's own account and offer the way to more. No
  // payload, for the same reason as the sign-in card; the host decides how
  // often to show it.
  const reportAiLimit = () => {
    if (port) port.postMessage({ type: "maypop:ai-limit" });
    else if (standalone.status === "active")
      showAiLimitNotice({
        maypopUrl: standalone.signInUrl,
        appId: context?.appId,
      });
  };

  // The sign-in half of every capability refusal, shared by the guards below.
  //
  // An account-less guest's token carries only the reader scopes — the server
  // caps it there whatever the app's link access grants — so writes, AI,
  // integrations and multiplayer all end up refused. The question this answers
  // is whether signing in would change that: the host sets `signInRequired`
  // exactly when it would, and only then is a login card worth raising. An app
  // whose link grants `view` withholds the same things from everybody, so it
  // falls through to its caller's plain refusal and nobody is interrupted by a
  // prompt that would not help them.
  //
  // Returns (does nothing) when a sign-in is not the answer; the caller then
  // throws whatever its own refusal is.
  function refuseUntilSignedIn(action) {
    if (!signInRequired) return;
    // Always refused (thrown below); only the prompt is rationed to one per gesture.
    if (promptArmed) {
      promptArmed = false;
      requestSignIn();
    }
    throw err("maypop/sign-in-required", `sign in to ${action}`);
  }

  // Refuse a write with the reason that tells the app what to do about it.
  function requireWrite(scope, action) {
    if (can(scope)) return;
    refuseUntilSignedIn(action);
    throw err("maypop/read-only", "this session is read-only");
  }

  // ---------------------------------------------------------------- theme
  // Mirror the host's UI theme onto the document so app styles (`data-theme`)
  // and native form controls (`color-scheme`) follow it with no app code.
  // An app that deliberately pins one theme opts out of the document mutation
  // with <html data-maypop-theme="manual">; `maypop.theme` and "themechange"
  // still track the host so it can react its own way if it wants.
  function applyTheme(t) {
    if ((t !== "light" && t !== "dark") || t === theme) return;
    theme = t;
    if (document.documentElement.dataset.maypopTheme !== "manual") {
      document.documentElement.dataset.theme = t;
      document.documentElement.style.colorScheme = t;
    }
    emit("themechange");
  }

  // Theme arrives as a plain window message — not over the handshake port —
  // so it works before init completes and for apps that skip the SDK.
  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source === window.parent && d?.type === "maypop:theme")
      applyTheme(d.theme);
    if (e.source === window.parent && d?.type === "maypop:language") {
      const next = baseLanguage(d.language);
      if (next && next !== language) {
        language = next;
        emit("languagechange");
      }
    }
  });

  // -------------------------------------------------------------- handshake
  // Every init is adopted, newest port wins (see the re-init note in the
  // header). Window messages arrive in order, so both sides converge on the
  // last channel: we end on the last init the host posted, the host ends on
  // the last ack we sent (same channel).
  function failStandaloneBridge(info) {
    if (port) return;
    const error = err(
      typeof info?.code === "string" ? info.code : "maypop/forbidden",
      typeof info?.message === "string"
        ? info.message
        : "guest session refused",
    );
    if (typeof info?.status === "number") error.status = info.status;
    boot = { status: "failed", error };
    readiness.reject(error);
  }

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (
      e.source === window.parent &&
      isStandaloneTopLevel() &&
      d?.type === "maypop:standalone-error"
    ) {
      failStandaloneBridge(d);
    }
  });

  function startPreview(d) {
    if (!previewing) {
      if (port || token || boot.status !== "waiting") return;
      previewing = true;
      context = normalizeContext(d.context);
      boot = { status: "ready" };
      readiness.resolve();
    }
    try {
      window.parent.postMessage({ type: "maypop:ready", preview: true }, "*");
    } catch {}
  }

  const noSession = () =>
    previewing
      ? err("maypop/read-only", "this preview is read-only")
      : err("maypop/revoked", "session revoked");

  window.addEventListener("message", (e) => {
    const d = e.data;
    if (e.source === window.parent && d?.type === "maypop:preview") {
      startPreview(d);
      return;
    }
    if (e.source !== window.parent || d?.type !== "maypop:init" || !e.ports[0])
      return;
    if (previewing) {
      previewing = false;
      boot = { status: "waiting" };
      readiness = newReadiness();
      readyPromise = readiness.promise;
    }
    generation++;
    const reinit = boot.status === "ready" || port !== null;
    finishPendingSignOut(err("maypop/error", "session replaced"), false);
    const prevMode = reinit ? mode() : null;
    if (port) {
      port.close();
      settlePurchasesOnReinit();
      settleMcpConnectsOnReinit();
    }
    port = e.ports[0];
    clearStandaloneRetry();
    standalone = { status: "idle" };
    // Normalize the host's context onto one id. A host older than this SDK
    // still sends the two legacy names — the SDK is served from the API and
    // can be newer than the page embedding it.
    context = normalizeContext(d.context);

    // Whether a sign-in is what stands between this viewer and writing. Set
    // for a signed-out guest of an app whose link access is `use`; off for a
    // member session, for an app that is read-only for everyone, and for any
    // host that predates the flag.
    setPreviewMode(d.previewMode);
    signInRequired = d.signInRequired === true;

    if (boot.status !== "ready") setToken(d.token);
    ensureCacheWorker();

    port.onmessage = (m) => {
      if (port !== e.ports[0]) return;
      const msg = m.data;
      if (!msg) return;
      const pending = signOutState;
      const matches =
        pending.status === "pending" && pending.signOutId === msg.signOutId;
      if (msg.type === "maypop:sign-out-error") {
        if (matches)
          finishPendingSignOut(err("maypop/error", "sign-out failed"));
      } else if (msg.type === "maypop:token") {
        if ((!token && !matches) || (pending.status === "pending" && !matches))
          return;
        updateSession(msg, msg.me, msg.signInRequired).then(
          () => {
            if (matches && pending === signOutState) finishPendingSignOut();
          },
          (error) => {
            if (matches && pending === signOutState)
              finishPendingSignOut(error);
          },
        );
      } else if (msg.type === "maypop:revoked") {
        if (token) revokeSession();
        finishPendingSignOut(
          matches ? undefined : err("maypop/revoked", "session revoked"),
        );
      } else {
        // Host replies to port-delegated requests (maypop.apps.open acks,
        // purchases).
        routeHostMessage(msg);
        routePurchaseMessage(msg);
        routeMcpConnectMessage(msg);
      }
    };
    port.start?.();
    port.postMessage({ type: "maypop:ready" });
    reportKvStatus();

    if (boot.status === "ready") {
      void updateSession(d.token, d.me, signInRequired, prevMode).catch(
        () => {},
      );
    } else {
      startBootstrap(d.me);
      if (reinit) flushTokenWaiters();
      resumeKvSubscriptions();
    }
  });

  window.addEventListener("online", () => {
    if (
      !port &&
      !token &&
      isStandaloneTopLevel() &&
      !window.__maypopStandaloneBridge &&
      (boot.status !== "failed" || isTransientBootstrapError(boot.error))
    ) {
      clearStandaloneRetry();
      void bootstrapStandalone();
    } else if (
      boot.status === "failed" &&
      isTransientBootstrapError(boot.error)
    ) {
      startBootstrap();
    }
    resumeKvSubscriptions();
  });

  function normalizeContext(ctx) {
    return ctx
      ? {
          ...ctx,
          appId: ctx.appId ?? ctx.publicationId ?? ctx.templateId,
        }
      : ctx;
  }

  function isStandaloneTopLevel() {
    try {
      return window.self === window && window.top === window;
    } catch {
      return false;
    }
  }

  function appMount() {
    return typeof window.__maypopMount === "string"
      ? window.__maypopMount.replace(/\/$/, "")
      : "";
  }

  function guestSessionPath() {
    return `${appMount()}/_maypop/guest-session`;
  }

  // INTENT(a guest on a direct standalone slug link shares that link cleanly and still signs in on Maypop): a slug host or custom domain is the app's clean public address, while a host named by the app id is not one to hand out.
  function standaloneContext(ctx) {
    const mount = appMount();
    let origin = null;
    try {
      origin = new URL(location.origin);
    } catch {
      return ctx;
    }
    if (typeof ctx?.appId !== "string") return ctx;
    const label = mount
      ? mount.split("/").pop()
      : origin.hostname.split(".")[0];
    if (label.toLowerCase() === ctx.appId.toLowerCase()) return ctx;
    return { ...ctx, appUrl: `${origin.origin}${mount}/` };
  }

  async function fetchGuestSession() {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 5000);
    try {
      const res = await fetch(guestSessionPath(), {
        method: "POST",
        credentials: "same-origin",
        signal: controller.signal,
      });
      if (!res.ok) {
        const error = err(
          res.status >= 400 && res.status < 500
            ? "maypop/forbidden"
            : "maypop/error",
          `POST /_maypop/guest-session -> ${res.status}`,
        );
        error.status = res.status;
        throw error;
      }
      return await res.json();
    } finally {
      clearTimeout(timer);
    }
  }

  function clearStandaloneRetry() {
    if (standaloneRetryTimer !== null) {
      clearTimeout(standaloneRetryTimer);
      standaloneRetryTimer = null;
    }
  }

  function scheduleStandaloneRetry() {
    clearStandaloneRetry();
    const delay = standaloneRetryDelay;
    standaloneRetryDelay = Math.min(
      standaloneRetryDelay * 2,
      STANDALONE_RETRY_MAX_MS,
    );
    standaloneRetryTimer = setTimeout(() => {
      standaloneRetryTimer = null;
      void bootstrapStandalone();
    }, delay);
  }

  async function bootstrapStandalone() {
    if (port || standalone.status !== "idle") return;
    clearStandaloneRetry();
    standalone = { status: "booting" };
    try {
      const data = await retryStartup(
        fetchGuestSession,
        isTransientBootstrapError,
      );
      if (port) {
        if (standalone.status === "booting") standalone = { status: "idle" };
        return;
      }
      if (!data?.token || !data?.context) {
        throw err("maypop/error", "invalid guest session response");
      }
      standaloneRetryDelay = STANDALONE_RETRY_BASE_MS;
      standalone = {
        status: "active",
        refreshing: null,
        signInUrl: trustedHttpUrl(data.context.appUrl),
      };
      context = normalizeContext(standaloneContext(data.context));
      signInRequired = data.signInRequired === true;
      setPreviewMode(data.previewMode);
      setToken(data.token);
      ensureCacheWorker();
      startBootstrap(data.me);
      directCheckout().resume();
      resumeKvSubscriptions();
    } catch (error) {
      if (standalone.status === "booting") standalone = { status: "idle" };
      if (port) return;
      boot = { status: "failed", error };
      readiness.reject(error);
      if (isTransientBootstrapError(error)) {
        scheduleStandaloneRetry();
      }
    }
  }

  function refreshStandalone() {
    if (standalone.status !== "active") return;
    if (signOutState.status === "direct") return;
    const current = generation;
    if (standalone.refreshing) return standalone.refreshing;
    const req = fetchGuestSession()
      .then((data) => {
        if (current !== generation || !data?.token) return;
        return updateSession(
          { ...data.token, previewMode: data.previewMode },
          data.me,
          data.signInRequired === true,
        );
      })
      .catch((error) => {
        if (current !== generation) return;
        if (error?.status >= 400 && error?.status < 500) {
          revokeSession();
        } else if (token) {
          scheduleRefreshRetry();
        }
      })
      .finally(() => {
        if (standalone.status === "active" && standalone.refreshing === req) {
          standalone.refreshing = null;
        }
      });
    standalone.refreshing = req;
    return req;
  }

  // Announce ourselves to the host the moment the init listener above is
  // registered. The host's blind retry loop alone is a race: on a slow mobile
  // load the SDK can come up after the host's retry window has lapsed, leaving
  // the app stuck on its own loading state with no recovery. A hello tells the
  // host "an SDK is listening NOW — (re)send init". Carries no data, so "*" is
  // fine; the host validates the source window before reacting.
  const sayHello = () => {
    if (window.parent === window) return;
    try {
      window.parent.postMessage({ type: "maypop:hello" }, "*");
    } catch {
      // Sandboxed parents can throw on postMessage; the host's own retry
      // loop still covers us.
    }
  };
  if (isStandaloneTopLevel()) {
    if (!window.__maypopStandaloneBridge) {
      void bootstrapStandalone();
    } else if (window.__maypopStandaloneBridgeError) {
      failStandaloneBridge(window.__maypopStandaloneBridgeError);
    }
  } else {
    sayHello();
  }
  // A bfcache restore can resurrect the page holding a dead port (the host
  // side re-ran its handshake or the channel didn't survive suspension);
  // re-announce so the host re-inits with a fresh channel — newest port wins
  // on both sides, so a redundant hello is harmless.
  window.addEventListener("pageshow", (e) => {
    if (e.persisted && !isStandaloneTopLevel()) sayHello();
  });
  // Mobile webviews throttle/suspend background timers hard enough that the
  // host's retry loop can lapse while this page loads hidden; re-announce on
  // return to visible if init never arrived.
  document.addEventListener("visibilitychange", () => {
    if (
      document.visibilityState === "visible" &&
      !port &&
      !isStandaloneTopLevel()
    )
      sayHello();
  });

  // INTENT(an offline init reads and writes KV without a request, then a real token starts sync): a host with only a saved launch sends `offline: true` with an empty token.
  function setToken(t) {
    token = { token: t.token, expiresIn: t.expiresIn, scopes: t.scopes };
    clearTimeout(refreshTimer);
    if (!t.token) return;
    // Ask the host for a fresh token a minute before this one dies.
    const lead = Math.max((t.expiresIn - 60) * 1000, 5000);
    refreshTimer = setTimeout(requestRefresh, lead);
    pushCacheWorkerConfig();
  }

  const tokenWaiters = new Set();
  function scheduleRefreshRetry() {
    clearTimeout(refreshTimer);
    refreshTimer = setTimeout(requestRefresh, 15000);
  }
  function requestRefresh() {
    if (!token) return;
    if (port) {
      port.postMessage({ type: "maypop:refresh" });
    } else if (standalone.status === "active") {
      void refreshStandalone();
    }
  }
  function flushTokenWaiters() {
    tokenWaiters.forEach((r) => {
      r();
    });
    tokenWaiters.clear();
  }
  function freshToken() {
    // Wait (briefly) for the host to answer a refresh request.
    return new Promise((resolve, reject) => {
      const onToken = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        tokenWaiters.delete(onToken);
        reject(err("maypop/no-token", "token refresh timed out"));
      }, 10000);
      tokenWaiters.add(onToken);
      requestRefresh();
    });
  }

  function isValidMe(viewer) {
    return !!(
      viewer &&
      typeof viewer === "object" &&
      typeof viewer.id === "string"
    );
  }

  function startBootstrap(inlineMe) {
    const hasInlineMe = isValidMe(inlineMe);
    if (boot.status === "ready") return;
    if (boot.status === "loading" && !hasInlineMe) return;
    if (boot.status === "failed") {
      readiness = newReadiness();
      readyPromise = readiness.promise;
    }
    const finish = (viewer) => {
      me = viewer;
      boot = { status: "ready" };
      readiness.resolve();
    };
    if (hasInlineMe) {
      finish(inlineMe);
      return;
    }
    const attempt = { status: "loading", port };
    boot = attempt;
    bootstrap().then(
      (viewer) => {
        if (boot === attempt) finish(viewer);
      },
      (error) => {
        if (boot !== attempt) return;
        boot = { status: "waiting" };
        if (port !== attempt.port) {
          startBootstrap();
          return;
        }
        boot = { status: "failed", error };
        readiness.reject(error);
      },
    );
  }

  async function bootstrap(candidate) {
    const current = generation;
    return retryStartup(async () => {
      if (candidate && current !== generation)
        throw err("maypop/error", "session replaced");
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        return await api(
          "GET",
          "/me",
          undefined,
          false,
          false,
          controller.signal,
          candidate,
        );
      } finally {
        clearTimeout(timer);
      }
    }, isTransientBootstrapError);
  }

  function isTransientBootstrapError(error) {
    return (
      error?.name === "TypeError" ||
      error?.name === "AbortError" ||
      error?.status === 408 ||
      error?.status >= 500 ||
      error?.code === "maypop/no-token"
    );
  }

  // ------------------------------------------------------------------ http
  // `mapCodes` opts the new name-addressed drive surface into actionable
  // 404/409 errors without changing the behavior of existing SDK endpoints.
  async function api(
    method,
    path,
    body,
    retried,
    mapCodes,
    signal,
    candidate,
    allowRateLimited,
  ) {
    const credential = candidate ?? token;
    if (!credential) throw noSession();
    const res = await fetch(`${context.apiBase}/app-api${path}`, {
      method,
      signal,
      headers: {
        Authorization: `Bearer ${credential.token}`,
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    if (res.status === 401 && !retried && !candidate) {
      await freshToken();
      return api(
        method,
        path,
        body,
        true,
        mapCodes,
        signal,
        undefined,
        allowRateLimited,
      );
    }
    if (res.status === 401) throw err("maypop/revoked", "session revoked");
    if (res.status === 403)
      throw err("maypop/forbidden", await refusalMessage(res));
    if (allowRateLimited && res.status === 429) {
      const limited = await res.json().catch(() => null);
      if (
        limited &&
        typeof limited === "object" &&
        limited.status === "rate_limited"
      ) {
        return limited;
      }
    }
    if (!res.ok) {
      const error = await apiError(res, `${method} ${path}`, mapCodes);
      if (signal) error.status = res.status;
      throw error;
    }
    if (res.status === 200 && method !== "DELETE") return res.json();
    return null;
  }

  async function errorBody(res) {
    const body = await res.json().catch(() => null);
    const e = body?.error;
    const detail =
      typeof e === "string"
        ? e
        : (e?.message ??
          (typeof body?.message === "string" ? body.message : null));
    const code = typeof e?.code === "string" ? e.code : body?.code;
    return { detail, code: typeof code === "string" ? code : null };
  }

  async function refusalMessage(res) {
    const { detail, code } = await errorBody(res);
    return typeof detail === "string" && detail && code !== "forbidden"
      ? detail
      : "You do not have access to this";
  }

  // Build a useful error from a non-OK response. The backend proxies provider
  // errors verbatim ({ error: { code, message } }) and wraps its own as
  // { error: "...", code? } — surface whichever message exists, and give the
  // two actionable failures their own codes so apps can react instead of
  // showing a generic error:
  //   - 402 / "quota_exceeded" -> "maypop/ai-limit": the user is out of AI
  //     credits (or their plan doesn't cover the call). The host is told so it
  //     can offer an upgrade; the app shows an "out of AI credits" state and
  //     never auto-retries.
  //   - content moderation -> "maypop/ai-blocked": offer a "rephrase / try
  //     again" path.
  async function apiError(res, what, mapCodes) {
    const { detail, code } = await errorBody(res);
    if (mapCodes && res.status === 404) {
      return err("maypop/not-found", detail || `${what} -> 404`);
    }
    if (mapCodes && res.status === 409) {
      return err("maypop/conflict", detail || `${what} -> 409`);
    }
    if (code === "integration_unavailable") {
      return err(
        "maypop/integration-unavailable",
        detail || "Integration unavailable",
      );
    }
    if (code === "storage_quota_exceeded") {
      return err(
        "maypop/storage-full",
        detail ||
          "This app's storage is full — free up space or upgrade your plan.",
      );
    }
    if (code === "sandbox_capability_unavailable") {
      return err(
        "maypop/unsupported",
        detail ||
          "This capability is not available in the local Maypop sandbox.",
      );
    }
    if (code === "quota_exceeded") {
      reportAiLimit();
      return err(
        "maypop/ai-limit",
        "Out of AI credits — more arrive tomorrow, or upgrade your plan.",
      );
    }
    const blocked =
      /sensitive/i.test(code ?? "") || /sensitive/i.test(detail ?? "");
    return err(
      blocked ? "maypop/ai-blocked" : "maypop/error",
      detail || `${what} -> ${res.status}`,
    );
  }

