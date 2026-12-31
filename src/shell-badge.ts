import MAYPOP_MARK from "../brand/mark-tiny.svg";

const SVG_NS = "http://www.w3.org/2000/svg";

const MAYPOP_BACKDROP = { dark: "#08090b", light: "#ece9e6" };
const LEAVE_MS = 200;
const LEAVE_EASE = "cubic-bezier(0.16, 1, 0.3, 1)";
const CANVAS_RADIUS = 14;
const DESK_RAIL = 68;
const DESK_BAR = 52;
const DESK_GUTTER = 6;
const DESK_CANVAS = {
  top: DESK_GUTTER + DESK_BAR,
  right: DESK_GUTTER,
  bottom: DESK_GUTTER,
  left: DESK_RAIL,
};
const PHONE_CANVAS_GUTTER = 6;
const PHONE_QUERY = "(max-width: 767px)";
const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

const BADGE_CSS = `
:host { all: initial; }
.pill {
  display: flex;
  align-items: stretch;
  height: 32px;
  border-radius: 9px;
  background: #141414;
  border: 1px solid rgba(255, 255, 255, 0.14);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28), 0 1px 3px rgba(0, 0, 0, 0.2);
  font: 500 12px/1 system-ui, -apple-system, "Segoe UI", sans-serif;
  letter-spacing: -0.005em;
  color: #fff;
  overflow: hidden;
  -webkit-font-smoothing: antialiased;
  animation: enter 220ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
}
a {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 0 9px 0 11px;
  color: inherit;
  text-decoration: none;
  white-space: nowrap;
  border-radius: 8px 0 0 8px;
}
.lead { color: rgba(255, 255, 255, 0.62); }
.name { font-weight: 650; }
svg.mark { width: 12px; height: 12px; flex: none; }
.rule { width: 1px; margin: 8px 0; background: rgba(255, 255, 255, 0.16); }
button {
  appearance: none;
  display: grid;
  place-items: center;
  width: 30px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 0 8px 8px 0;
  background: transparent;
  color: rgba(255, 255, 255, 0.5);
  cursor: pointer;
}
button svg { width: 10px; height: 10px; }
a:hover .lead { color: rgba(255, 255, 255, 0.8); }
button:hover { color: #fff; }
a:focus-visible, button:focus-visible {
  outline: 2px solid rgba(255, 255, 255, 0.9);
  outline-offset: -3px;
}
@keyframes enter {
  from { opacity: 0; transform: translateY(4px); }
}
.pill.leaving {
  opacity: 0;
  transform: translateY(4px) scale(0.96);
  transition: opacity 140ms ease-out, transform 140ms ease-out;
}
.frame {
  position: fixed;
  top: 0;
  right: 0;
  bottom: 0;
  left: 0;
  border-radius: 0;
  box-shadow: 0 0 0 100vmax ${MAYPOP_BACKDROP.dark};
  pointer-events: none;
  transition: top ${LEAVE_MS}ms ${LEAVE_EASE}, right ${LEAVE_MS}ms ${LEAVE_EASE},
    bottom ${LEAVE_MS}ms ${LEAVE_EASE}, left ${LEAVE_MS}ms ${LEAVE_EASE},
    border-radius ${LEAVE_MS}ms ${LEAVE_EASE};
}
.frame.leaving {
  top: ${DESK_CANVAS.top}px;
  right: ${DESK_CANVAS.right}px;
  bottom: ${DESK_CANVAS.bottom}px;
  left: ${DESK_CANVAS.left}px;
  border-radius: ${CANVAS_RADIUS}px;
}
@media ${PHONE_QUERY} {
  .frame.leaving {
    top: calc(${PHONE_CANVAS_GUTTER}px + env(safe-area-inset-top, 0px));
    right: ${PHONE_CANVAS_GUTTER}px;
    bottom: ${PHONE_CANVAS_GUTTER}px;
    left: ${PHONE_CANVAS_GUTTER}px;
  }
}
@media (prefers-color-scheme: light) {
  .frame { box-shadow: 0 0 0 100vmax ${MAYPOP_BACKDROP.light}; }
}
@media (prefers-reduced-motion: reduce) {
  .pill { animation: none; }
  .pill.leaving, .frame { transition: none; }
}
`;

type BadgePage = {
  readonly document: Document;
  readonly self: unknown;
  readonly top: unknown;
  readonly location: Pick<Location, "assign">;
  readonly CSSStyleSheet?: typeof CSSStyleSheet;
  readonly ReactNativeWebView?: unknown;
  readonly matchMedia?: (query: string) => Pick<MediaQueryList, "matches">;
  readonly setTimeout: (handler: () => void, ms: number) => unknown;
  readonly addEventListener: {
    (
      type: "pageshow",
      listener: (event: Pick<PageTransitionEvent, "persisted">) => void,
    ): void;
    (
      type: "pointerdown" | "keydown" | "wheel",
      listener: () => void,
      options: { readonly once: true; readonly capture: true },
    ): void;
  };
};

type Exit = { readonly status: "idle" } | { readonly status: "leaving" };

function opensElsewhere(event: MouseEvent): boolean {
  return (
    event.defaultPrevented ||
    event.button !== 0 ||
    event.metaKey ||
    event.ctrlKey ||
    event.shiftKey ||
    event.altKey
  );
}

export type BadgeOptions = {
  readonly href: string;
  readonly label?: string;
  readonly zIndex: number;
  readonly yieldTo?: ReadonlyArray<HTMLElement | null>;
};

export type MountedBadge = {
  readonly host: HTMLElement;
  readonly root: ShadowRoot;
  readonly shown: () => boolean;
};
function badgeHref(value: unknown): string | null {
  if (typeof value !== "string" || !value) return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:"
      ? url.href
      : null;
  } catch {
    return null;
  }
}

function badgeLead(label: string | undefined): string {
  return label === "hosted_on_maypop" ? "Hosted on" : "Made with";
}

function withoutQuery(href: string): string {
  const url = new URL(href);
  url.search = "";
  return url.href;
}

function hostCss(
  document: Document,
  zIndex: number,
  yielding: boolean,
): string {
  const { style } = document.createElement("div");
  for (const [name, value] of [
    ["display", yielding ? "none" : "block"],
    ["position", "fixed"],
    ["right", "calc(12px + env(safe-area-inset-right, 0px))"],
    ["bottom", "calc(12px + env(safe-area-inset-bottom, 0px))"],
    ["left", "auto"],
    ["top", "auto"],
    ["z-index", String(zIndex)],
    ["visibility", "visible"],
    ["opacity", "1"],
    ["transform", "none"],
    ["filter", "none"],
    ["clip-path", "none"],
    ["pointer-events", "auto"],
    ["margin", "0"],
  ])
    style.setProperty(name, value, "important");
  return style.cssText;
}

function adoptStyles(page: BadgePage, root: ShadowRoot): void {
  const Sheet = page.CSSStyleSheet;
  if (Sheet && "adoptedStyleSheets" in root) {
    const sheet = new Sheet();
    sheet.replaceSync(BADGE_CSS);
    root.adoptedStyleSheets = [sheet];
    return;
  }
  const style = page.document.createElement("style");
  style.textContent = BADGE_CSS;
  root.append(style);
}

function markSvg(document: Document): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("class", "mark");
  svg.setAttribute("viewBox", MAYPOP_MARK.viewBox);
  svg.setAttribute("aria-hidden", "true");
  for (const attributes of MAYPOP_MARK.circles) {
    const dot = document.createElementNS(SVG_NS, "circle");
    for (const [name, value] of Object.entries(attributes))
      dot.setAttribute(name, value);
    svg.append(dot);
  }
  return svg;
}

function closeSvg(document: Document): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M1.5 1.5l7 7M8.5 1.5l-7 7");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.5");
  path.setAttribute("stroke-linecap", "round");
  svg.append(path);
  return svg;
}

function text(document: Document, className: string, value: string) {
  const span = document.createElement("span");
  span.className = className;
  span.textContent = value;
  return span;
}
export function mountMaypopBadge(
  page: BadgePage,
  options: BadgeOptions,
): MountedBadge | null {
  // INTENT(the page badge shows only on a top-level tab outside the native app): inside a frame the page that frames the app shows the badge.
  if (page.ReactNativeWebView || page.self !== page.top) return null;
  const href = badgeHref(options.href);
  if (!href) return null;
  const { document } = page;
  const yieldTo = (options.yieldTo ?? []).filter(
    (el): el is HTMLElement => !!el,
  );

  const host = document.createElement("maypop-badge");
  const root = host.attachShadow({ mode: "closed" });
  adoptStyles(page, root);
  const pill = document.createElement("div");
  pill.className = "pill";
  const link = document.createElement("a");
  const cleanHref = withoutQuery(href);
  link.href = cleanHref;
  // INTENT(a modified or middle click opens Maypop in the browser's own new tab with its attribution): the browser reads the link's address after the click handlers run.
  const attribute = () => {
    link.href = href;
    page.setTimeout(() => {
      link.href = cleanHref;
    }, 0);
  };
  link.addEventListener("auxclick", attribute);
  const lead = badgeLead(options.label);
  link.setAttribute("aria-label", `${lead} Maypop`);
  link.append(
    text(document, "lead", lead),
    markSvg(document),
    text(document, "name", "Maypop"),
  );
  const rule = document.createElement("span");
  rule.className = "rule";
  const close = document.createElement("button");
  close.type = "button";
  close.setAttribute("aria-label", "Hide");
  close.append(closeSvg(document));
  pill.append(link, rule, close);
  const frame = document.createElement("div");
  frame.className = "frame";
  frame.setAttribute("aria-hidden", "true");
  root.append(frame, pill);

  let exit: Exit = { status: "idle" };
  const settle = (next: Exit) => {
    exit = next;
    const leaving = next.status === "leaving" ? " leaving" : "";
    pill.className = `pill${leaving}`;
    frame.className = `frame${leaving}`;
  };
  // INTENT(a plain click on the badge leaves for Maypop in the same tab after the frame closes in): a modified click keeps the browser's own new tab.
  link.addEventListener("click", (event: MouseEvent) => {
    if (opensElsewhere(event)) {
      attribute();
      return;
    }
    event.preventDefault();
    if (exit.status === "leaving") return;
    if (page.matchMedia?.(REDUCED_MOTION).matches) {
      page.location.assign(href);
      return;
    }
    settle({ status: "leaving" });
    page.setTimeout(() => {
      page.location.assign(href);
      // INTENT(a page still here after the badge's navigation was cancelled comes back on the next touch, key or scroll): a beforeunload prompt or Stop keeps the page.
      const stay = () => settle({ status: "idle" });
      const once = { once: true, capture: true } as const;
      for (const type of ["pointerdown", "keydown", "wheel"] as const)
        page.addEventListener(type, stay, once);
    }, LEAVE_MS);
  });
  // INTENT(the badge comes back as it was when Back restores the page from the back-forward cache): the page is restored mid-exit.
  page.addEventListener("pageshow", (event) => {
    if (event.persisted) settle({ status: "idle" });
  });

  let dismissed = false;
  const yielding = () => yieldTo.some((el) => !el.hidden);
  const heal = () => {
    if (dismissed) return;
    const wanted = hostCss(document, options.zIndex, yielding());
    if (host.style.cssText !== wanted) host.style.cssText = wanted;
    if (host.hasAttribute("hidden")) host.removeAttribute("hidden");
    if (!host.isConnected)
      (document.body ?? document.documentElement).append(host);
  };
  // INTENT(a removed or hidden badge comes back until the person dismisses it): an app's own script shares the page and may strip the badge.
  const observer = new MutationObserver(heal);
  close.addEventListener("click", () => {
    dismissed = true;
    observer.disconnect();
    host.remove();
  });
  heal();
  observer.observe(document.documentElement, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["style", "hidden", "class"],
  });

  return {
    host,
    root,
    shown: () => !dismissed && host.isConnected && !yielding(),
  };
}
