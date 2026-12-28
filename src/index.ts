// biome-ignore-all assist/source/organizeImports: dist/index.d.ts keeps the export order pinned in test/fixtures/published-sources.json.
import "./runtime.js";
import type { MaypopSdk } from "./v1.js";

export type Maypop = MaypopSdk;
export type {
  MaypopOwnership,
  MaypopProduct,
  MaypopProductList,
  MaypopPurchasedProduct,
  MaypopPurchaseResult,
  MaypopPurchaseUnavailableReason,
  MaypopWriteRefusal,
} from "./v1.js";
// biome-ignore format: dist/index.d.ts copies this statement byte for byte (test/fixtures/published-sources.json).
export type { MaypopMcpDiscovery, MaypopMcpScope, MaypopMcpScopeFilter, MaypopMcpConnectRequest, MaypopMcpConnectResult, MaypopIntegrationNeed, MaypopUnavailableIntegration, MaypopIntegrationUnavailableError } from "./v1.js";
export type {
  MaypopExecution,
  MaypopExecutionRecord,
  MaypopFunction,
  MaypopFunctionAccess,
  MaypopFunctionCallerUsage,
  MaypopFunctionDailyQuota,
  MaypopFunctionKind,
  MaypopFunctionQuota,
  MaypopFunctionQuotaLimited,
  MaypopFunctionQuotaSummary,
  MaypopFunctionRejection,
  MaypopFunctionRole,
  MaypopFunctions,
  MaypopFunctionStats,
  MaypopFunctionStatsFilter,
  MaypopFunctionUsage,
  MaypopFunctionUsageCounters,
  MaypopHapticImpact,
  MaypopHapticNotification,
  MaypopHaptics,
  MaypopNotify,
} from "./v1.js";

/** Check whether an integration needs to be reconnected or replaced. */
export function isIntegrationUnavailableError(
  error: unknown,
): error is import("./v1.js").MaypopIntegrationUnavailableError {
  return (
    error instanceof Error &&
    "code" in error &&
    error.code === "maypop/integration-unavailable"
  );
}

const browserOnly = (): never => {
  throw new Error(
    "@basilica-digital/maypop-sdk is available in the browser after the Maypop host initializes it",
  );
};

const unavailableMaypop = new Proxy(Object.create(null) as Maypop, {
  get: browserOnly,
  set: browserOnly,
});

/** Return the SDK installed in the current browser window. */
export function getMaypop(): Maypop {
  if (typeof window === "undefined" || !window.maypop) browserOnly();
  return window.maypop;
}

/** The same SDK object exposed as `window.maypop` by the hosted script. */
export const maypop: Maypop =
  typeof window === "undefined" ? unavailableMaypop : getMaypop();

export default maypop;
