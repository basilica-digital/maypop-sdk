  function showAiLimitNotice(app) {
    if (window.__maypopAiLimitNotice || !app) return;
    let billing = null;
    try {
      billing = new URL("/settings", app.maypopUrl);
      billing.searchParams.set("tab", "billing");
      billing.searchParams.set("source", "app_credit_limit");
      billing.searchParams.set("app_id", app.appId);
      billing.searchParams.set(
        "return_to",
        location.origin + location.pathname,
      );
    } catch {
      return;
    }
    if (!/^https?:$/.test(billing.protocol)) return;
    const copy = {
      en: ["Out of Maypop AI credits", "Upgrade on Maypop", "Dismiss"],
      es: [
        "Sin créditos de IA de Maypop",
        "Mejora tu plan en Maypop",
        "Descartar",
      ],
      pt: [
        "Sem créditos de IA do Maypop",
        "Faça upgrade no Maypop",
        "Dispensar",
      ],
    };
    const language = String(navigator.language || "en").slice(0, 2);
    const [out, upgrade, dismiss] = copy[language.toLowerCase()] ?? copy.en;
    const css = `
:host { all: initial; }
.pill {
  display: flex;
  align-items: center;
  box-sizing: border-box;
  max-width: calc(100vw - 24px);
  min-height: 44px;
  padding-left: 16px;
  border-radius: 22px;
  background: #141414;
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28), 0 1px 3px rgba(0, 0, 0, 0.2);
  color: #fff;
  font: 500 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif;
  -webkit-font-smoothing: antialiased;
  pointer-events: auto;
  animation: enter 220ms cubic-bezier(0.16, 1, 0.3, 1) backwards;
}
.copy { display: flex; flex-wrap: wrap; align-items: center; column-gap: 6px; }
a {
  display: inline-flex;
  align-items: center;
  min-height: 44px;
  color: inherit;
  font-weight: 650;
  text-decoration: underline;
  text-underline-offset: 3px;
  border-radius: 6px;
}
button {
  appearance: none;
  flex: none;
  display: grid;
  place-items: center;
  width: 44px;
  height: 44px;
  margin: 0;
  padding: 0;
  border: 0;
  border-radius: 22px;
  background: transparent;
  color: rgba(255, 255, 255, 0.72);
  font: 400 20px/1 system-ui, sans-serif;
  cursor: pointer;
}
button:hover { color: #fff; }
a:focus-visible, button:focus-visible {
  outline: 2px solid #fff;
  outline-offset: -3px;
}
@keyframes enter { from { opacity: 0; transform: translateY(4px); } }
@media (max-width: 400px) {
  .copy { flex-direction: column; align-items: flex-start; padding-top: 12px; }
  .dash { display: none; }
  a { margin-top: -9px; }
}
@media (prefers-reduced-motion: reduce) { .pill { animation: none; } }
`;
    const host = document.createElement("maypop-ai-limit");
    for (const [name, value] of [
      ["display", "flex"],
      ["position", "fixed"],
      ["left", "12px"],
      ["right", "12px"],
      ["top", "auto"],
      ["bottom", "calc(56px + env(safe-area-inset-bottom, 0px))"],
      ["justify-content", "center"],
      ["pointer-events", "none"],
      ["z-index", "2147483647"],
    ])
      host.style.setProperty(name, value, "important");
    const root = host.attachShadow({ mode: "closed" });
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(css);
    root.adoptedStyleSheets = [sheet];
    const pill = document.createElement("div");
    pill.className = "pill";
    pill.setAttribute("role", "status");
    const words = document.createElement("div");
    words.className = "copy";
    const title = document.createElement("span");
    title.textContent = out;
    const dash = document.createElement("span");
    dash.className = "dash";
    dash.textContent = "—";
    const link = document.createElement("a");
    link.href = billing.href;
    link.target = "_blank";
    link.rel = "noopener";
    link.textContent = `${upgrade} →`;
    const close = document.createElement("button");
    close.type = "button";
    close.textContent = "×";
    close.setAttribute("aria-label", dismiss);
    close.addEventListener("click", () => host.remove());
    words.append(title, dash, link);
    root.append(pill);
    document.documentElement.append(host);
    pill.append(words, close);
    window.__maypopAiLimitNotice = true;
  }

