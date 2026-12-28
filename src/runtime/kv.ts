  // ----------------------------------------------------------------- kv ---
  // The app's shared store, one per app. Two implementations behind ONE public
  // surface (get/set/delete/list/subscribe):
  //   - networked session: a real Replicache client with a custom puller/pusher
  //     over /app-api/kv/{pull,push}, loaded lazily from /sdk/kv-v1.js (so the
  //     ~100KB runtime only downloads for apps that sync). The poke SSE stream
  //     drives `rep.pull()`.

  // Reserved key prefix for maypop.agent stored chat history (see the
  // `conversations` API below). Per-viewer (`~chat/{viewerId}/{id}`) and hidden
  // from generic kv reads so transcripts don't leak into subscribe("") apps.
  const CHAT_PREFIX = "~chat/";

  const {
    retireKv,
    pausePoke: pauseKvPoke,
    resumePoke: resumeKvPoke,
    resumeSubscriptions: resumeKvSubscriptions,
    reconnect: reconnectKv,
    reportStatus: reportKvStatus,
    ...kv
  } = (() => {
    // ---- networked engine (lazily-loaded Replicache chunk) ----
    let engine = null;
    let engineReady = null; // promise; created on first use, resolves to the engine
    let es = null; // poke EventSource
    let initialPullSent = false;
    let importFailures = 0;
    const pendingSubscriptions = new Set();
    const subscriptions = new Set();
    let epoch = 0;
    let reconnect = null;
    let syncStatus = null;

    function previewEngine(base) {
      const edits = new Map();
      const deleted = new Set();
      const listeners = new Set();
      const matches = (prefix, key) =>
        key.startsWith(prefix) &&
        [CHAT_PREFIX, "~mp/"].every(
          (reserved) =>
            !key.startsWith(reserved) || prefix.startsWith(reserved),
        );
      function merge(prefix, rows) {
        const visible = rows.filter(
          ({ key }) => !deleted.has(key) && !edits.has(key),
        );
        for (const row of edits.values()) {
          if (matches(prefix, row.key)) visible.push(structuredClone(row));
        }
        return visible.sort((a, b) =>
          a.key < b.key ? -1 : a.key > b.key ? 1 : 0,
        );
      }
      function notify(key) {
        for (const listener of listeners) listener(key);
      }
      return {
        ...base,
        get(key) {
          if (deleted.has(key)) return null;
          return edits.has(key)
            ? structuredClone(edits.get(key).value)
            : base.get(key);
        },
        async list(prefix) {
          return merge(prefix, await base.list(prefix));
        },
        set(key, value) {
          edits.set(key, {
            key,
            value: structuredClone(value),
            author: me.id,
            updatedAt: new Date().toISOString(),
          });
          deleted.delete(key);
          notify(key);
        },
        delete(key) {
          edits.delete(key);
          deleted.add(key);
          notify(key);
        },
        seed(key, value) {
          if (!deleted.has(key)) this.set(key, value);
        },
        subscribe(prefix, cb) {
          let snapshot = null;
          const listener = (key) => {
            if (snapshot && matches(prefix, key)) cb(merge(prefix, snapshot));
          };
          listeners.add(listener);
          const off = base.subscribe(prefix, (rows) => {
            snapshot = rows;
            cb(merge(prefix, rows));
          });
          return () => {
            listeners.delete(listener);
            off();
          };
        },
      };
    }

    function pausePoke() {
      clearTimeout(reconnect);
      es?.close();
      es = null;
    }

    function resumePoke() {
      if ((engine || engineReady) && !es && can("kv:read")) connectPoke();
    }

    function reconnectEngine() {
      resumePoke();
      engine?.reconnect?.();
    }

    // INTENT(each port the host offers hears whether writes are unsent): the host holds a new version of the app back while this is "pending".
    function reportStatus() {
      if (syncStatus)
        port?.postMessage({ type: "maypop:kv-status", status: syncStatus });
    }

    function retireKv() {
      clearPreviewFiles();
      epoch++;
      pausePoke();
      void engine?.close?.();
      engine = null;
      engineReady = null;
      initialPullSent = false;
      syncStatus = null;
      for (const reset of subscriptions) reset();
    }

    // Stable per (viewer × app instance): a reload rehydrates the same local
    // IndexedDB, and distinct viewers never share one. `me` is set by the time
    // the engine loads (start/methods await readyPromise first).
    function kvDbName() {
      const app = context?.appId || "app";
      return `maypop-kv-${app}-${me?.id ?? "anon"}${templatePreview ? "-preview" : ""}`;
    }

    function connectPoke() {
      if (
        !token?.token ||
        signOutState.status !== "idle" ||
        context?.kvPullIntervalMs != null
      )
        return;
      es?.close();
      es = new EventSource(
        context.apiBase +
          "/app-api/kv/poke?token=" +
          encodeURIComponent(token.token),
      );
      // A poke is only a hint, not a durable queue. Pull after every successful
      // (re)connect so writes committed while the stream was down—or between
      // the initial pull and the first connection—cannot leave this client
      // stale until some unrelated future write.
      // INTENT(a stream that opens before the first pull adds no second pull): that pull covers it.
      const stream = es;
      es.onopen = () => {
        if (es === stream && initialPullSent) engine?.poke();
      };
      es.onmessage = () => {
        if (es === stream) engine?.poke();
      };
      // The token in the stream URL expires; reconnect with the current one.
      es.onerror = () => {
        if (es !== stream) return;
        es?.close();
        es = null;
        if (signOutState.status !== "idle") return;
        // Reauthorization can intentionally close a stream when its policy
        // view changes. Pull before reconnecting so contractions clear rows
        // even when the replacement stream is not permitted.
        engine?.poke();
        reconnect = setTimeout(connectPoke, 2000);
      };
    }

    // Load + initialize the Replicache engine once. Resolves to the engine, or
    // null when there's no store to read (no kv:read scope).
    function loadEngine() {
      const current = epoch;
      if (!me) return Promise.resolve(null);
      engineReady ||= (async () => {
        if (!can("kv:read")) return null;
        if (!es) connectPoke();
        const mod = await retryStartup(
          async () => {
            // INTENT(a failed KV module load retries with a fresh URL): browsers can cache failed imports by URL.
            const suffix = importFailures ? `?retry=${importFailures}` : "";
            try {
              return await import(`${context.apiBase}/sdk/kv-v1.js${suffix}`);
            } catch (error) {
              importFailures++;
              throw error;
            }
          },
          (error) =>
            error?.name === "TypeError" ||
            error?.code === "ERR_MODULE_NOT_FOUND",
        );
        if (current !== epoch) return null;
        engine = mod.createKvEngine({
          apiBase: context.apiBase,
          dbName: kvDbName(),
          getToken: () => (current === epoch && token ? token.token : null),
          refreshToken: () =>
            current === epoch ? freshToken() : Promise.resolve(),
          getMemberId: () => (current === epoch ? (me?.id ?? null) : null),
          pullIntervalMs: context.kvPullIntervalMs,
          getLanguage: () => language,
          onSyncStatus: (status) => {
            if (current !== epoch) return;
            syncStatus = status;
            reportStatus();
          },
          onWriteRefused: (refusal) => {
            if (current !== epoch) return;
            for (const cb of listeners.writerefused) {
              try {
                cb(refusal);
              } catch (error) {
                console.error(error);
              }
            }
          },
        });
        if (templatePreview) engine = previewEngine(engine);
        initialPullSent = true;
        await engine.start();
        return current === epoch ? engine : null;
      })()
        .then((eng) => {
          if (current !== epoch) return null;
          attachSubscriptions(eng);
          return eng;
        })
        .catch((error) => {
          if (current === epoch) engineReady = null;
          throw error;
        });
      return engineReady;
    }

    function attachSubscriptions(eng) {
      if (!me || eng !== engine) return;
      const current = epoch;
      for (const attach of pendingSubscriptions) {
        pendingSubscriptions.delete(attach);
        Promise.resolve()
          .then(() => {
            if (current === epoch) attach(eng);
          })
          .catch(console.error);
      }
    }

    function resumeSubscriptions() {
      if (!pendingSubscriptions.size) return;
      readyPromise
        .then(() => {
          if (previewing) {
            for (const attach of pendingSubscriptions) attach(null);
            return;
          }
          if (me && pendingSubscriptions.size)
            return loadEngine().then(attachSubscriptions);
        })
        .catch(() => {
          // INTENT(a pending KV subscriber survives a failed init): the next init or online event resumes pending subscriptions.
        });
    }

    return {
      retireKv,
      pausePoke,
      resumePoke,
      resumeSubscriptions,
      reconnect: reconnectEngine,
      reportStatus,
      async start() {
        if (!can("kv:read")) return; // app without a store / scope
        await loadEngine();
      },
      async get(key) {
        await readyPromise;
        const eng = await loadEngine();
        return eng ? eng.get(key) : null;
      },
      async set(key, value) {
        const actor = writeActor();
        await readyPromise;
        if (!templatePreview || !can("kv:read"))
          requireWrite("kv:write", "save changes");
        const eng = await loadEngine();
        if (eng) await eng.set(key, value, actor);
      },
      async delete(key) {
        const actor = writeActor();
        await readyPromise;
        if (!templatePreview || !can("kv:read"))
          requireWrite("kv:write", "delete data");
        const eng = await loadEngine();
        if (eng) await eng.delete(key, actor);
      },
      async seed(prefix, entries) {
        const rows = Object.entries(entries);
        for (const [key] of rows) {
          if (!key.startsWith(prefix))
            throw new TypeError(
              `maypop.kv.seed: "${key}" does not start with "${prefix}"`,
            );
        }
        await readyPromise;
        const canSeed = () =>
          can("kv:read") && (templatePreview || can("kv:write"));
        if (!canSeed()) return;
        const current = epoch;
        const eng = await loadEngine();
        if (!eng) return;
        await eng.synced();
        if (current !== epoch || !canSeed()) return;
        if ((await eng.list(prefix)).length) return;
        await Promise.all(rows.map(([key, value]) => eng.seed(key, value)));
      },
      async list(opts) {
        await readyPromise;
        const prefix = opts?.prefix ?? "";
        const eng = await loadEngine();
        return eng ? eng.list(prefix) : [];
      },
      subscribe(prefix, cb) {
        let subscription = { status: "pending" };
        const attach = (eng) => {
          if (subscription.status === "cancelled") return;
          if (!eng) {
            cb([]);
            return;
          }
          const current = epoch;
          const off = eng.subscribe(prefix, (rows) => {
            if (current === epoch) cb(rows);
          });
          if (subscription.status === "cancelled") off();
          else subscription = { status: "active", off };
        };
        const reset = () => {
          if (subscription.status === "active") subscription.off();
          subscription = { status: "pending" };
          pendingSubscriptions.add(attach);
          cb([]);
        };
        subscriptions.add(reset);
        pendingSubscriptions.add(attach);
        resumeSubscriptions();
        return () => {
          subscriptions.delete(reset);
          const previous = subscription;
          subscription = { status: "cancelled" };
          pendingSubscriptions.delete(attach);
          if (previous.status === "active") previous.off();
        };
      },
    };
  })();

  // ------------------------------------------------------- app cache worker
  // Registers `/_maypop-sw.js` (served on this app's own origin — see
  // `app_hosts.rs` on the backend) so `drive.imageUrl()` can hand it
  // `/_upload/{cid}` requests instead of doing its own IndexedDB dance. The
  // worker does cache-first for a plain GET but still intercepts (without
  // caching) a `Range` GET, so unlike the IndexedDB path alone, this one is
  // also safe for video/audio seeking. Registration MUST happen from here,
  // not from wherever this script's bytes were fetched from — service worker
  // registration requires the script to be same-origin with the registering
  // document, and this script executes in the app's own iframe origin
  // regardless of where its bytes came from.
  //
  // Falls back to the IndexedDB path when unsupported: registering a service
  // worker from inside a SANDBOXED iframe (even with `allow-same-origin`) has
  // an inconsistent history across engines — confirmed working in both
  // Chromium and Safari; Firefox unverified. `imageUrl()` never depends on
  // this having succeeded, but every failure path logs why, so the exact
  // cause is diagnosable from a browser's own console instead of just "it
  // didn't work".
  let cacheWorkerReady = null;
  function ensureCacheWorker() {
    if (!("serviceWorker" in navigator)) {
      // Distinguishes "API unavailable in this context" from "available but
      // registration rejected" (the catch below) — the two look identical
      // from the outside (imageUrl() falls back either way) but point at
      // different root causes.
      console.warn(
        "maypop: serviceWorker not available in this context (sandboxed iframe?) -- drive.imageUrl() will use the IndexedDB fallback",
      );
      return Promise.resolve(null);
    }
    cacheWorkerReady ||= navigator.serviceWorker
      .register("/_maypop-sw.js")
      .then(async (reg) => {
        if (!navigator.serviceWorker.controller) {
          // Bounded: an engine that registers but never fires
          // controllerchange (rather than cleanly rejecting) would otherwise
          // hang this promise forever — and, transitively, every
          // `imageUrl()` call, since it awaits this.
          const tookControl = await Promise.race([
            new Promise((resolve) => {
              navigator.serviceWorker.addEventListener(
                "controllerchange",
                () => resolve(true),
                { once: true },
              );
            }),
            new Promise((resolve) => setTimeout(() => resolve(false), 5000)),
          ]);
          if (!tookControl) {
            console.warn(
              "maypop: cache worker registered but never took control (no controllerchange within 5s) -- drive.imageUrl() will use the IndexedDB fallback",
            );
            return null;
          }
        }
        pushCacheWorkerConfig();
        return reg;
      })
      .catch((e) => {
        console.warn(
          "maypop: cache worker registration failed (" +
            e?.name +
            ": " +
            e?.message +
            ") -- drive.imageUrl() will use the IndexedDB fallback",
        );
        return null;
      });
    return cacheWorkerReady;
  }

  // Push the current token to the worker whenever it's set or rotated. The
  // worker can also be evicted and restarted independently of this page —
  // see the `maypop:request-config` reply below for that case.
  function pushCacheWorkerConfig() {
    if (!token?.token || !navigator.serviceWorker?.controller) return;
    navigator.serviceWorker.controller.postMessage({
      type: "maypop:config",
      apiBase: context.apiBase,
      token: token.token,
    });
  }

  if (typeof navigator !== "undefined" && navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener("message", (e) => {
      if (e.data?.type !== "maypop:request-config" || !e.ports[0]) return;
      e.ports[0].postMessage(
        token?.token ? { apiBase: context.apiBase, token: token.token } : null,
      );
    });
  }

