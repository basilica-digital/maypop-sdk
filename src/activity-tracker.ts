// @ts-nocheck -- Runs as an injected classic script with deliberately tiny globals.
(() => {
  const host = window.parent;
  const startedAt = Date.now();
  const PING_MS = 2000;
  const RAGE_WINDOW_MS = 800;
  const RAGE_RADIUS_SQ = 900;
  const RAGE_MIN_CLICKS = 3;
  const MAX_ERRORS = 5;
  const MAX_ROUTE_CHARS = 120;
  const MAX_MESSAGE_CHARS = 200;
  const MAX_FRAME_CHARS = 160;
  const MEDIA_SAMPLE_MS = 2000;
  const GESTURES = ["pointerdown", "touchstart", "keydown", "wheel"];

  let port = null;
  let currentToken = null;
  let last = 0;
  let lastMedia = 0;
  let flushTimer = null;
  let ttfiRecorded = false;
  let pendingTtfiMs = null;
  let pendingInteractions = 0;
  let pendingRageClicks = 0;
  let pendingEngaged = false;
  let pendingTrustedInput = false;
  let pendingDirty = true;
  let pendingErrors = Object.create(null);
  let pendingErrorCount = 0;
  let recentClicks = [];
  let currentRoute = readRoute();
  let pendingRoutes = [{ route: currentRoute, engaged: false }];
  let pendingCurrentRouteEngaged = false;
  const MAX_ROUTES = 10;

  function isDynamicSegment(seg) {
    if (!seg) return false;
    if (/^\d+$/.test(seg)) return true;
    if (
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        seg,
      )
    )
      return true;
    return seg.length >= 8 && /^[0-9a-f]+$/i.test(seg);
  }

  function normalizeRoute(raw) {
    const path = String(raw || "").split(/[?#]/)[0];
    const parts = path.split("/");
    const out = [];
    for (let i = 0; i < parts.length; i++) {
      const seg = parts[i];
      if (!seg) continue;
      out.push(isDynamicSegment(seg) ? ":id" : seg);
    }
    return `/${out.join("/")}`.slice(0, MAX_ROUTE_CHARS);
  }

  function readRoute() {
    if (typeof location === "undefined" || !location) return "/";
    const hash = typeof location.hash === "string" ? location.hash : "";
    if (hash.indexOf("#/") === 0) return normalizeRoute(hash.slice(1));
    return normalizeRoute(location.pathname || "/");
  }

  function scrubWord(word) {
    const urlAt = word.indexOf("://");
    let urlStart = -1;
    if (urlAt !== -1) {
      urlStart = 0;
      for (let i = urlAt - 1; i >= 0; i--) {
        if (!/[A-Za-z0-9+.-]/.test(word.charAt(i))) {
          urlStart = i + 1;
          break;
        }
      }
    }
    const queryAt = word.indexOf("?");
    let start = -1;
    let replacement = "";
    if (urlStart !== -1 && (queryAt === -1 || urlStart <= queryAt)) {
      start = urlStart;
      replacement = "<url>";
    } else if (queryAt !== -1) {
      start = queryAt;
      replacement = "";
    }
    if (start === -1) return word;
    const tail = word.slice(start);
    const trimmed = tail.replace(/[)\]}"'`,.;:!]+$/, "");
    const trailing = tail.slice(trimmed.length);
    return word.slice(0, start) + replacement + trailing;
  }

  function scrubText(raw, maxChars) {
    const words = String(raw || "")
      .trim()
      .split(/\s+/);
    if (words.length === 1 && !words[0]) return "";
    for (let i = 0; i < words.length; i++) {
      words[i] = scrubWord(words[i]);
    }
    return words.join(" ").slice(0, maxChars);
  }

  function extractTopFrame(stack) {
    if (typeof stack !== "string" || !stack) return "";
    const lines = stack.split("\n");
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line) continue;
      if (i === 0 && /Error\b/.test(line) && lines.length > 1) continue;
      return scrubText(line, MAX_FRAME_CHARS);
    }
    return "";
  }

  function hashFingerprint(text) {
    let h = 2166136261;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return `e_${(h >>> 0).toString(16)}`;
  }

  function recordError(name, message, frame) {
    const cleanName = scrubText(name || "Error", 40);
    const cleanMsg = scrubText(message || cleanName, MAX_MESSAGE_CHARS);
    const cleanFrame = scrubText(frame || "", MAX_FRAME_CHARS);
    const normalized = `${cleanName}|${cleanMsg}|${cleanFrame}`
      .replace(/\b[0-9a-f]{8,}\b/gi, ":id")
      .replace(/\b\d+\b/g, ":n");
    const fp = hashFingerprint(normalized);
    if (pendingErrors[fp]) {
      pendingErrors[fp].count += 1;
    } else if (pendingErrorCount < MAX_ERRORS) {
      pendingErrors[fp] = {
        fingerprint: fp,
        message: cleanMsg,
        frame: cleanFrame || undefined,
        count: 1,
      };
      pendingErrorCount += 1;
    }
    pendingDirty = true;
    scheduleFlush();
  }

  function drainErrors() {
    const out = [];
    for (const fp in pendingErrors) {
      out.push(pendingErrors[fp]);
    }
    pendingErrors = Object.create(null);
    pendingErrorCount = 0;
    return out;
  }

  function markRouteEngaged() {
    if (pendingRoutes.length > 0) {
      pendingRoutes[pendingRoutes.length - 1].engaged = true;
    } else {
      pendingCurrentRouteEngaged = true;
    }
  }

  function clearClicks() {
    recentClicks.length = 0;
  }

  function flush() {
    if (flushTimer !== null && typeof clearTimeout === "function") {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
    if (!pendingDirty || !port || !currentToken) return;
    const now = Date.now();
    if (last > 0 && now - last < PING_MS) {
      if (typeof setTimeout === "function") {
        flushTimer = setTimeout(flush, PING_MS - (now - last));
      }
      return;
    }
    last = now;
    const token = currentToken;
    currentToken = null;
    const payload = {
      type: "maypop:activity",
      token,
      interactions: pendingInteractions,
      rageClicks: pendingRageClicks,
      engaged: pendingEngaged,
      trustedInput: pendingTrustedInput,
      ttfiMs: pendingTtfiMs,
      route: currentRoute,
      routeEngaged: pendingCurrentRouteEngaged,
      routes: pendingRoutes.slice(),
      errors: drainErrors(),
    };
    pendingInteractions = 0;
    pendingRageClicks = 0;
    pendingEngaged = false;
    pendingTrustedInput = false;
    pendingTtfiMs = null;
    pendingCurrentRouteEngaged = false;
    pendingRoutes = [];
    pendingDirty = false;
    try {
      port.postMessage(payload);
    } catch {}
  }

  function scheduleFlush() {
    if (!port || !currentToken) return;
    flush();
  }

  function onInit(e) {
    if (
      e.source !== host ||
      e.data?.type !== "maypop:activity-init" ||
      !e.ports[0]
    )
      return;
    e.stopImmediatePropagation?.();
    if (port) {
      try {
        port.close();
      } catch {}
    }
    port = e.ports[0];
    currentToken = null;
    last = 0;
    port.onmessage = (m) => {
      if (m.data && m.data.type === "maypop:activity-token") {
        currentToken = m.data.token;
        if (pendingDirty) flush();
      }
    };
  }
  addEventListener("message", onInit, true);

  function sayHello() {
    if (!host || host === window) return;
    try {
      host.postMessage({ type: "maypop:activity-hello" }, "*");
    } catch {}
  }
  sayHello();
  addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    currentRoute = readRoute();
    pendingRoutes = [{ route: currentRoute, engaged: false }];
    pendingCurrentRouteEngaged = false;
    pendingDirty = true;
    sayHello();
  });

  function noteDeliberate(e) {
    const now = Date.now();
    pendingInteractions += 1;
    // INTENT(only a person's own gestures are reported as trusted input): browsers also trust the input, change and submit events that a script's click() or requestSubmit() causes.
    if (e?.isTrusted && GESTURES.includes(e.type)) pendingTrustedInput = true;
    pendingEngaged = true;
    markRouteEngaged();
    pendingDirty = true;
    if (!ttfiRecorded) {
      ttfiRecorded = true;
      pendingTtfiMs = Math.max(0, now - startedAt);
    }
    if (e && e.type === "pointerdown") {
      const x = typeof e.clientX === "number" ? e.clientX : 0;
      const y = typeof e.clientY === "number" ? e.clientY : 0;
      const next = [];
      for (let i = 0; i < recentClicks.length; i++) {
        const c = recentClicks[i];
        const dx = c.x - x;
        const dy = c.y - y;
        if (now - c.t <= RAGE_WINDOW_MS && dx * dx + dy * dy <= RAGE_RADIUS_SQ)
          next.push(c);
      }
      next.push({ x, y, t: now });
      if (next.length >= RAGE_MIN_CLICKS) {
        pendingRageClicks += 1;
        recentClicks = [];
      } else {
        recentClicks = next;
      }
    }
    scheduleFlush();
  }

  function noteScroll() {
    clearClicks();
    pendingEngaged = true;
    markRouteEngaged();
    pendingDirty = true;
    scheduleFlush();
  }

  function noteMediaPlay(e) {
    const target = e?.target;
    if (
      target?.tagName &&
      target.tagName !== "AUDIO" &&
      target.tagName !== "VIDEO"
    )
      return;
    pendingEngaged = true;
    markRouteEngaged();
    pendingDirty = true;
    lastMedia = Date.now();
    scheduleFlush();
  }

  function noteMediaTimeUpdate(e) {
    const now = Date.now();
    if (now - lastMedia < MEDIA_SAMPLE_MS) return;
    const target = e?.target;
    if (target) {
      if (
        target.tagName &&
        target.tagName !== "AUDIO" &&
        target.tagName !== "VIDEO"
      )
        return;
      if (target.paused || target.ended) return;
    }
    lastMedia = now;
    pendingEngaged = true;
    markRouteEngaged();
    pendingDirty = true;
    scheduleFlush();
  }

  function onRouteChange() {
    const next = readRoute();
    if (next === currentRoute) return;
    currentRoute = next;
    if (pendingRoutes.length < MAX_ROUTES) {
      pendingRoutes.push({ route: next, engaged: false });
    }
    clearClicks();
    pendingDirty = true;
    scheduleFlush();
  }

  [
    "pointerdown",
    "keydown",
    "input",
    "change",
    "submit",
    "touchstart",
    "wheel",
  ].forEach((t) => {
    addEventListener(t, noteDeliberate, { capture: true, passive: true });
  });
  addEventListener("scroll", noteScroll, { capture: true, passive: true });
  addEventListener("play", noteMediaPlay, { capture: true, passive: true });
  addEventListener("timeupdate", noteMediaTimeUpdate, {
    capture: true,
    passive: true,
  });

  addEventListener("error", (e) => {
    const err = e?.error;
    const name = err?.name || "Error";
    const msg = e?.message || err?.message || "Script error";
    const frame =
      extractTopFrame(err?.stack) ||
      (e?.filename
        ? scrubText(`${e.filename}:${e.lineno || 0}`, MAX_FRAME_CHARS)
        : "");
    recordError(name, msg, frame);
  });

  addEventListener("unhandledrejection", (e) => {
    const reason = e?.reason;
    const name = reason?.name || "UnhandledRejection";
    const msg =
      typeof reason === "string"
        ? reason
        : reason?.message || "Unhandled rejection";
    const frame = extractTopFrame(reason?.stack);
    recordError(name, msg, frame);
  });

  if (typeof history !== "undefined" && history) {
    for (const method of ["pushState", "replaceState"]) {
      const orig = history[method];
      if (typeof orig !== "function") continue;
      try {
        history[method] = function (...args) {
          const res = orig.apply(this, args);
          onRouteChange();
          return res;
        };
      } catch {}
    }
  }
  addEventListener("popstate", onRouteChange);
  addEventListener("hashchange", onRouteChange);

  if (
    typeof MutationObserver === "function" &&
    typeof document !== "undefined" &&
    document?.documentElement
  ) {
    try {
      new MutationObserver(clearClicks).observe(document.documentElement, {
        childList: true,
        subtree: true,
        attributes: true,
        characterData: true,
      });
    } catch {}
  }
})();
