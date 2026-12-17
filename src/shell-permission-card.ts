// @ts-nocheck -- Part of the shell host script (host.ts), compiled as an isolated browser script.
import {
  shellPermissionQuestion,
  shellPermissionSession,
} from "./shell-permissions";

/** The shell's camera, microphone and location card for the app's requests. */
export function answerPermissionRequests({ frame, mount }) {
  const card = document.getElementById("permission");
  const question = document.getElementById("permission-question");
  const choices = {
    allow: document.getElementById("permission-allow"),
    once: document.getElementById("permission-once"),
    block: document.getElementById("permission-deny"),
  };
  const session = shellPermissionSession({
    app: () => frame?.contentWindow,
    shell: window,
    reply(to, id, granted) {
      try {
        to.postMessage({ type: "maypop:permission-result", id, granted }, "*");
      } catch {
        /* the asking frame is gone */
      }
    },
    store: () => window.sessionStorage,
    scope: mount,
  });
  /** The request whose question the card shows. */
  let onCard = null;

  function show() {
    const ask = session.shown();
    if (!card) return;
    if (!ask) {
      onCard = null;
      hide();
      return;
    }
    if (question) {
      question.textContent = shellPermissionQuestion(
        document.title || "this app",
        ask.features,
      );
    }
    card.hidden = false;
    // The card, not Allow: a key meant for the app, or a second press on
    // Allow, must not answer a question that just appeared.
    if (ask !== onCard) card.focus();
    onCard = ask;
  }

  function hide() {
    if (!card || card.hidden) return;
    const hadFocus = card.contains(document.activeElement);
    card.hidden = true;
    if (hadFocus) frame?.focus();
  }

  window.addEventListener("message", (ev) => {
    const data = ev.data;
    if (!data || typeof data !== "object") return;
    if (
      data.type !== "maypop:permission-hello" &&
      data.type !== "maypop:permission-request"
    ) {
      return;
    }
    if (!session.hosts(ev.source)) return;
    if (data.type === "maypop:permission-hello") {
      ev.source.postMessage({ type: "maypop:permission-host" }, "*");
      return;
    }
    if (typeof data.id !== "string") return;
    session.request(ev.source, data.id, data.features);
    show();
  });

  frame?.addEventListener("load", () => {
    session.prune();
    show();
  });

  for (const [choice, button] of Object.entries(choices)) {
    button?.addEventListener("click", () => {
      session.answer(onCard, choice);
      show();
    });
  }
}
