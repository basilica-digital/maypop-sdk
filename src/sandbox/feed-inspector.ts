import { SANDBOX_LAUNCH_BASE } from "./app-frame.js";
import type { DevelopmentMode } from "./development.js";

export function feedInspectorHtml(mode: DevelopmentMode): string {
  const modeJson = JSON.stringify(mode);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Maypop feed</title>
    <style>
      :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
      body { max-width: 640px; margin: 0 auto; padding: 32px 20px 64px; }
      header { display: flex; align-items: start; justify-content: space-between; gap: 24px; }
      h1 { margin: 0 0 6px; font-size: 24px; }
      h2 { margin: 0; font-size: 16px; }
      p { color: color-mix(in srgb, currentColor 68%, transparent); }
      button { min-height: 36px; padding: 0 12px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
      ol { list-style: none; padding: 0; display: grid; gap: 12px; }
      a.card { display: block; border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 12px; padding: 16px; color: inherit; text-decoration: none; }
      a.card:hover { border-color: color-mix(in srgb, currentColor 40%, transparent); }
      a.card p { margin: 8px 0 0; white-space: pre-wrap; overflow-wrap: anywhere; }
      .stats { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: 12px; margin: 12px 0 0; }
      .stats div { display: flex; flex-direction: column-reverse; justify-content: flex-end; min-width: 0; overflow-wrap: anywhere; }
      .stats dt { font-size: 13px; color: color-mix(in srgb, currentColor 68%, transparent); }
      .stats dd { margin: 0; font-size: 22px; font-weight: 500; }
      .buttons { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 12px; }
      .buttons span { padding: 4px 10px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 8px; overflow-wrap: anywhere; }
      small { display: block; margin-top: 12px; opacity: .58; overflow-wrap: anywhere; }
      .empty { padding: 48px 0; text-align: center; }
    </style>
  </head>
  <body>
    <header><div><h1>Feed preview</h1><p>Cards your functions posted locally in <strong id="mode"></strong> mode, newest first. Nothing here reaches anyone's Home.</p></div><button id="clear">Clear</button></header>
    <main><ol id="items"></ol><p class="empty" id="empty" hidden>No cards posted yet.</p></main>
    <script>
      document.getElementById("mode").textContent = ${modeJson};
      const items = document.getElementById("items");
      const empty = document.getElementById("empty");
      async function load() {
        const data = await fetch("/_maypop/feed.json", { cache: "no-store" }).then((r) => r.json());
        items.replaceChildren();
        empty.hidden = data.cards.length > 0;
        for (const card of data.cards) {
          const li = document.createElement("li");
          const link = document.createElement("a");
          link.className = "card";
          link.href = card.path ? "${SANDBOX_LAUNCH_BASE}" + card.path : "/";
          link.target = "_blank";
          link.rel = "noreferrer";
          const heading = document.createElement("h2"); heading.textContent = card.title;
          link.append(heading);
          if (card.body) { const body = document.createElement("p"); body.textContent = card.body; link.append(body); }
          for (const block of card.blocks ?? []) {
            const stats = document.createElement("dl"); stats.className = "stats";
            for (const { label, value } of block.items) {
              const stat = document.createElement("div");
              const term = document.createElement("dt"); term.textContent = label;
              const detail = document.createElement("dd");
              detail.textContent = typeof value === "number" ? value.toLocaleString() : value;
              stat.append(term, detail); stats.append(stat);
            }
            link.append(stats);
          }
          if (card.buttons) {
            const row = document.createElement("div"); row.className = "buttons";
            for (const button of card.buttons) { const label = document.createElement("span"); label.textContent = button.label; row.append(label); }
            link.append(row);
          }
          const meta = document.createElement("small");
          meta.textContent = [card.key, card.path || "/", card.sourceFunction, new Date(card.updatedAt).toLocaleString()].join(" · ");
          link.append(meta);
          li.append(link); items.append(li);
        }
      }
      document.getElementById("clear").addEventListener("click", async () => { await fetch("/_maypop/feed", { method: "DELETE" }); await load(); });
      load(); setInterval(load, 1500);
    </script>
  </body>
</html>`;
}
