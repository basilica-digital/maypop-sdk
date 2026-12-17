import { readFileSync } from "node:fs";

import { bridgeSource } from "../../backend/scripts/standalone-bridge-page.mjs";

const bundleScript = (name) =>
  readFileSync(
    new URL(`../../backend/crates/baas/src/bundles/${name}`, import.meta.url),
    "utf8",
  ).trim();
const bridgeParts = `{
  mcpConnect: ${bundleScript("standalone-bridge-mcp-connect.js")},
  aiLimitNotice: ${readFileSync(new URL("../dist/ai-limit-notice.js", import.meta.url), "utf8")},
}`;

export function installStandaloneBridge(mount, bridgeAppUrl) {
  new Function(
    `${bridgeSource}(${JSON.stringify(mount || "")}, ${JSON.stringify(bridgeAppUrl)}, ${bridgeParts});`,
  )();
}
