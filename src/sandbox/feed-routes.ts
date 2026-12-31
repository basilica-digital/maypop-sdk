import type { IncomingMessage, ServerResponse } from "node:http";
import { cardBlocks } from "../feed-blocks.js";
import { feedInspectorHtml } from "./feed-inspector.js";
import { readJsonBody, sendEmpty, sendJson } from "./http.js";
import type { SandboxState } from "./state.js";

export async function handleFeedInspector(
  state: SandboxState,
  request: IncomingMessage,
  method: string,
  url: URL,
  response: ServerResponse,
): Promise<boolean> {
  if (method === "GET" && url.pathname === "/_maypop/feed") {
    response.writeHead(200, {
      "Cache-Control": "no-store",
      "Content-Type": "text/html; charset=utf-8",
    });
    response.end(feedInspectorHtml(state.development.mode));
    return true;
  }
  if (method === "GET" && url.pathname === "/_maypop/feed.json") {
    sendJson(response, { cards: [...state.feed.value.cards].reverse() });
    return true;
  }
  if (method === "POST" && url.pathname === "/_maypop/feed/blocks") {
    const raw = await readJsonBody<unknown>(request);
    try {
      sendJson(response, { blocks: cardBlocks(raw) ?? [] });
    } catch (error) {
      sendJson(response, { error: (error as Error).message }, 400);
    }
    return true;
  }
  if (method === "DELETE" && url.pathname === "/_maypop/feed") {
    await state.feed.update((data) => {
      data.cards = [];
    });
    sendEmpty(response);
    return true;
  }
  return false;
}
