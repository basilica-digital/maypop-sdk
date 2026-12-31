import { Buffer } from "node:buffer";
import { generateKeyPairSync } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import type { SandboxState } from "./state.js";

const ONLINE_TTL_SECS = 45;
const ONLINE_TTL_MS = ONLINE_TTL_SECS * 1_000;
const ROOM_KEY_ROTATE_AFTER_MS = 10 * 60 * 1_000;
const SWEEP_AFTER_MS = 60 * 60 * 1_000;
const MAX_ENDPOINT_ID_BYTES = 128;
const MAX_ADDR_BYTES = 4_096;
const ROOM_ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

interface LocalMpEndpoint {
  memberId: string;
  endpointId: string;
  addr: string;
  updatedAtMs: number;
}

interface LocalMpRoomKey {
  namespaceId: string;
  namespaceSecret: string;
  createdAtMs: number;
}

export interface LocalMultiplayerStore {
  roomKeys: Map<string, LocalMpRoomKey>;
  endpoints: Map<string, Map<string, LocalMpEndpoint>>;
}

export function createLocalMultiplayerStore(): LocalMultiplayerStore {
  return {
    roomKeys: new Map(),
    endpoints: new Map(),
  };
}

function validateRoom(room: unknown): asserts room is string {
  if (typeof room !== "string" || !ROOM_ID_PATTERN.test(room)) {
    throw new HttpError(400, "room ids must match [A-Za-z0-9_.-]{1,64}");
  }
}

function validateEndpointId(endpointId: unknown): asserts endpointId is string {
  if (
    typeof endpointId !== "string" ||
    endpointId.length === 0 ||
    Buffer.byteLength(endpointId) > MAX_ENDPOINT_ID_BYTES
  ) {
    throw new HttpError(400, "bad endpoint id");
  }
}

function validateAddr(addr: unknown): asserts addr is string {
  if (
    typeof addr !== "string" ||
    addr.length === 0 ||
    Buffer.byteLength(addr) > MAX_ADDR_BYTES
  ) {
    throw new HttpError(400, "bad addr");
  }
}

function generateRoomKey(nowMs: number): LocalMpRoomKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" });
  if (typeof jwk.d !== "string" || typeof jwk.x !== "string") {
    throw new Error("failed to generate multiplayer room key");
  }
  return {
    namespaceId: Buffer.from(jwk.x, "base64url").toString("hex"),
    namespaceSecret: Buffer.from(jwk.d, "base64url").toString("hex"),
    createdAtMs: nowMs,
  };
}

function hasRecentActivity(
  store: LocalMultiplayerStore,
  room: string,
  sinceMs: number,
): boolean {
  const roomEndpoints = store.endpoints.get(room);
  if (!roomEndpoints) return false;
  for (const endpoint of roomEndpoints.values()) {
    if (endpoint.updatedAtMs > sinceMs) return true;
  }
  return false;
}

function sweepStaleEndpoints(
  store: LocalMultiplayerStore,
  nowMs: number,
): void {
  const cutoff = nowMs - SWEEP_AFTER_MS;
  for (const [room, roomEndpoints] of store.endpoints) {
    for (const [endpointId, endpoint] of roomEndpoints) {
      if (endpoint.updatedAtMs < cutoff) roomEndpoints.delete(endpointId);
    }
    if (roomEndpoints.size === 0) store.endpoints.delete(room);
  }
}

export async function handleMultiplayerApi(
  state: SandboxState,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  if (!url.pathname.startsWith("/app-api/multiplayer/")) return false;

  const {
    multiplayer,
    localViewerId,
    hasDevelopmentScope,
    requireDevelopmentScope,
  } = state;

  if (method === "GET" && url.pathname === "/app-api/multiplayer/room-key") {
    requireDevelopmentScope("mp:list");
    const room = url.searchParams.get("room");
    validateRoom(room);
    const nowMs = Date.now();
    const rotateBefore = nowMs - ROOM_KEY_ROTATE_AFTER_MS;
    const existing = multiplayer.roomKeys.get(room);
    const stale =
      existing != null &&
      existing.createdAtMs < rotateBefore &&
      !hasRecentActivity(multiplayer, room, rotateBefore);
    const entry = !existing || stale ? generateRoomKey(nowMs) : existing;
    if (entry !== existing) multiplayer.roomKeys.set(room, entry);
    sendJson(
      response,
      hasDevelopmentScope("mp:join")
        ? {
            namespaceId: entry.namespaceId,
            namespaceSecret: entry.namespaceSecret,
          }
        : { namespaceId: entry.namespaceId },
    );
    return true;
  }

  if (method === "POST" && url.pathname === "/app-api/multiplayer/announce") {
    requireDevelopmentScope("mp:join");
    const body = await readJsonBody<{
      room?: unknown;
      endpointId?: unknown;
      addr?: unknown;
    }>(request);
    validateRoom(body.room);
    validateEndpointId(body.endpointId);
    validateAddr(body.addr);
    const nowMs = Date.now();
    let roomEndpoints = multiplayer.endpoints.get(body.room);
    if (!roomEndpoints) {
      roomEndpoints = new Map();
      multiplayer.endpoints.set(body.room, roomEndpoints);
    }
    const newlyInserted = !roomEndpoints.has(body.endpointId);
    roomEndpoints.set(body.endpointId, {
      memberId: localViewerId(),
      endpointId: body.endpointId,
      addr: body.addr,
      updatedAtMs: nowMs,
    });
    if (newlyInserted) sweepStaleEndpoints(multiplayer, nowMs);
    sendJson(response, { ttlSecs: ONLINE_TTL_SECS });
    return true;
  }

  if (method === "DELETE" && url.pathname === "/app-api/multiplayer/announce") {
    requireDevelopmentScope("mp:join");
    const room = url.searchParams.get("room");
    validateRoom(room);
    const roomEndpoints = multiplayer.endpoints.get(room);
    if (roomEndpoints) {
      const viewerId = localViewerId();
      for (const [endpointId, endpoint] of roomEndpoints) {
        if (endpoint.memberId === viewerId) roomEndpoints.delete(endpointId);
      }
      if (roomEndpoints.size === 0) multiplayer.endpoints.delete(room);
    }
    sendJson(response, null);
    return true;
  }

  if (method === "GET" && url.pathname === "/app-api/multiplayer/peers") {
    requireDevelopmentScope("mp:list");
    const room = url.searchParams.get("room");
    validateRoom(room);
    const cutoff = Date.now() - ONLINE_TTL_MS;
    const roomEndpoints = multiplayer.endpoints.get(room);
    const peers = roomEndpoints
      ? [...roomEndpoints.values()]
          .filter((endpoint) => endpoint.updatedAtMs > cutoff)
          .sort((left, right) => right.updatedAtMs - left.updatedAtMs)
          .map((endpoint) => ({
            memberId: endpoint.memberId,
            endpointId: endpoint.endpointId,
            addr: endpoint.addr,
            updatedAt: new Date(endpoint.updatedAtMs).toISOString(),
          }))
      : [];
    sendJson(response, { peers, ttlSecs: ONLINE_TTL_SECS });
    return true;
  }

  throw new HttpError(404, "not found");
}
