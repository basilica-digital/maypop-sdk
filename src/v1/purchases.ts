// #region capability:purchases

/**
 * One product this app sells, from {@link Maypop.products}. The name, price
 * and currency are Maypop's catalog: the app cannot set or change them.
 */
export interface MaypopProduct {
  /** Pass to {@link Maypop.purchase}. */
  id: string;
  /**
   * What owning the product unlocks, as {@link Maypop.owned} reports it. Gate
   * data on it in the app's KV or Drive policy, not by hiding UI: the
   * published bundle is public.
   */
  sku: string;
  name: string;
  /** `"one_time"` is bought once and kept; `"monthly"` renews every month. */
  kind: "one_time" | "monthly";
  /** The price in the currency's smallest unit (cents for USD). */
  amount: number;
  /** ISO 4217 code in lower case, e.g. `"usd"`. */
  currency: string;
  /** The price formatted for the buyer, e.g. `"$4.99"` or `"$4.99/month"`. */
  display: string;
}

/**
 * Why buying or listing isn't possible here:
 * - `"unsupported"`: this host or surface does not sell (an older Maypop
 *   app or a page that can't show the purchase sheet).
 * - `"platform"`: this platform can't sell the product yet (e.g. digital
 *   goods inside the iOS or Android app).
 * - `"sales_off"`: the app's sales are switched off.
 * - `"not_for_sale"`: no product with that id is on sale.
 * - `"error"`: the host failed; trying again later may work.
 */
export type MaypopPurchaseUnavailableReason =
  | "unsupported"
  | "platform"
  | "sales_off"
  | "not_for_sale"
  | "error";

/** The product a finished purchase is for: its id and the SKU it unlocks. */
export interface MaypopPurchasedProduct {
  id: string;
  sku: string;
}

/**
 * How {@link Maypop.purchase} ended. Switch on `status`:
 * - `"purchased"`: paid; the buyer now owns `product.sku`.
 * - `"cancelled"`: the buyer closed the sheet without paying.
 * - `"pending"`: the payment is still settling, or the outcome is unknown
 *   (the host restarted, its report was unreadable, or the buyer closed the
 *   checkout window themselves). Don't offer the product again yet; listen
 *   for `"ownedchange"` to learn when it lands.
 * - `"unavailable"`: nothing could be sold; `reason` says why.
 */
export type MaypopPurchaseResult =
  | { status: "purchased"; product: MaypopPurchasedProduct }
  | { status: "cancelled" }
  | { status: "pending" }
  | { status: "unavailable"; reason: MaypopPurchaseUnavailableReason };

/** {@link Maypop.products}: the products on sale, or why there are none. */
export type MaypopProductList =
  | { status: "available"; products: MaypopProduct[] }
  | { status: "unavailable"; reason: MaypopPurchaseUnavailableReason };

/** {@link Maypop.owned}: the SKUs the viewer holds, or why that's unknown. */
export type MaypopOwnership =
  | { status: "available"; skus: string[] }
  | { status: "unavailable"; reason: MaypopPurchaseUnavailableReason };

// #endregion capability:purchases

