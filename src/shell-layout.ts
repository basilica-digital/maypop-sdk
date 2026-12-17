// @ts-nocheck -- Part of the shell host script (host.ts), compiled as an isolated browser script.
/** Sizes the app frame to the visible viewport and keeps it sized. */
export function fitAppFrame(frameHost) {
  // iOS standalone PWAs: 100vh / 100dvh under-report and leave a black gap
  // above the home indicator. Set --shell-height from the real visible
  // height (innerHeight, or visualViewport in browser tabs). CSS pads the
  // host by env(safe-area-inset-*) so shell-bg fills notch/home-indicator
  // and the iframe never paints under them — same contract as Maypop's
  // mobile shell (global-layout + fullscreen app overlay).
  function isStandaloneDisplay() {
    return (
      window.matchMedia("(display-mode: standalone)").matches ||
      window.matchMedia("(display-mode: fullscreen)").matches ||
      window.matchMedia("(display-mode: minimal-ui)").matches ||
      window.navigator.standalone === true
    );
  }

  /** env(safe-area-inset-top) as resolved px — frame-host's padding-top. */
  function resolvedSafeAreaTop() {
    if (!frameHost) return 0;
    const v = parseFloat(window.getComputedStyle(frameHost).paddingTop);
    return Number.isFinite(v) ? v : 0;
  }

  function layoutAppFrame() {
    const root = document.documentElement;
    const vv = window.visualViewport;
    let top = 0;
    let height: number;
    if (isStandaloneDisplay() || !vv) {
      height = window.innerHeight;
      // iOS web clips installed while the shell advertised
      // "black-translucent" keep it forever (the meta is snapshotted at
      // Add-to-Home-Screen). In that full-bleed mode WebKit's layout
      // viewport — and innerHeight — under-report by roughly status bar +
      // home indicator: the black strip. The webview truly covers the
      // screen there (safe-area-inset-top > 0 is the tell; inset webviews
      // report 0), so size from the physical screen instead.
      if (window.navigator.standalone === true && resolvedSafeAreaTop() > 0) {
        const landscape = window.matchMedia("(orientation: landscape)").matches;
        const screenH = landscape
          ? Math.min(window.screen.width, window.screen.height)
          : Math.max(window.screen.width, window.screen.height);
        if (Number.isFinite(screenH)) height = Math.max(height, screenH);
      }
    } else {
      // Browser tab: follow the visual viewport (URL/toolbars).
      top = vv.offsetTop;
      height = vv.height;
    }
    root.style.setProperty("--shell-height", `${Math.round(height)}px`);
    if (frameHost) {
      frameHost.style.top = `${Math.round(top)}px`;
    }
    renderLayoutDebug(height);
  }

  // ?shellDebug=1 → on-device geometry readout (this bug class is only
  // reproducible on installed phone PWAs, where there's no devtools).
  const layoutDebugEl = (() => {
    if (!new URLSearchParams(window.location.search).has("shellDebug")) {
      return null;
    }
    const el = document.createElement("pre");
    el.style.cssText =
      "position:fixed;left:8px;bottom:8px;z-index:9;margin:0;padding:6px 8px;" +
      "font:11px/1.4 ui-monospace,monospace;background:rgba(0,0,0,0.7);" +
      "color:#4ade80;border-radius:8px;pointer-events:none;white-space:pre;";
    document.body.appendChild(el);
    return el;
  })();

  function renderLayoutDebug(height) {
    if (!layoutDebugEl) return;
    const vv = window.visualViewport;
    layoutDebugEl.textContent = [
      `shell-height ${Math.round(height)}`,
      `innerH ${window.innerHeight} screen ${window.screen.width}x${window.screen.height}`,
      `vv ${vv ? `${Math.round(vv.height)}@${Math.round(vv.offsetTop)}` : "n/a"}`,
      `sat ${resolvedSafeAreaTop()} standalone ${isStandaloneDisplay()} navStandalone ${window.navigator.standalone === true}`,
    ].join("\n");
  }

  layoutAppFrame();
  window.addEventListener("resize", layoutAppFrame);
  // PWA resume / bfcache restore / launch-time geometry settling on iOS can
  // move innerHeight without a resize event.
  window.addEventListener("pageshow", layoutAppFrame);
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") layoutAppFrame();
  });
  window.addEventListener("load", () => {
    window.setTimeout(layoutAppFrame, 100);
  });
  window.addEventListener("orientationchange", () => {
    // iOS fires orientationchange before innerHeight settles.
    window.setTimeout(layoutAppFrame, 100);
    window.setTimeout(layoutAppFrame, 300);
  });
  if (window.visualViewport) {
    window.visualViewport.addEventListener("resize", layoutAppFrame);
    window.visualViewport.addEventListener("scroll", layoutAppFrame);
  }
  try {
    window
      .matchMedia("(display-mode: standalone)")
      .addEventListener("change", layoutAppFrame);
  } catch {
    /* older browsers */
  }
}
