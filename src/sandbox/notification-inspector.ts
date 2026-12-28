import { SANDBOX_LAUNCH_BASE } from "./app-frame.js";
import type { DevelopmentMode } from "./development.js";
import type { AppMember } from "./remote-session.js";
import type { JsonValue } from "./store.js";

export type NotificationRecord = {
  id: string;
  createdAt: string;
  sender: Pick<AppMember, "id" | "username">;
  requestedTo: "all" | string[];
  recipients: Array<Pick<AppMember, "id" | "username">>;
  title: string;
  body?: string;
  path?: string;
  topic?: string;
  data?: Record<string, JsonValue>;
  sourceFunction?: string;
};

export type NotificationData = {
  schemaVersion: 1;
  notifications: NotificationRecord[];
};

export type NotifySubscriptionsData = {
  schemaVersion: 1;
  subscriptions: Record<string, string[]>;
};

export function notificationInspectorHtml(mode: DevelopmentMode): string {
  const modeJson = JSON.stringify(mode);
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Maypop notifications</title>
    <style>
      :root { color-scheme: light dark; font-family: ui-sans-serif, system-ui, sans-serif; }
      body { max-width: 960px; margin: 0 auto; padding: 32px 20px 64px; }
      header { display: flex; align-items: start; justify-content: space-between; gap: 24px; }
      h1 { margin: 0 0 6px; font-size: 24px; }
      h2 { margin: 0; font-size: 16px; }
      section { margin-bottom: 24px; }
      p { color: color-mix(in srgb, currentColor 68%, transparent); }
      button, .open { min-height: 36px; padding: 0 12px; border: 1px solid color-mix(in srgb, currentColor 22%, transparent); border-radius: 8px; background: transparent; color: inherit; cursor: pointer; }
      .open { display: inline-flex; align-items: center; margin-top: 14px; text-decoration: none; }
      ol { list-style: none; padding: 0; display: grid; gap: 12px; }
      article { border: 1px solid color-mix(in srgb, currentColor 16%, transparent); border-radius: 12px; padding: 16px; }
      article header { align-items: center; }
      dl { display: grid; grid-template-columns: max-content 1fr; gap: 6px 14px; margin: 14px 0 0; font-size: 13px; }
      dt { opacity: .58; } dd { margin: 0; overflow-wrap: anywhere; }
      .empty { padding: 48px 0; text-align: center; }
    </style>
  </head>
  <body>
    <header><div><h1>Notification outbox</h1><p>Captured locally in <strong id="mode"></strong> mode. Nothing on this page proves delivery.</p></div><button id="clear">Clear</button></header>
    <section id="subscriptions-section" hidden><h2>Topic subscriptions</h2><dl id="subscriptions"></dl></section>
    <main><ol id="items"></ol><p class="empty" id="empty" hidden>No notifications captured yet.</p></main>
    <script>
      document.getElementById("mode").textContent = ${modeJson};
      const items = document.getElementById("items");
      const empty = document.getElementById("empty");
      const subscriptionsSection = document.getElementById("subscriptions-section");
      const subscriptionsList = document.getElementById("subscriptions");
      const row = (label, value) => { const dt = document.createElement("dt"); dt.textContent = label; const dd = document.createElement("dd"); dd.textContent = value; return [dt, dd]; };
      async function load() {
        const data = await fetch("/_maypop/notifications.json", { cache: "no-store" }).then((r) => r.json());
        const byTopic = new Map();
        for (const [userId, topics] of Object.entries(data.subscriptions || {})) {
          for (const topic of topics || []) {
            if (!byTopic.has(topic)) byTopic.set(topic, []);
            byTopic.get(topic).push(userId);
          }
        }
        subscriptionsList.replaceChildren();
        const topicEntries = [...byTopic.entries()].sort((a, b) => a[0].localeCompare(b[0]));
        subscriptionsSection.hidden = topicEntries.length === 0;
        for (const [topic, members] of topicEntries) {
          subscriptionsList.append(...row(topic, members.join(", ")));
        }
        items.replaceChildren();
        empty.hidden = data.notifications.length > 0;
        for (const note of [...data.notifications].reverse()) {
          const li = document.createElement("li"); const article = document.createElement("article");
          const heading = document.createElement("h2"); heading.textContent = note.title;
          const time = document.createElement("time"); time.dateTime = note.createdAt; time.textContent = new Date(note.createdAt).toLocaleString();
          const head = document.createElement("header"); head.append(heading, time); article.append(head);
          const details = document.createElement("dl");
          const requested = note.topic ? "topic:" + note.topic : note.requestedTo === "all" ? "All app members" : note.requestedTo.join(", ");
          const recipients = note.recipients.map((recipient) => "@" + recipient.username).join(", ") || "No recipients";
          const rows = [["From", "@" + note.sender.username]];
          if (note.sourceFunction) rows.push(["Function", note.sourceFunction]);
          if (note.topic) rows.push(["Topic", note.topic]);
          rows.push(["Requested", requested], ["Resolved", recipients], ["Body", note.body || "—"], ["Path", note.path || "—"]);
          if (note.data) rows.push(["Data", JSON.stringify(note.data)]);
          for (const [label, value] of rows) details.append(...row(label, value));
          article.append(details);
          if (note.path) {
            const open = document.createElement("a");
            open.className = "open";
            open.href = "${SANDBOX_LAUNCH_BASE}" + note.path;
            open.target = "_blank";
            open.rel = "noreferrer";
            open.textContent = "Open in local app";
            article.append(open);
          }
          li.append(article); items.append(li);
        }
      }
      document.getElementById("clear").addEventListener("click", async () => { await fetch("/_maypop/notifications", { method: "DELETE" }); await load(); });
      load(); setInterval(load, 1500);
    </script>
  </body>
</html>`;
}
