import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { type KvPolicyAction, kvPolicyAllows } from "./kv-policy.js";
import type { SandboxState } from "./state.js";
import { deleteKvEntry, type JsonValue, type KvEntry } from "./store.js";

export async function handleKvApi(
  state: SandboxState,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const {
    localViewerId,
    kvPolicyRules,
    localDataRole,
    kv,
    pokeClients,
    poke,
    requireDevelopmentScope,
  } = state;
  if (method === "GET" && url.pathname === "/app-api/kv/poke") {
    response.writeHead(200, {
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
      "Content-Type": "text/event-stream",
    });
    response.write(": connected\n\n");
    pokeClients.add(response);
    response.on("close", () => pokeClients.delete(response));
    return true;
  }

  if (method === "POST" && url.pathname === "/app-api/kv/pull") {
    const body = await readJsonBody<{ cookie?: unknown }>(request);
    const cookie = typeof body.cookie === "number" ? body.cookie : -1;
    const patch =
      body.cookie === kv.value.version
        ? []
        : [
            { op: "clear" },
            ...Object.entries(kv.value.entries)
              .filter(([key, value]) =>
                kvPolicyAllows(
                  kvPolicyRules,
                  "sync",
                  key,
                  localViewerId(),
                  localDataRole(),
                  value,
                ),
              )
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([key, value]) => ({ op: "put", key, value })),
          ];
    const lastMutationIDChanges = Object.fromEntries(
      Object.entries(kv.value.clients).filter(
        ([clientId]) => (kv.value.clientVersions[clientId] ?? 0) > cookie,
      ),
    );
    sendJson(response, {
      cookie: kv.value.version,
      lastMutationIDChanges,
      patch,
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/app-api/kv/push") {
    requireDevelopmentScope("kv:write");
    const body = await readJsonBody<{
      mutations?: Array<{
        id: number;
        clientID: string;
        name: string;
        args: { key?: unknown; value?: JsonValue };
      }>;
    }>(request);
    const rejected: {
      clientID: string;
      id: number;
      reason: "not_allowed" | "invalid";
    }[] = [];
    await kv.update((data) => {
      for (const mutation of body.mutations ?? []) {
        const previous = data.clients[mutation.clientID] ?? 0;
        if (mutation.id <= previous) continue;
        if (mutation.id !== previous + 1) {
          throw new HttpError(409, "mutation is out of order");
        }
        data.version += 1;
        data.clients[mutation.clientID] = mutation.id;
        data.clientVersions[mutation.clientID] = data.version;
        const reject = (reason: "not_allowed" | "invalid", why: string) => {
          console.warn(`maypop: refused a KV write: ${why}`);
          rejected.push({
            clientID: mutation.clientID,
            id: mutation.id,
            reason,
          });
        };
        if (typeof mutation.args?.key !== "string") {
          reject("invalid", "invalid KV key");
          continue;
        }
        const key = mutation.args.key;
        if (Buffer.byteLength(key) > 1_024) {
          reject("invalid", "KV key exceeds 1024 bytes");
          continue;
        }
        const current = data.entries[key];
        if (mutation.name === "set" || mutation.name === "seed") {
          const seeding = mutation.name === "seed";
          const replaced = seeding ? undefined : current;
          const value = mutation.args.value ?? null;
          if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1_024) {
            reject("invalid", `the value for ${key} exceeds 262144 bytes`);
            continue;
          }
          const proposed: KvEntry = {
            value,
            author: localViewerId(),
            updatedAt: new Date().toISOString(),
          };
          const action: KvPolicyAction = replaced ? "update" : "create";
          if (
            !kvPolicyAllows(
              kvPolicyRules,
              action,
              key,
              localViewerId(),
              localDataRole(),
              replaced,
              proposed,
            )
          ) {
            reject("not_allowed", `KV policy denied ${action} for ${key}`);
            continue;
          }
          if (
            seeding &&
            (Object.hasOwn(data.entries, key) || data.deleted.includes(key))
          )
            continue;
          data.entries[key] = proposed;
        } else if (mutation.name === "del") {
          if (
            !kvPolicyAllows(
              kvPolicyRules,
              "delete",
              key,
              localViewerId(),
              localDataRole(),
              current,
            )
          ) {
            reject("not_allowed", `KV policy denied delete for ${key}`);
            continue;
          }
          deleteKvEntry(data, key);
        } else {
          reject("invalid", `unknown KV mutation: ${mutation.name}`);
        }
      }
    });
    poke();
    sendJson(response, { rejected });
    return true;
  }
  return false;
}
