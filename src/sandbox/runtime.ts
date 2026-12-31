import { createReadStream } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fileURLToPath } from "node:url";
import {
  APP_PERMISSIONS_POLICY,
  isSandboxDocumentRequest,
  sandboxHtml,
} from "./app-frame.js";
import { handleDriveApi, handleLocalDriveFile } from "./drive-routes.js";
import { handleFeedInspector } from "./feed-routes.js";
import { localFunctions } from "./function-routes.js";
import {
  HttpError,
  readJsonBody,
  requireToken,
  sendEmpty,
  sendJson,
} from "./http.js";
import { handleKvApi } from "./kv-routes.js";
import {
  type MockMcpConnectRequest,
  mockMcpDiscoveryServer,
  mockMcpPersonalMatch,
} from "./mock-mcp.js";
import { handleMultiplayerApi } from "./multiplayer-routes.js";
import { notificationInspectorHtml } from "./notification-inspector.js";
import { handleNotify } from "./notify-routes.js";
import { proxyRemoteAppRequest } from "./remote-session.js";
import { openSandboxState } from "./state.js";
import type { JsonValue } from "./store.js";

/** Options shared by local Maypop sandbox bindings. */
export interface MaypopSandboxOptions {
  /** Storage directory, relative to the project root. Defaults to `.maypop`. */
  dataDirectory?: string;
  /** Viewer name exposed through `maypop.user`. Defaults to `Developer`. */
  username?: string;
  /** Replicache pull fallback for hosts whose development proxy buffers SSE. */
  kvPullIntervalMs?: number;
}

/** Framework-neutral local Maypop host runtime. */
export interface MaypopSandboxRuntime {
  dataDirectory: string;
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ): Promise<void>;
  close(): void;
}

/** Create the reusable Node HTTP host used by Maypop development bindings. */
export async function createMaypopSandboxRuntime(
  root: string,
  options: MaypopSandboxOptions = {},
): Promise<MaypopSandboxRuntime> {
  const state = await openSandboxState(root, options);
  const {
    dataDirectory,
    releaseLock,
    development,
    remoteSession,
    identity,
    token,
    appRequestToken,
    mockMcp,
    activeSandboxViewer,
    developmentScopes,
    initialScopes,
    notifications,
    notifySubscriptions,
    pokeClients,
    remoteControllers,
    localMembers,
    currentViewer,
    requireDevelopmentScope,
    signIn,
    signOut,
  } = state;

  const connectedPersonal = new Set<string>();
  const functions = localFunctions(root, state);
  const mockMcpLive = () =>
    mockMcp.servers.filter(
      (server) =>
        server.scope !== "personal" || connectedPersonal.has(server.id),
    );

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const url = new URL(request.url ?? "/", "http://maypop.local");
    response.setHeader("Permissions-Policy", APP_PERMISSIONS_POLICY);

    if (method === "GET" && url.pathname === "/_maypop/notifications") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/html; charset=utf-8",
      });
      response.end(notificationInspectorHtml(development.mode));
      return;
    }
    if (method === "GET" && url.pathname === "/_maypop/notifications.json") {
      sendJson(response, {
        ...notifications.value,
        subscriptions: notifySubscriptions.value.subscriptions,
      });
      return;
    }
    if (method === "DELETE" && url.pathname === "/_maypop/notifications") {
      await notifications.update((data) => {
        data.notifications = [];
      });
      sendEmpty(response);
      return;
    }
    if (await handleFeedInspector(state, request, method, url, response))
      return;
    if (method === "GET" && url.pathname === "/_maypop/session") {
      if (remoteSession) await remoteSession.currentToken();
      sendJson(response, {
        token,
        expiresIn: 86_400,
        scopes: developmentScopes(),
        signInRequired:
          development.mode === "sandbox" &&
          activeSandboxViewer().signInRequired,
      });
      return;
    }
    if (method === "POST" && url.pathname === "/_maypop/mcp/connect") {
      requireDevelopmentScope("mcp:use");
      const body = await readJsonBody<MockMcpConnectRequest>(request);
      const server = mockMcpPersonalMatch(
        mockMcp.servers,
        connectedPersonal,
        body,
      );
      if (!server) throw new HttpError(404, "no personal MCP fixture matches");
      connectedPersonal.add(server.id);
      sendJson(response, { serverId: server.id, name: server.name });
      return;
    }
    if (method === "POST" && url.pathname === "/_maypop/sign-in") {
      const viewer = activeSandboxViewer();
      if (
        development.mode !== "sandbox" ||
        (!viewer.signInRequired &&
          !(development.standalone && viewer.anonymous))
      ) {
        throw new HttpError(409, "local sign-in is not available");
      }
      signIn();
      const signedInViewer = await currentViewer();
      sendJson(response, {
        token,
        expiresIn: 86_400,
        scopes: developmentScopes(),
        signInRequired: false,
        me: {
          ...signedInViewer,
          scopes: developmentScopes(),
        },
      });
      return;
    }
    if (method === "POST" && url.pathname === "/_maypop/sign-out") {
      if (development.mode !== "sandbox" || !development.standalone) {
        throw new HttpError(409, "local sign-out is not available");
      }
      signOut();
      const signedOutViewer = await currentViewer();
      sendJson(response, {
        token,
        expiresIn: 86_400,
        scopes: developmentScopes(),
        signInRequired: activeSandboxViewer().signInRequired,
        me: {
          ...signedOutViewer,
          scopes: developmentScopes(),
        },
      });
      return;
    }

    if (isSandboxDocumentRequest(method, request, url, appRequestToken)) {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/html; charset=utf-8",
      });
      response.end(
        sandboxHtml(
          identity,
          token,
          initialScopes,
          development.mode === "sandbox" &&
            activeSandboxViewer().signInRequired,
          development.standalone,
          development.mode,
          appRequestToken,
          options.kvPullIntervalMs,
        ),
      );
      return;
    }

    if (method === "GET" && url.pathname === "/sdk/kv-v1.js") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/javascript; charset=utf-8",
      });
      createReadStream(
        fileURLToPath(new URL("./kv-v1.js", import.meta.url)),
      ).pipe(response);
      return;
    }

    if (method === "GET" && url.pathname === "/sdk/agent-v1.js") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/javascript; charset=utf-8",
      });
      createReadStream(
        fileURLToPath(new URL("./agent-v1.js", import.meta.url)),
      ).pipe(response);
      return;
    }

    if (method === "GET" && url.pathname === "/sdk/iroh-v1.js") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/javascript; charset=utf-8",
      });
      createReadStream(
        fileURLToPath(new URL("./iroh-v1.js", import.meta.url)),
      ).pipe(response);
      return;
    }

    if (method === "GET" && url.pathname === "/sdk/iroh-v1_bg.wasm") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "application/wasm",
      });
      createReadStream(
        fileURLToPath(new URL("./iroh-v1_bg.wasm", import.meta.url)),
      ).pipe(response);
      return;
    }

    if (method === "GET" && url.pathname === "/_maypop-sw.js") {
      response.writeHead(200, {
        "Cache-Control": "no-store",
        "Content-Type": "text/javascript; charset=utf-8",
        "Service-Worker-Allowed": "/",
      });
      createReadStream(
        fileURLToPath(new URL("./app-cache-sw.js", import.meta.url)),
      ).pipe(response);
      return;
    }

    if (await handleLocalDriveFile(state, method, url, request, response))
      return;

    if (!url.pathname.startsWith("/app-api/")) {
      next();
      return;
    }
    requireToken(request, url, token);

    if (method === "GET" && url.pathname === "/app-api/me") {
      const viewer = await currentViewer();
      sendJson(response, {
        ...viewer,
        scopes: developmentScopes(),
      });
      return;
    }

    if (
      await handleNotify(state, method, url, request, response, () =>
        functions.hasFunctions(),
      )
    )
      return;

    if (development.mode === "connected" && remoteSession) {
      await proxyRemoteAppRequest(
        request,
        response,
        url,
        remoteSession,
        token,
        remoteControllers,
      );
      return;
    }

    if (development.mode === "hybrid" && remoteSession) {
      const remoteCapability =
        (url.pathname.startsWith("/app-api/ai/") &&
          development.remoteCapabilities.includes("ai")) ||
        (url.pathname === "/app-api/members" &&
          (development.remoteCapabilities.includes("members") ||
            development.remoteCapabilities.includes("multiplayer"))) ||
        (url.pathname.startsWith("/app-api/multiplayer/") &&
          development.remoteCapabilities.includes("multiplayer")) ||
        (url.pathname.startsWith("/app-api/mcp/") &&
          development.remoteCapabilities.includes("mcp")) ||
        (url.pathname === "/app-api/unfurl" &&
          development.remoteCapabilities.includes("link"));
      if (remoteCapability) {
        await proxyRemoteAppRequest(
          request,
          response,
          url,
          remoteSession,
          token,
          remoteControllers,
        );
        return;
      }
    }

    if (
      mockMcp.servers.length > 0 &&
      url.pathname.startsWith("/app-api/mcp/")
    ) {
      requireDevelopmentScope("mcp:use");
      if (method === "GET" && url.pathname === "/app-api/mcp/servers") {
        const scope = url.searchParams.get("scope") ?? "shared";
        sendJson(response, {
          servers: mockMcpLive()
            .map(mockMcpDiscoveryServer)
            .filter(
              (server) => server && (scope === "all" || server.scope === scope),
            ),
          unavailable: [],
        });
        return;
      }
      if (method === "POST" && url.pathname === "/app-api/mcp/tools/list") {
        const body = await readJsonBody<{ serverId?: unknown }>(request);
        const server = mockMcpLive().find(
          (candidate) => candidate.id === body.serverId,
        );
        if (!server) throw new HttpError(404, "MCP server not found");
        sendJson(response, {
          tools: server.tools.map(({ result: _result, ...tool }) => tool),
        });
        return;
      }
      if (method === "POST" && url.pathname === "/app-api/mcp/tools/call") {
        const body = await readJsonBody<{
          serverId?: unknown;
          name?: unknown;
          arguments?: JsonValue;
        }>(request);
        const server = mockMcpLive().find(
          (candidate) => candidate.id === body.serverId,
        );
        const tool = server?.tools.find(
          (candidate) => candidate.name === body.name,
        );
        if (!tool) throw new HttpError(404, "MCP tool not found");
        sendJson(
          response,
          tool.result ?? {
            content: [
              {
                type: "text",
                text: JSON.stringify(body.arguments ?? {}),
              },
            ],
            structuredContent: body.arguments ?? {},
          },
        );
        return;
      }
    }

    if (method === "GET" && url.pathname === "/app-api/members") {
      sendJson(response, {
        members: localMembers(),
        guestCount: development.guestCount,
      });
      return;
    }

    if (await handleKvApi(state, method, url, request, response)) return;

    if (await handleDriveApi(state, method, url, request, response)) return;

    if (await handleMultiplayerApi(state, method, url, request, response))
      return;

    if (
      url.pathname === "/app-api/functions" ||
      url.pathname.startsWith("/app-api/functions/")
    ) {
      await functions.handle(request, response, url);
      return;
    }

    const capability = url.pathname.split("/")[2];
    if (
      capability &&
      !["me", "kv", "drive", "multiplayer"].includes(capability)
    ) {
      throw new HttpError(
        501,
        `The local Maypop sandbox does not implement ${capability} yet.`,
        "sandbox_capability_unavailable",
      );
    }
    throw new HttpError(404, "not found");
  }

  return {
    dataDirectory,
    handle,
    close() {
      functions.close();
      state.multiplayer.roomKeys.clear();
      state.multiplayer.endpoints.clear();
      for (const response of pokeClients) response.end();
      pokeClients.clear();
      for (const controller of remoteControllers) controller.abort();
      remoteControllers.clear();
      releaseLock();
    },
  };
}
