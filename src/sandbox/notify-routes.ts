import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { HttpError, readJsonBody, sendEmpty, sendJson } from "./http.js";
import type { NotificationRecord } from "./notification-inspector.js";
import type { AppMember } from "./remote-session.js";
import type { SandboxState } from "./state.js";
import type { JsonValue } from "./store.js";

const MAX_TOPICS_PER_USER_APP = 64;
const MAX_TOPIC_SUBSCRIBERS = 256;
const MAX_FUNCTION_FANOUT = 32;

const TITLE_MAX_CHARS = 120;
const BODY_MAX_CHARS = 500;
const PATH_MAX_CHARS = 512;
const MAX_DATA_BYTES = 4 * 1024;
const MAX_PAYLOAD_BYTES = 8 * 1024;
const ALLOWED_FUNCTION_NOTIFY_KEYS = new Set([
  "recipients",
  "topic",
  "all",
  "title",
  "body",
  "path",
  "data",
]);

export function validTopic(topic: unknown): topic is string {
  return (
    typeof topic === "string" &&
    topic.length >= 1 &&
    topic.length <= 64 &&
    !topic.startsWith(":") &&
    !topic.endsWith(":") &&
    /^[A-Za-z0-9_:-]+$/.test(topic)
  );
}

export function validAppPath(path: string): boolean {
  if (!path.startsWith("/") || path.length < 2) return false;
  const second = path[1];
  if (second === "/" || second === "\\") return false;
  if (path.includes("\\")) return false;
  const chars = [...path];
  if (chars.length > PATH_MAX_CHARS) return false;
  return !chars.some((character) => /\p{Cc}/u.test(character));
}

export function jsonContainsNul(value: unknown): boolean {
  if (typeof value === "string") return value.includes("\0");
  if (Array.isArray(value)) return value.some(jsonContainsNul);
  if (value && typeof value === "object") {
    return Object.entries(value).some(
      ([key, nested]) => key.includes("\0") || jsonContainsNul(nested),
    );
  }
  return false;
}

function isPlainObject(value: unknown): value is Record<string, JsonValue> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function validateNotificationContent(
  rawTitle: unknown,
  rawBody: unknown,
  rawPath: unknown,
  rawData: unknown,
): {
  title: string;
  body?: string;
  path?: string;
  data?: Record<string, JsonValue>;
} {
  if (typeof rawTitle !== "string") {
    throw new HttpError(400, "invalid title");
  }
  const title = rawTitle.trim();
  if (!title || [...title].length > TITLE_MAX_CHARS || title.includes("\0")) {
    throw new HttpError(400, "invalid title");
  }

  let body: string | undefined;
  if (rawBody != null) {
    if (typeof rawBody !== "string") {
      throw new HttpError(400, "invalid body");
    }
    const trimmed = rawBody.trim();
    if (trimmed) {
      if ([...trimmed].length > BODY_MAX_CHARS || trimmed.includes("\0")) {
        throw new HttpError(400, "body too long");
      }
      body = trimmed;
    }
  }

  let path: string | undefined;
  if (rawPath != null) {
    if (typeof rawPath !== "string") {
      throw new HttpError(400, "invalid path");
    }
    const trimmed = rawPath.trim();
    if (trimmed) {
      if (!validAppPath(trimmed)) {
        throw new HttpError(400, "invalid path");
      }
      path = trimmed;
    }
  }

  let data: Record<string, JsonValue> | undefined;
  let dataBytes = 0;
  if (rawData !== undefined && rawData !== null) {
    if (!isPlainObject(rawData)) {
      throw new HttpError(400, "data must be a JSON object");
    }
    if (jsonContainsNul(rawData)) {
      throw new HttpError(400, "data must not contain NUL characters");
    }
    dataBytes = Buffer.byteLength(JSON.stringify(rawData));
    if (dataBytes > MAX_DATA_BYTES) {
      throw new HttpError(400, "data exceeds 4 KiB limit");
    }
    data = rawData;
  }

  const totalBytes =
    Buffer.byteLength(title) +
    (body ? Buffer.byteLength(body) : 0) +
    (path ? Buffer.byteLength(path) : 0) +
    dataBytes;
  if (totalBytes > MAX_PAYLOAD_BYTES) {
    throw new HttpError(400, "notification payload exceeds 8 KiB limit");
  }

  return { title, body, path, data };
}

function listUserTopics(state: SandboxState, userId: string): string[] {
  const topics = state.notifySubscriptions.value.subscriptions[userId] ?? [];
  return [...topics].sort((left, right) =>
    left < right ? -1 : left > right ? 1 : 0,
  );
}

export async function subscribeUserTopic(
  state: SandboxState,
  userId: string,
  topic: unknown,
): Promise<void> {
  if (!validTopic(topic)) {
    throw new HttpError(400, "invalid topic");
  }
  await state.notifySubscriptions.update((data) => {
    const current = data.subscriptions[userId] ?? [];
    if (current.includes(topic)) return;
    if (current.length >= MAX_TOPICS_PER_USER_APP) {
      throw new HttpError(400, "topic subscription limit reached");
    }
    data.subscriptions[userId] = [...current, topic].sort((left, right) =>
      left < right ? -1 : left > right ? 1 : 0,
    );
  });
}

export async function unsubscribeUserTopic(
  state: SandboxState,
  userId: string,
  topic: unknown,
): Promise<void> {
  if (!validTopic(topic)) {
    throw new HttpError(400, "invalid topic");
  }
  await state.notifySubscriptions.update((data) => {
    const current = data.subscriptions[userId];
    if (!current) return;
    const next = current.filter((item) => item !== topic);
    if (next.length === 0) {
      delete data.subscriptions[userId];
    } else {
      data.subscriptions[userId] = next;
    }
  });
}

export function topicSubscribers(
  state: SandboxState,
  topic: unknown,
  reachableMemberIds: ReadonlySet<string>,
): string[] {
  if (!validTopic(topic)) {
    throw new HttpError(400, "invalid topic");
  }
  return Object.entries(state.notifySubscriptions.value.subscriptions)
    .filter(
      ([userId, topics]) =>
        reachableMemberIds.has(userId) && topics.includes(topic),
    )
    .map(([userId]) => userId)
    .sort((left, right) => (left < right ? -1 : left > right ? 1 : 0))
    .slice(0, MAX_TOPIC_SUBSCRIBERS);
}

export async function recordFunctionNotification(
  state: SandboxState,
  rawArgs: unknown,
  context: {
    functionName: string;
    sender: Pick<AppMember, "id" | "username">;
    members: AppMember[];
  },
): Promise<{ accepted: true }> {
  if (!isPlainObject(rawArgs)) {
    throw new HttpError(400, "notify payload must be a JSON object");
  }
  for (const key of Object.keys(rawArgs)) {
    if (!ALLOWED_FUNCTION_NOTIFY_KEYS.has(key)) {
      throw new HttpError(400, `unknown notify field: ${key}`);
    }
  }

  const hasRecipients =
    rawArgs.recipients !== undefined && rawArgs.recipients !== null;
  const hasTopic = rawArgs.topic !== undefined && rawArgs.topic !== null;
  const hasAll = rawArgs.all !== undefined && rawArgs.all !== null;
  const targetCount = Number(hasRecipients) + Number(hasTopic) + Number(hasAll);
  if (targetCount !== 1) {
    throw new HttpError(
      400,
      "specify exactly one of recipients, topic, or all",
    );
  }

  const content = validateNotificationContent(
    rawArgs.title,
    rawArgs.body,
    rawArgs.path,
    rawArgs.data,
  );

  let requestedTo: "all" | string[];
  let resolved: AppMember[];
  let topic: string | undefined;
  let data = content.data ? { ...content.data } : undefined;

  if (hasRecipients) {
    const rawRecipients = rawArgs.recipients;
    if (
      !Array.isArray(rawRecipients) ||
      rawRecipients.length === 0 ||
      rawRecipients.length > MAX_FUNCTION_FANOUT ||
      !rawRecipients.every((id): id is string => typeof id === "string")
    ) {
      throw new HttpError(400, "invalid recipients");
    }
    const wanted = new Set(rawRecipients);
    requestedTo = [...wanted];
    resolved = context.members.filter((member) => wanted.has(member.id));
  } else if (hasTopic) {
    if (!validTopic(rawArgs.topic)) {
      throw new HttpError(400, "invalid topic");
    }
    topic = rawArgs.topic;
    const reachableIds = new Set(context.members.map((member) => member.id));
    const subscribedIds = topicSubscribers(state, topic, reachableIds);
    const subscribedSet = new Set(subscribedIds);
    requestedTo = subscribedIds;
    resolved = context.members.filter((member) => subscribedSet.has(member.id));
    data = { ...(data ?? {}), appTopic: topic };
  } else {
    if (rawArgs.all !== true) {
      throw new HttpError(400, "all must be true when specified");
    }
    requestedTo = "all";
    resolved = context.members;
  }

  const record: NotificationRecord = {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    sender: context.sender,
    requestedTo,
    recipients: resolved.map(({ id, username }) => ({ id, username })),
    title: content.title,
    ...(content.body ? { body: content.body } : {}),
    ...(content.path ? { path: content.path } : {}),
    ...(topic ? { topic } : {}),
    ...(data ? { data } : {}),
    sourceFunction: context.functionName,
  };
  await state.notifications.update((store) => {
    store.notifications.push(record);
  });
  return { accepted: true };
}

async function requireMemberViewer(state: SandboxState): Promise<AppMember> {
  if (
    state.development.mode === "sandbox" &&
    state.activeSandboxViewer().anonymous
  ) {
    throw new HttpError(403, "topic subscriptions require a signed-in member");
  }
  return state.currentViewer();
}

export async function handleNotify(
  state: SandboxState,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
  hasLocalFunctions: () => Promise<boolean> = async () => false,
): Promise<boolean> {
  const {
    development,
    notifications,
    currentViewer,
    currentMembers,
    requireDevelopmentScope,
  } = state;

  if (url.pathname === "/app-api/notify/subscriptions") {
    if (
      development.mode === "connected" &&
      development.notifications === "live"
    ) {
      return false;
    }
    const viewer = await requireMemberViewer(state);
    if (method === "GET") {
      sendJson(response, { topics: listUserTopics(state, viewer.id) });
      return true;
    }
    if (method === "POST") {
      const body = await readJsonBody<{ topic?: unknown }>(request);
      await subscribeUserTopic(state, viewer.id, body.topic);
      sendEmpty(response);
      return true;
    }
    throw new HttpError(405, "method not allowed");
  }

  if (url.pathname.startsWith("/app-api/notify/subscriptions/")) {
    if (
      development.mode === "connected" &&
      development.notifications === "live"
    ) {
      return false;
    }
    if (method !== "DELETE") {
      throw new HttpError(405, "method not allowed");
    }
    const viewer = await requireMemberViewer(state);
    const rawSegment = url.pathname.slice(
      "/app-api/notify/subscriptions/".length,
    );
    let topic: string;
    try {
      topic = decodeURIComponent(rawSegment);
    } catch {
      throw new HttpError(400, "invalid topic");
    }
    await unsubscribeUserTopic(state, viewer.id, topic);
    sendEmpty(response);
    return true;
  }

  if (url.pathname === "/app-api/notify") {
    if (development.notifications === "disabled") {
      throw new HttpError(
        403,
        "notifications are disabled for local development",
      );
    }
    if (development.notifications === "inspect") {
      if (method !== "POST") throw new HttpError(405, "method not allowed");
      if (development.mode !== "connected" && (await hasLocalFunctions())) {
        throw new HttpError(
          403,
          "direct client notifications are disabled when server functions are configured",
        );
      }
      requireDevelopmentScope("notify:send");
      const body = await readJsonBody<{
        to?: "all" | string[];
        title?: unknown;
        body?: unknown;
        path?: unknown;
      }>(request);
      const content = validateNotificationContent(
        body.title,
        body.body,
        body.path,
        undefined,
      );
      if (
        body.to !== "all" &&
        (!Array.isArray(body.to) ||
          body.to.length === 0 ||
          body.to.length > 256 ||
          body.to.some((id) => typeof id !== "string"))
      ) {
        throw new HttpError(400, "invalid recipients");
      }
      const members = await currentMembers();
      const sender = await currentViewer();
      const to = body.to;
      const recipients = Array.isArray(to)
        ? members.filter((member) => to.includes(member.id))
        : members.filter((member) => member.id !== sender.id);
      const record: NotificationRecord = {
        id: randomUUID(),
        createdAt: new Date().toISOString(),
        sender: { id: sender.id, username: sender.username },
        requestedTo: body.to,
        recipients: recipients.map(({ id, username }) => ({ id, username })),
        title: content.title,
        ...(content.body ? { body: content.body } : {}),
        ...(content.path ? { path: content.path } : {}),
      };
      await notifications.update((data) => {
        data.notifications.push(record);
      });
      console.info(
        `[maypop] captured notification “${record.title}” for ${record.recipients.length} recipient${record.recipients.length === 1 ? "" : "s"}`,
      );
      sendEmpty(response);
      return true;
    }
  }
  return false;
}
