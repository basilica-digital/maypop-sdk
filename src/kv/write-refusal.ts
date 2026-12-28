export type RefusalReason = "not-allowed" | "invalid" | "storage-full";

export type WriteActor = "person" | "app";

export interface WriteRefusal {
  key: string;
  action: "set" | "delete";
  value?: unknown;
  reason: RefusalReason;
}

export interface PushedMutation {
  clientID: string;
  id: number;
  name: string;
  args: unknown;
}

export interface RefusedMutation {
  clientID: string;
  id: number;
  refusal: WriteRefusal;
  actor: WriteActor;
}

type SentArgs = { key: string; value?: unknown; actor?: WriteActor };

export function withoutActor<M extends PushedMutation>(mutation: M): M {
  const { actor: _, ...args } = mutation.args as SentArgs;
  return { ...mutation, args };
}

export function sentWrite({ args }: PushedMutation) {
  const { key, value, actor = "person" } = args as SentArgs;
  return { key, value, actor };
}

export function mutationKey(m: { clientID: string; id: number }): string {
  return `${m.clientID}:${m.id}`;
}

const REASONS = new Map<unknown, RefusalReason>([
  ["not_allowed", "not-allowed"],
  ["invalid", "invalid"],
  ["storage_quota_exceeded", "storage-full"],
]);

export function refusedMutations(
  response: unknown,
  sent: readonly PushedMutation[],
): RefusedMutation[] {
  const rejected = (response as { rejected?: unknown } | null)?.rejected;
  if (!Array.isArray(rejected)) return [];
  return sent.flatMap((mutation) => {
    const { clientID, id } = mutation;
    const entry = rejected.find((r) => r?.clientID === clientID && r.id === id);
    if (!entry) return [];
    const { key, value, actor } = sentWrite(mutation);
    const action = mutation.name === "del" ? "delete" : "set";
    return [
      {
        clientID,
        id,
        actor,
        refusal: {
          key,
          action,
          ...(action === "set" ? { value } : {}),
          reason: REASONS.get(entry.reason) ?? "invalid",
        },
      },
    ];
  });
}

const COPY: Record<string, Record<RefusalReason | "dismiss", string>> = {
  en: {
    "not-allowed":
      "Your change wasn’t saved. You don’t have permission to make it.",
    invalid: "Your change wasn’t saved. This app couldn’t accept it.",
    "storage-full": "Your change wasn’t saved. This app’s storage is full.",
    dismiss: "Dismiss",
  },
  es: {
    "not-allowed": "Tu cambio no se guardó. No tienes permiso para hacerlo.",
    invalid: "Tu cambio no se guardó. Esta app no pudo aceptarlo.",
    "storage-full":
      "Tu cambio no se guardó. El almacenamiento de esta app está lleno.",
    dismiss: "Descartar",
  },
  pt: {
    "not-allowed":
      "Sua alteração não foi salva. Você não tem permissão para fazê-la.",
    invalid: "Sua alteração não foi salva. Este app não pôde aceitá-la.",
    "storage-full":
      "Sua alteração não foi salva. O armazenamento deste app está cheio.",
    dismiss: "Dispensar",
  },
};

const HOST_STYLE = {
  all: "initial",
  display: "flex",
  position: "fixed",
  left: "12px",
  right: "12px",
  top: "auto",
  bottom: "calc(140px + env(safe-area-inset-bottom, 0px))",
  "justify-content": "center",
  "pointer-events": "none",
  "z-index": "2147483647",
};

const PILL_STYLE = {
  display: "flex",
  "align-items": "center",
  "box-sizing": "border-box",
  "max-width": "min(480px, 100%)",
  "min-height": "44px",
  "padding-left": "16px",
  "border-radius": "22px",
  background: "#141414",
  border: "1px solid rgba(255, 255, 255, 0.16)",
  "box-shadow": "0 4px 14px rgba(0, 0, 0, 0.28), 0 1px 3px rgba(0, 0, 0, 0.2)",
  color: "#fff",
  font: '500 13px/1.35 system-ui, -apple-system, "Segoe UI", sans-serif',
};

const CLOSE_STYLE = {
  flex: "none",
  width: "44px",
  height: "44px",
  margin: "0",
  padding: "0",
  border: "0",
  background: "transparent",
  color: "inherit",
  "border-radius": "22px",
  font: "400 20px/1 system-ui, sans-serif",
  cursor: "pointer",
  "pointer-events": "auto",
};

const SHOWN_MS = 8_000;

type NoticeState =
  | { status: "hidden" }
  | { status: "held"; host: HTMLElement }
  | {
      status: "leaving";
      host: HTMLElement;
      timer: ReturnType<typeof setTimeout>;
    }
  | { status: "closed" };

function element(
  tag: string,
  style: Record<string, string>,
  priority = "",
): HTMLElement {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(style))
    node.style.setProperty(name, value, priority);
  return node;
}

export function createRefusalNotice() {
  let state: NoticeState = { status: "hidden" };

  function enter(next: NoticeState): void {
    if (state.status === "closed") return;
    if (state.status === "leaving") clearTimeout(state.timer);
    if ("host" in state && !("host" in next && next.host === state.host))
      state.host.remove();
    state = next;
  }

  return {
    show(reason: RefusalReason, language: string): void {
      if (typeof document === "undefined" || state.status === "closed") return;
      const copy = COPY[language.slice(0, 2).toLowerCase()] ?? COPY.en;
      const host = element("div", HOST_STYLE, "important");
      const pill = element("div", PILL_STYLE);
      pill.setAttribute("role", "alert");
      const words = element("span", { padding: "8px 0" });
      words.textContent = copy[reason];
      const close = element("button", CLOSE_STYLE);
      close.setAttribute("type", "button");
      close.setAttribute("aria-label", copy.dismiss);
      close.textContent = "×";
      close.addEventListener("click", () => enter({ status: "hidden" }));
      host.attachShadow({ mode: "closed" }).append(pill);
      enter({ status: "held", host });
      document.documentElement.append(host);
      pill.append(words, close);
      host.popover = "manual";
      host.showPopover?.();
    },
    release(): void {
      if (state.status !== "held") return;
      const timer = setTimeout(() => enter({ status: "hidden" }), SHOWN_MS);
      enter({ status: "leaving", host: state.host, timer });
    },
    close(): void {
      enter({ status: "closed" });
    },
  };
}
