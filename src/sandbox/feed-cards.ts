import { randomUUID } from "node:crypto";
import { validAppPath } from "./notify-routes.js";
import type { SandboxState } from "./state.js";

const MAX_KEY_BYTES = 128;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 1_000;
const CARD_FIELDS = new Set(["key", "title", "body", "path"]);
const KEY_SHAPE = /^[A-Za-z0-9_./:-]+$/;

type FeedCardRecord = {
  id: string;
  key: string;
  title: string;
  body?: string;
  path?: string;
  postedAt: string;
  updatedAt: string;
  sourceFunction: string;
};

export type FeedData = {
  schemaVersion: 1;
  cards: FeedCardRecord[];
};

type ValidCard = Pick<FeedCardRecord, "key" | "title" | "body" | "path">;

function refused(reason: string): Error {
  return new Error(`bad_request: ${reason}`);
}

function fields(raw: unknown, allowed: ReadonlySet<string>) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw refused("expected an object");
  }
  const unknown = Object.keys(raw).find((key) => !allowed.has(key));
  if (unknown !== undefined) throw refused(`unknown field \`${unknown}\``);
  return raw as Record<string, unknown>;
}

function cardKey(raw: unknown): string {
  if (typeof raw !== "string") throw refused("missing field `key`");
  if (raw.length > MAX_KEY_BYTES || !KEY_SHAPE.test(raw)) {
    throw refused(`a card key is 1-${MAX_KEY_BYTES} letters, digits and _-/.:`);
  }
  return raw;
}

function cardText(
  raw: unknown,
  what: string,
  maxChars: number,
): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== "string") throw refused(`\`${what}\` must be a string`);
  const trimmed = raw.trim();
  if (trimmed.includes("\0")) {
    throw refused(`a card's ${what} cannot hold a NUL character`);
  }
  if ([...trimmed].length > maxChars) {
    throw refused(`a card's ${what} is at most ${maxChars} characters`);
  }
  return trimmed === "" ? undefined : trimmed;
}

function validCard(raw: unknown): ValidCard {
  const args = fields(raw, CARD_FIELDS);
  const key = cardKey(args.key);
  if (typeof args.title !== "string") throw refused("missing field `title`");
  const title = cardText(args.title, "title", MAX_TITLE_CHARS);
  if (title === undefined) throw refused("a card needs a title");
  const body = cardText(args.body, "body", MAX_BODY_CHARS);
  let path: string | undefined;
  if (args.path !== undefined && args.path !== null) {
    if (typeof args.path !== "string" || !validAppPath(args.path)) {
      throw refused(
        "a card path is a path inside the app that starts with a single /",
      );
    }
    path = args.path;
  }
  return { key, title, body, path };
}

export async function postFeedCard(
  state: SandboxState,
  raw: unknown,
  sourceFunction: string,
): Promise<{ id: string; replaced: boolean }> {
  const card = validCard(raw);
  const now = new Date().toISOString();
  let result = { id: "", replaced: false };
  await state.feed.update((data) => {
    const live = data.cards.find((existing) => existing.key === card.key);
    if (live) {
      live.title = card.title;
      live.updatedAt = now;
      live.sourceFunction = sourceFunction;
      if (card.body === undefined) delete live.body;
      else live.body = card.body;
      if (card.path === undefined) delete live.path;
      else live.path = card.path;
      result = { id: live.id, replaced: true };
      return;
    }
    const id = randomUUID();
    data.cards.push({
      id,
      ...card,
      postedAt: now,
      updatedAt: now,
      sourceFunction,
    });
    result = { id, replaced: false };
  });
  return result;
}

export async function removeFeedCard(
  state: SandboxState,
  raw: unknown,
): Promise<{ removed: boolean }> {
  const key = cardKey(fields(raw, new Set(["key"])).key);
  let removed = false;
  await state.feed.update((data) => {
    const before = data.cards.length;
    data.cards = data.cards.filter((card) => card.key !== key);
    removed = data.cards.length < before;
  });
  return { removed };
}
