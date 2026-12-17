/** Mock MCP servers a local app discovers and calls (`.maypop/local/mcp.json`). */
import type { JsonValue } from "./store.js";

type MockMcpTool = {
  name: string;
  description: string;
  inputSchema: Record<string, JsonValue>;
  result?: JsonValue;
};

type MockMcpServer = {
  id: string;
  name: string;
  url: string;
  account: string | null;
  toolkitSlug?: string;
  scope?: "personal" | "shared";
  tools: MockMcpTool[];
};

export type MockMcpData = { schemaVersion: 1; servers: MockMcpServer[] };

export function validateMockMcp(path: string, value: unknown): MockMcpData {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(
      `Invalid Maypop MCP fixtures at ${path}: expected an object`,
    );
  }
  const data = value as Partial<MockMcpData>;
  if (data.schemaVersion !== 1 || !Array.isArray(data.servers)) {
    throw new Error(
      `Invalid Maypop MCP fixtures at ${path}: expected schemaVersion 1 and a servers array`,
    );
  }
  for (const [serverIndex, server] of data.servers.entries()) {
    if (
      typeof server?.id !== "string" ||
      !server.id ||
      typeof server.name !== "string" ||
      !server.name ||
      typeof server.url !== "string" ||
      !server.url ||
      (server.toolkitSlug !== undefined &&
        (typeof server.toolkitSlug !== "string" || !server.toolkitSlug)) ||
      (server.scope !== undefined &&
        server.scope !== "personal" &&
        server.scope !== "shared") ||
      !Array.isArray(server.tools)
    ) {
      throw new Error(
        `Invalid Maypop MCP fixtures at ${path}: server ${serverIndex + 1} is incomplete`,
      );
    }
    for (const [toolIndex, tool] of server.tools.entries()) {
      if (
        typeof tool?.name !== "string" ||
        !tool.name ||
        typeof tool.description !== "string" ||
        typeof tool.inputSchema !== "object" ||
        tool.inputSchema === null ||
        Array.isArray(tool.inputSchema)
      ) {
        throw new Error(
          `Invalid Maypop MCP fixtures at ${path}: tool ${toolIndex + 1} on server ${server.id} is incomplete`,
        );
      }
    }
  }
  return data as MockMcpData;
}

export function mockMcpDiscoveryServer(server: MockMcpServer) {
  let need: { toolkit: string; name: string; logoUrl: null } | { host: string };
  if (server.toolkitSlug) {
    need = {
      toolkit: server.toolkitSlug,
      name: server.toolkitSlug,
      logoUrl: null,
    };
  } else {
    let host: string;
    try {
      host = new URL(server.url).hostname;
    } catch {
      return null;
    }
    if (!host) return null;
    need = { host };
  }
  return {
    id: server.id,
    need,
    name: "toolkit" in need ? need.toolkit : need.host,
    url: "",
    account: null,
    scope: server.scope ?? "shared",
  };
}

export type MockMcpConnectRequest = { toolkit?: unknown; host?: unknown };

const sameText = (a: unknown, b: string | undefined) =>
  typeof a === "string" && !!b && a.toLowerCase() === b.toLowerCase();

export function mockMcpPersonalMatch(
  servers: readonly MockMcpServer[],
  connected: ReadonlySet<string>,
  request: MockMcpConnectRequest,
): MockMcpServer | null {
  return (
    servers.find((server) => {
      if (server.scope !== "personal" || connected.has(server.id)) return false;
      const discovered = mockMcpDiscoveryServer(server);
      if (!discovered) return false;
      const need = discovered.need;
      if (request.toolkit)
        return "toolkit" in need && sameText(request.toolkit, need.toolkit);
      if (request.host)
        return "host" in need && sameText(request.host, need.host);
      return true;
    }) ?? null
  );
}
