import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { paginateDriveFiles } from "./drive-routes.js";
import { postFeedCard, removeFeedCard } from "./feed-cards.js";
import type { LocalFunctionDefinition } from "./function-config.js";
import { validateCid, validateDriveName } from "./http.js";
import { kvPolicyAllows } from "./kv-policy.js";
import {
  jsonContainsNul,
  recordFunctionNotification,
  subscribeUserTopic,
  topicSubscribers,
  unsubscribeUserTopic,
  validTopic,
} from "./notify-routes.js";
import type { SandboxState } from "./state.js";
import { deleteKvEntry, type JsonValue } from "./store.js";

const MAX_DRIVE_IO_BYTES = 8 << 20;
const MAX_LOGS = 64;
const MAX_LOG_ENTRY_BYTES = 1024;
const ALLOWED_SUBSCRIPTION_KEYS = new Set(["topic", "userId"]);

type Args = Record<string, JsonValue>;

function requiredString(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string") {
    throw new Error(`missing string field \`${key}\``);
  }
  return value;
}

function parseSubscriptionArgs(args: Args): { topic: string; userId?: string } {
  for (const key of Object.keys(args)) {
    if (!ALLOWED_SUBSCRIPTION_KEYS.has(key)) {
      throw new Error(`unknown subscription field \`${key}\``);
    }
  }
  const topic = requiredString(args, "topic");
  if (!validTopic(topic)) {
    throw new Error("invalid topic");
  }
  const rawUserId = args.userId;
  if (rawUserId !== undefined && rawUserId !== null) {
    if (typeof rawUserId !== "string" || !rawUserId) {
      throw new Error("invalid userId");
    }
    return { topic, userId: rawUserId };
  }
  return { topic };
}

export function callerPersona(state: SandboxState) {
  const viewer = state.activeSandboxViewer();
  const isMember = viewer.session === "member";
  const isAdmin = isMember && viewer.role === "admin";
  const isEditor =
    isMember && (viewer.role === "editor" || viewer.role === "admin");
  const isOwner = isAdmin && !state.development.viewer;
  return {
    appId: state.identity.appId,
    userId: viewer.anonymous ? null : state.localViewerId(),
    roles: [viewer.role],
    isOwner,
    isAdmin,
    isEditor,
    isMember,
    scopes: state.developmentScopes(),
    source: "http",
    viewer,
    members: state.localMembers(),
  };
}

export function createFunctionHost(
  state: SandboxState,
  config: LocalFunctionDefinition,
  who: ReturnType<typeof callerPersona>,
  logs: unknown[],
  functions: readonly LocalFunctionDefinition[],
) {
  const { viewer, members, isEditor: _isEditor, isMember, ...caller } = who;
  const { kv, kvPolicyRules, drive, driveFilesDirectory } = state;
  const author = caller.userId ?? state.identity.viewerId;
  const elevated = config.elevated;
  const scopeList = caller.scopes.split(/\s+/).filter(Boolean);
  const hasScope = (scope: string) => scopeList.includes(scope);

  const visible = (key: string) =>
    elevated ||
    (hasScope("kv:read") &&
      kvPolicyAllows(
        kvPolicyRules,
        "read",
        key,
        author,
        viewer.role,
        kv.value.entries[key],
      ));

  async function mutateKv(key: string, value: JsonValue | undefined) {
    if (
      typeof key !== "string" ||
      key.length === 0 ||
      key.includes("\0") ||
      Buffer.byteLength(key) > 1024 ||
      (value !== undefined &&
        (jsonContainsNul(value) ||
          Buffer.byteLength(JSON.stringify(value)) > 262_144))
    ) {
      throw new Error("Invalid KV mutation");
    }
    await kv.update((data) => {
      const current = Object.hasOwn(data.entries, key)
        ? data.entries[key]
        : undefined;
      const entryAuthor = elevated
        ? "00000000-0000-0000-0000-000000000000"
        : author;
      const proposed =
        value === undefined
          ? undefined
          : { value, author: entryAuthor, updatedAt: new Date().toISOString() };
      const action = !proposed ? "delete" : current ? "update" : "create";
      if (
        !elevated &&
        (!hasScope("kv:write") ||
          !kvPolicyAllows(
            kvPolicyRules,
            action,
            key,
            author,
            viewer.role,
            current,
            proposed,
          ))
      ) {
        throw new Error("KV write denied");
      }
      if (proposed) {
        Object.defineProperty(data.entries, key, {
          value: proposed,
          enumerable: true,
          writable: true,
          configurable: true,
        });
      } else {
        deleteKvEntry(data, key);
      }
      data.version += 1;
    });
    state.poke();
    return null;
  }

  function resolveSubscriptionTarget(userId: string | undefined): string {
    if (userId !== undefined) {
      if (!isMember) throw new Error("forbidden");
      const member = members.find((candidate) => candidate.id === userId);
      if (!member) throw new Error("Member not found");
      return member.id;
    }
    if (!caller.userId) {
      throw new Error("Topic subscription requires a signed-in member");
    }
    return caller.userId;
  }

  return async (op: string, rawArgs: unknown): Promise<unknown> => {
    const args: Args =
      rawArgs && typeof rawArgs === "object" && !Array.isArray(rawArgs)
        ? (rawArgs as Args)
        : {};
    switch (op) {
      case "caller":
        return caller;
      case "members":
        return members;
      case "kv-get": {
        const key = requiredString(args, "key");
        return Object.hasOwn(kv.value.entries, key) && visible(key)
          ? kv.value.entries[key].value
          : null;
      }
      case "kv-set": {
        const key = requiredString(args, "key");
        return mutateKv(key, args.value ?? null);
      }
      case "kv-delete": {
        const key = requiredString(args, "key");
        return mutateKv(key, undefined);
      }
      case "kv-count":
      case "kv-query": {
        const prefix = requiredString(args, "prefix");
        const after = typeof args.after === "string" ? args.after : undefined;
        const keys = Object.keys(kv.value.entries)
          .filter((key) => key.startsWith(prefix) && visible(key))
          .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0));
        if (op === "kv-count") return keys.length;
        const afterFiltered =
          after === undefined ? keys : keys.filter((key) => key > after);
        const rawLimit = typeof args.limit === "number" ? args.limit : 50;
        const limit = Math.max(1, Math.min(100, Math.trunc(rawLimit) || 50));
        const pageKeys = afterFiltered.slice(0, limit);
        const hasMore = afterFiltered.length > pageKeys.length;
        const entries = pageKeys.map((key) => ({
          key,
          value: kv.value.entries[key].value,
        }));
        return {
          entries,
          nextCursor: hasMore ? (entries.at(-1)?.key ?? null) : null,
          hasMore,
        };
      }
      case "emit": {
        const topic = requiredString(args, "topic");
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(topic)) {
          throw new Error("Invalid event topic");
        }
        return mutateKv(`events/${topic}/${randomUUID()}`, args.data ?? null);
      }
      case "drive-write": {
        if (!hasScope("drive:write")) {
          throw new Error("missing scope for drive:write");
        }
        const name = requiredString(args, "name");
        const base64 = requiredString(args, "base64");
        const mimeType =
          typeof args.mimeType === "string"
            ? args.mimeType
            : "application/octet-stream";
        validateDriveName(name);
        const bytes = Buffer.from(base64, "base64");
        if (bytes.length > MAX_DRIVE_IO_BYTES) {
          throw new Error("drive upload too large");
        }
        const file = {
          id: randomUUID(),
          cid: randomUUID(),
          name,
          mimeType,
          size: bytes.length,
          uploadedBy: author,
          createdAt: new Date().toISOString(),
        };
        await writeFile(join(driveFilesDirectory, file.cid), bytes);
        await drive.update((data) => data.files.push(file));
        return file;
      }
      case "drive-list": {
        if (!hasScope("drive:read")) {
          throw new Error("missing scope for drive:read");
        }
        const prefix = typeof args.prefix === "string" ? args.prefix : "";
        const after =
          typeof args.after === "string" && args.after.length > 0
            ? args.after
            : undefined;
        const limit =
          typeof args.limit === "number" ? Math.trunc(args.limit) : undefined;
        if (after === undefined && limit === undefined) {
          const page = paginateDriveFiles(drive.value.files, {
            prefix,
            limit: 1_000,
            maxLimit: 1_000,
          });
          if (page.hasMore) {
            throw new Error(
              "bad_request: drive.list exceeds 1000 files; pass { limit, after } pagination",
            );
          }
          return page.files;
        }
        return paginateDriveFiles(drive.value.files, {
          prefix,
          after,
          limit,
          maxLimit: 100,
        });
      }
      case "drive-metadata":
      case "drive-read":
      case "drive-url": {
        if (!hasScope("drive:read")) {
          throw new Error("missing scope for drive:read");
        }
        const name = requiredString(args, "name");
        const file = [...drive.value.files]
          .reverse()
          .find((candidate) => candidate.name === name);
        if (!file) throw new Error("File not found");
        validateCid(file.cid);
        if (op === "drive-metadata") return file;
        if (op === "drive-url") {
          return {
            file,
            url: `/_maypop/drive/${encodeURIComponent(file.cid)}`,
          };
        }
        const bytes = await readFile(join(driveFilesDirectory, file.cid));
        if (bytes.length > MAX_DRIVE_IO_BYTES) {
          throw new Error("drive file exceeds 8 MiB limit");
        }
        return { file, base64: bytes.toString("base64") };
      }
      case "drive-delete": {
        if (!hasScope("drive:write")) {
          throw new Error("missing scope for drive:write");
        }
        if (typeof args.name === "string") {
          const files = drive.value.files.filter(
            (candidate) => candidate.name === args.name,
          );
          if (files.length === 0) throw new Error("File not found");
          const cids = new Set(files.map((file) => file.cid));
          await drive.update((data) => {
            data.files = data.files.filter((file) => !cids.has(file.cid));
          });
          for (const file of files) {
            validateCid(file.cid);
            await rm(join(driveFilesDirectory, file.cid), { force: true });
          }
          return null;
        }
        const cid = requiredString(args, "cid");
        validateCid(cid);
        const existing = drive.value.files.find((file) => file.cid === cid);
        if (!existing) throw new Error("File not found");
        await drive.update((data) => {
          data.files = data.files.filter((file) => file.cid !== cid);
        });
        await rm(join(driveFilesDirectory, cid), { force: true });
        return null;
      }
      case "products":
        return { status: "available", products: [] };
      case "owned":
        return { skus: [] };
      case "notify": {
        if (!config.notify || state.development.notifications === "disabled") {
          throw new Error("notify permission denied");
        }
        if (!isMember && (args.topic != null || args.all != null)) {
          throw new Error("forbidden");
        }
        return recordFunctionNotification(state, args, {
          functionName: config.name,
          sender: { id: author, username: viewer.username },
          members,
        });
      }
      case "subscribers": {
        if (!config.notify) throw new Error("notify permission denied");
        if (!isMember) throw new Error("forbidden");
        const topic = requiredString(args, "topic");
        const reachableIds = new Set(members.map((member) => member.id));
        return topicSubscribers(state, topic, reachableIds);
      }
      case "notify-subscribe": {
        if (!config.notify) throw new Error("notify permission denied");
        const { topic, userId } = parseSubscriptionArgs(args);
        const target = resolveSubscriptionTarget(userId);
        await subscribeUserTopic(state, target, topic);
        return { subscribed: true, topic };
      }
      case "notify-unsubscribe": {
        if (!config.notify) throw new Error("notify permission denied");
        const { topic, userId } = parseSubscriptionArgs(args);
        const target = resolveSubscriptionTarget(userId);
        await unsubscribeUserTopic(state, target, topic);
        return { subscribed: false, topic };
      }
      case "feed-post":
        if (!config.feed) throw new Error("feed permission denied");
        return postFeedCard(state, rawArgs, config, functions);
      case "feed-remove":
        if (!config.feed) throw new Error("feed permission denied");
        return removeFeedCard(state, rawArgs);
      case "log": {
        const serialized = JSON.stringify(args);
        if (
          logs.length < MAX_LOGS &&
          Buffer.byteLength(serialized) <= MAX_LOG_ENTRY_BYTES
        ) {
          logs.push(args);
        }
        return null;
      }
      case "ai-models":
        return {
          data: [
            { id: "lite", description: "Offline lite model" },
            { id: "smart", description: "Offline smart model" },
          ],
        };
      case "ai-chat":
        return {
          choices: [
            { message: { role: "assistant", content: "Offline response" } },
          ],
        };
      case "ai-decide":
        return { id: "offline-decision", model: "offline", answers: {} };
      case "ai-image":
        return {
          data: [
            {
              b64_json:
                "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aXcAAAAASUVORK5CYII=",
            },
          ],
        };
      case "ai-transcribe":
        return { text: "Offline transcript" };
      case "ai-audio":
      case "ai-video":
        return { data: [] };
      default:
        throw new Error(`Unsupported host operation: ${op}`);
    }
  };
}
