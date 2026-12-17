  // ---------------------------------------------------------- purchases ---
  // Selling is a host action: the app names a product and Maypop's own sheet
  // shows the catalog's name, price and seller and takes the payment. The
  // message carries the product id and nothing else, so an app can neither
  // set a price nor charge without the buyer confirming in Maypop's UI. The
  // SDK never talks to a checkout endpoint itself.
  //
  //   SDK  → host  { type: "maypop:purchase", id, product }
  //   host → SDK   { type: "maypop:purchase-open", id }     sheet shown
  //   host → SDK   { type: "maypop:purchase-result", id, result }
  //   SDK  → host  { type: "maypop:products", id }
  //   host → SDK   { type: "maypop:products-result", id, result }
  //   SDK  → host  { type: "maypop:owned", id }
  //   host → SDK   { type: "maypop:owned-result", id, result }
  //   host → SDK   { type: "maypop:owned-change" }          push, no payload
  //
  // `result` has the shapes of MaypopPurchaseResult, MaypopProductList and
  // MaypopOwnership in v1.d.ts. A host must answer every request (open or
  // result) within PURCHASE_HOST_TIMEOUT_MS; one that predates these
  // messages never does, so once that window passes the call resolves
  // `unavailable` with reason `unsupported`. An open sheet has no time
  // limit: the buyer may take minutes to pay.
  //
  // Host rules (the SDK can't enforce them, since the app controls this
  // frame):
  // - Send `purchase-open` on receipt, before any network round trip, and
  //   never open a sheet for a request not acknowledged in time: by then the
  //   SDK has told the app the purchase is unavailable.
  // - While a sheet is open, answer another `maypop:purchase` at once with
  //   `unavailable` / `error`; never stack sheets.
  // - An app can ask on load or again after every cancel. After a cancel,
  //   answer that session's purchase requests with `cancelled` for a few
  //   seconds, so an app can't trap the viewer in the sheet.
  // - Never send a purchase status outside the four in MaypopPurchaseResult:
  //   an SDK reads anything else as `pending`.
  const PURCHASE_HOST_TIMEOUT_MS = 5_000;
  const PURCHASE_REASONS = [
    "unsupported",
    "platform",
    "sales_off",
    "not_for_sale",
    "error",
  ];
  // id -> { kind: "purchase" | "products" | "owned", phase: "sent" | "open",
  //         settle(result), timer }
  const purchasePending = new Map();
  let purchaseSeq = 0;

  const unavailable = (reason) => ({ status: "unavailable", reason });
  const reasonOf = (r) => (PURCHASE_REASONS.includes(r) ? r : "error");
  const isText = (v) => typeof v === "string" && v.length > 0;

  function parsePurchaseResult(r) {
    switch (r?.status) {
      case "purchased":
        return isText(r.product?.id) && isText(r.product?.sku)
          ? {
              status: "purchased",
              product: { id: r.product.id, sku: r.product.sku },
            }
          : // The host says the buyer paid; offering the product again could
            // charge twice, so the app waits for "ownedchange".
            { status: "pending" };
      case "cancelled":
      case "pending":
        return { status: r.status };
      case "unavailable":
        return unavailable(reasonOf(r.reason));
      default:
        // An answer this SDK can't read (a newer host, a host bug) may
        // follow a payment, so it's an unknown outcome, not a retry.
        return { status: "pending" };
    }
  }

  function parseProduct(p) {
    if (
      !isText(p?.id) ||
      !isText(p.sku) ||
      typeof p.name !== "string" ||
      (p.kind !== "one_time" && p.kind !== "monthly") ||
      !Number.isInteger(p.amount) ||
      p.amount < 0 ||
      !isText(p.currency) ||
      typeof p.display !== "string"
    )
      return null;
    const { id, sku, name, kind, amount, currency, display } = p;
    return { id, sku, name, kind, amount, currency, display };
  }

  function parseListResult(r, field, parseItem) {
    if (r?.status === "unavailable") return unavailable(reasonOf(r.reason));
    if (r?.status !== "available" || !Array.isArray(r[field]))
      return unavailable("error");
    return {
      status: "available",
      [field]: r[field].map(parseItem).filter((v) => v !== null),
    };
  }

  const PURCHASE_PARSERS = {
    purchase: parsePurchaseResult,
    products: (r) => parseListResult(r, "products", parseProduct),
    owned: (r) => parseListResult(r, "skus", (s) => (isText(s) ? s : null)),
  };

  // Post one request and resolve with the host's parsed answer. Never
  // rejects: every failure is an `unavailable` result.
  function askHost(kind, fields) {
    return new Promise((resolve) => {
      if (!port) return resolve(unavailable("unsupported"));
      const id = `${kind}-${purchaseSeq++}`;
      const entry = {
        kind,
        phase: "sent",
        timer: setTimeout(
          () => entry.settle(unavailable("unsupported")),
          PURCHASE_HOST_TIMEOUT_MS,
        ),
        settle(result) {
          clearTimeout(entry.timer);
          purchasePending.delete(id);
          resolve(result);
        },
      };
      purchasePending.set(id, entry);
      try {
        port.postMessage({ type: `maypop:${kind}`, id, ...fields });
      } catch (_) {
        entry.settle(unavailable("error"));
      }
    });
  }

  // Host messages for the requests above. Unknown ids are ignored.
  function routePurchaseMessage(msg) {
    if (msg.type === "maypop:owned-change") {
      emit("ownedchange");
      return;
    }
    const entry = msg.id != null ? purchasePending.get(msg.id) : null;
    if (!entry) return;
    if (msg.type === "maypop:purchase-open" && entry.kind === "purchase") {
      clearTimeout(entry.timer);
      entry.phase = "open";
    } else if (msg.type === `maypop:${entry.kind}-result`) {
      entry.settle(PURCHASE_PARSERS[entry.kind](msg.result));
    }
  }

  // A new host channel means the old one, and whatever it was doing, is
  // gone. An open sheet may still have charged, so its purchase settles
  // `pending` (the app learns the outcome from "ownedchange"); requests the
  // old host never took up settle as a host failure the app may retry.
  function settlePurchasesOnReinit() {
    for (const entry of [...purchasePending.values()]) {
      entry.settle(
        entry.phase === "open" ? { status: "pending" } : unavailable("error"),
      );
    }
  }

  async function purchase(productId) {
    if (typeof productId !== "string" || !productId.trim()) {
      throw err("maypop/error", "purchase requires a product id");
    }
    // These need only the host channel, which init brings whether or not
    // the identity load succeeded.
    await readyPromise.catch(() => {});
    if (!port && standalone.status === "active") {
      return parsePurchaseResult(
        await directCheckout().purchase(productId.trim()),
      );
    }
    return askHost("purchase", { product: productId.trim() });
  }

  let standaloneOwnedHeard = { status: "unasked" };
  let standaloneOwnedRechecking = false;
  let standaloneOwnedListenersBound = false;

  function normalizeOwnedSkus(skus) {
    return skus
      .filter((s) => isText(s))
      .slice()
      .sort()
      .join("\n");
  }

  function bindStandaloneOwnedListeners() {
    if (standaloneOwnedListenersBound) return;
    standaloneOwnedListenersBound = true;
    try {
      window.addEventListener("focus", () => {
        void recheckStandaloneOwned();
      });
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "visible") {
          void recheckStandaloneOwned();
        }
      });
    } catch {
      return;
    }
  }

  async function recheckStandaloneOwned() {
    if (
      port ||
      standalone.status !== "active" ||
      standaloneOwnedHeard.status !== "told" ||
      standaloneOwnedRechecking
    ) {
      return;
    }
    const asked = standaloneOwnedHeard;
    standaloneOwnedRechecking = true;
    try {
      const data = await api("GET", "/owned");
      if (
        port ||
        standaloneOwnedHeard !== asked ||
        !Array.isArray(data?.skus)
      ) {
        return;
      }
      const now = normalizeOwnedSkus(data.skus);
      if (now === asked.skus) return;
      standaloneOwnedHeard = { status: "told", skus: now };
      emit("ownedchange");
    } catch {
      return;
    } finally {
      standaloneOwnedRechecking = false;
    }
  }

  async function fetchStandaloneProducts() {
    try {
      const data = await api("GET", "/products");
      if (data?.status === "unavailable") {
        return unavailable(reasonOf(data.reason));
      }
      if (!Array.isArray(data?.products)) return unavailable("error");
      const mapped = data.products.map((p) => ({
        ...p,
        display: typeof p?.display === "string" ? p.display : p?.displayPrice,
      }));
      return parseListResult(
        { status: "available", products: mapped },
        "products",
        parseProduct,
      );
    } catch {
      return unavailable("error");
    }
  }

  async function fetchStandaloneOwned() {
    try {
      const data = await api("GET", "/owned");
      if (data?.status === "unavailable") {
        return unavailable(reasonOf(data.reason));
      }
      if (!Array.isArray(data?.skus)) return unavailable("error");
      const parsed = parseListResult(
        { status: "available", skus: data.skus },
        "skus",
        (s) => (isText(s) ? s : null),
      );
      if (parsed.status === "available") {
        standaloneOwnedHeard = {
          status: "told",
          skus: normalizeOwnedSkus(parsed.skus),
        };
        bindStandaloneOwnedListeners();
      }
      return parsed;
    } catch {
      return unavailable("error");
    }
  }

  async function products() {
    await readyPromise.catch(() => {});
    if (!port && standalone.status === "active") {
      return fetchStandaloneProducts();
    }
    return askHost("products", {});
  }

  async function owned() {
    await readyPromise.catch(() => {});
    if (!port && standalone.status === "active") {
      return fetchStandaloneOwned();
    }
    return askHost("owned", {});
  }

  let directBuyer = null;
  function directCheckout() {
    directBuyer ??= standaloneCheckout(
      appMount(),
      fetchStandaloneProducts,
      async () => (await api("GET", "/owned")).skus,
      refreshStandalone,
      (skus) => {
        standaloneOwnedHeard = {
          status: "told",
          skus: normalizeOwnedSkus(skus),
        };
        bindStandaloneOwnedListeners();
        emit("ownedchange");
      },
    );
    return directBuyer;
  }
