/**
 * The shell's answer to an app's `maypop.purchase()`, `products()` and
 * `owned()` (the app side is `runtime/purchases.ts`). The shell sells
 * nothing: in Maypop's iOS and Android app every product is digital, which
 * the stores' rules keep off Maypop's own checkout (`platform`), and in a
 * browser tab of its own there is no Maypop sheet over the app
 * (`unsupported`). Either way it answers at once, so the app isn't left
 * waiting out the SDK's timeout, and never opens a checkout.
 */

const PURCHASE_MESSAGES = new Set([
  "maypop:purchase",
  "maypop:products",
  "maypop:owned",
]);

/** Answers `data` on `port` when it is a purchase call; false otherwise. */
export function refusePurchase(
  data: unknown,
  port: { postMessage: (message: unknown) => void },
  nativeApp: boolean,
): boolean {
  const msg = data as { type?: unknown; id?: unknown } | null;
  if (typeof msg?.type !== "string" || !PURCHASE_MESSAGES.has(msg.type)) {
    return false;
  }
  if (typeof msg.id !== "string") return true;
  port.postMessage({
    type: `${msg.type}-result`,
    id: msg.id,
    result: {
      status: "unavailable",
      reason: nativeApp ? "platform" : "unsupported",
    },
  });
  return true;
}
