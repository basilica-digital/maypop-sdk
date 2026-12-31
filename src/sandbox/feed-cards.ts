import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import {
  type LocalFunctionDefinition,
  validateFunctionInput,
} from "./function-config.js";
import { jsonContainsNul, validAppPath } from "./notify-routes.js";
import type { SandboxState } from "./state.js";

const MAX_KEY_BYTES = 128;
const MAX_TITLE_CHARS = 120;
const MAX_BODY_CHARS = 1_000;
const MAX_BUTTONS = 6;
const MAX_LABEL_CHARS = 40;
const MAX_INPUT_BYTES = 2_048;
const MAX_TALLIES = 2;
const MAX_KV_KEY_BYTES = 1_024;
const USER_ID_SUFFIX_BYTES = 37;
const MAX_TALLY_BYTES = MAX_KV_KEY_BYTES - USER_ID_SUFFIX_BYTES;
const MAX_BLOCKS = 6;
const MAX_STATS = 4;
const MAX_TEXT_VALUE_CHARS = 16;
const MAX_NUMBER = 1e15;
const CARD_FIELDS = new Set([
  "key",
  "title",
  "body",
  "path",
  "blocks",
  "buttons",
]);
const BLANK_ENDS = /^[\s\u0085]+|[\s\u0085]+$/g;
const LINE_BREAKS = /[\p{Cc}\u2028\u2029]/u;
const STATS_FIELDS = new Set(["type", "items"]);
const STAT_FIELDS = new Set(["label", "value"]);
const BUTTON_FIELDS = new Set(["id", "label", "run", "input", "undo", "tally"]);
const KEY_SHAPE = /^[A-Za-z0-9_./:-]+$/;
const BUTTON_ID_SHAPE = /^[A-Za-z0-9_-]{1,32}$/;

type FeedButtonRecord = {
  id: string;
  label: string;
  run: string;
  input?: Record<string, unknown>;
  undo?: Record<string, unknown>;
  tally?: string;
};

type FeedStatRecord = { label: string; value: number | string };

type FeedBlockRecord = { type: "stats"; items: FeedStatRecord[] };

type FeedCardRecord = {
  id: string;
  key: string;
  title: string;
  body?: string;
  path?: string;
  blocks?: FeedBlockRecord[];
  buttons?: FeedButtonRecord[];
  postedAt: string;
  updatedAt: string;
  sourceFunction: string;
};

export type FeedData = {
  schemaVersion: 1;
  cards: FeedCardRecord[];
};

type ValidCard = Pick<
  FeedCardRecord,
  "key" | "title" | "body" | "path" | "blocks" | "buttons"
>;

function refused(reason: string): Error {
  return new Error(`bad_request: ${reason}`);
}

function fields(raw: unknown, allowed: ReadonlySet<string>, at = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw refused(`${at}expected an object`);
  }
  const unknown = Object.keys(raw).find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    throw refused(`${at}unknown field \`${unknown}\``);
  }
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

function buttonInput(
  raw: unknown,
  field: "input" | "undo",
  id: string,
  run: LocalFunctionDefinition,
): Record<string, unknown> | undefined {
  const input = raw ?? {};
  if (Buffer.byteLength(JSON.stringify(input)) > MAX_INPUT_BYTES) {
    throw refused(
      `button \`${id}\` has an ${field} over ${MAX_INPUT_BYTES} bytes of JSON`,
    );
  }
  if (jsonContainsNul(input)) {
    throw refused(`button \`${id}\` has an ${field} with a NUL character`);
  }
  const invalid = validateFunctionInput(run, input);
  if (invalid) {
    throw refused(
      `button \`${id}\` has an ${field} that \`${run.name}\` does not accept: ${invalid}`,
    );
  }
  return (raw ?? undefined) as Record<string, unknown> | undefined;
}

function buttonTally(raw: unknown, id: string): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (
    typeof raw !== "string" ||
    raw === "" ||
    raw.endsWith("/") ||
    jsonContainsNul(raw) ||
    Buffer.byteLength(raw) > MAX_TALLY_BYTES
  ) {
    throw refused(
      `button \`${id}\` needs a tally that is a KV key prefix of 1-${MAX_TALLY_BYTES} bytes with no / at the end`,
    );
  }
  return raw;
}

function validButton(
  raw: unknown,
  functions: readonly LocalFunctionDefinition[],
): FeedButtonRecord {
  const args = fields(raw, BUTTON_FIELDS);
  const { id } = args;
  if (typeof id !== "string") throw refused("missing field `id`");
  if (!BUTTON_ID_SHAPE.test(id)) {
    throw refused("a button id is 1-32 letters, digits, _ and -");
  }
  if (typeof args.label !== "string") throw refused("missing field `label`");
  const label = args.label.trim();
  const labelChars = [...label].length;
  if (
    labelChars < 1 ||
    labelChars > MAX_LABEL_CHARS ||
    jsonContainsNul(label)
  ) {
    throw refused(
      `button \`${id}\` needs a label of 1-${MAX_LABEL_CHARS} characters`,
    );
  }
  if (typeof args.run !== "string") throw refused("missing field `run`");
  const run = functions.find((fn) => fn.name === args.run);
  if (!run) {
    throw refused(
      `button \`${id}\` runs \`${args.run}\`, which is not a live function of this app`,
    );
  }
  if (
    (run.access !== "signed_in" && run.access !== "any") ||
    run.roles.length > 0
  ) {
    throw refused(
      `button \`${id}\` runs \`${run.name}\`, which not every signed-in person can use: give it access = "signed_in" and no roles`,
    );
  }
  const input = buttonInput(args.input, "input", id, run);
  const tally = buttonTally(args.tally, id);
  const takesBack = args.undo !== undefined && args.undo !== null;
  if (takesBack && tally === undefined) {
    throw refused(
      `button \`${id}\` has an \`undo\` but no \`tally\`, so there is no choice to take back`,
    );
  }
  const undo = takesBack ? buttonInput(args.undo, "undo", id, run) : undefined;
  return { id, label, run: run.name, input, undo, tally };
}

function cardButtons(
  raw: unknown,
  poster: LocalFunctionDefinition,
  functions: readonly LocalFunctionDefinition[],
): FeedButtonRecord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw refused("`buttons` must be an array");
  if (raw.length > MAX_BUTTONS) {
    throw refused(`a card has at most ${MAX_BUTTONS} buttons`);
  }
  const buttons = raw.map((button) => validButton(button, functions));
  if (new Set(buttons.map(({ id }) => id)).size < buttons.length) {
    throw refused("each button on a card needs its own id");
  }
  const tallies = new Set(buttons.flatMap(({ tally }) => tally ?? []));
  if (tallies.size > MAX_TALLIES) {
    throw refused(
      `the buttons on a card use at most ${MAX_TALLIES} different tallies`,
    );
  }
  const tallied = buttons.find(({ tally }) => tally !== undefined);
  if (tallied && !poster.elevated) {
    throw refused(
      `button \`${tallied.id}\` has a \`tally\`, which shows every reader a count of the app's saved records: the function that posts the card needs elevated = true`,
    );
  }
  return buttons.length > 0 ? buttons : undefined;
}

function oneLine(raw: string, maxChars: number): string | undefined {
  const text = raw.replace(BLANK_ENDS, "");
  const chars = [...text].length;
  const fits = chars >= 1 && chars <= maxChars && !LINE_BREAKS.test(text);
  return fits ? text : undefined;
}

function statValue(raw: unknown, at: string): number | string {
  if (typeof raw === "number") {
    if (Math.abs(raw) <= MAX_NUMBER) return raw;
    throw refused(`${at}a stat's number is from -1e15 to 1e15`);
  }
  if (raw === undefined) throw refused(`${at}missing field \`value\``);
  if (typeof raw !== "string") {
    throw refused(`${at}a stat's \`value\` is a number or a short text`);
  }
  const text = oneLine(raw, MAX_TEXT_VALUE_CHARS);
  if (text !== undefined) return text;
  throw refused(
    `${at}a stat's text \`value\` is 1-${MAX_TEXT_VALUE_CHARS} characters on one line`,
  );
}

function validStat(raw: unknown, at: string): FeedStatRecord {
  const args = fields(raw, STAT_FIELDS, at);
  if (typeof args.label !== "string") {
    throw refused(`${at}missing field \`label\``);
  }
  const label = oneLine(args.label, MAX_LABEL_CHARS);
  if (label === undefined) {
    throw refused(
      `${at}a stat's \`label\` is 1-${MAX_LABEL_CHARS} characters on one line`,
    );
  }
  return { label, value: statValue(args.value, at) };
}

function validBlock(raw: unknown, index: number): FeedBlockRecord {
  const at = `block ${index + 1}: `;
  const { type } = (raw ?? {}) as { type?: unknown };
  if (typeof type !== "string") throw refused(`${at}missing field \`type\``);
  if (type !== "stats") {
    throw refused(`${at}unknown variant \`${type}\`, expected \`stats\``);
  }
  const { items } = fields(raw, STATS_FIELDS, at);
  if (!Array.isArray(items)) throw refused(`${at}missing field \`items\``);
  if (items.length < 1 || items.length > MAX_STATS) {
    throw refused(`${at}\`stats\` has 1-${MAX_STATS} items`);
  }
  return { type, items: items.map((item) => validStat(item, at)) };
}

function cardBlocks(raw: unknown): FeedBlockRecord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw refused("`blocks` must be an array");
  if (raw.length > MAX_BLOCKS) {
    throw refused(`a card has at most ${MAX_BLOCKS} blocks`);
  }
  return raw.length > 0 ? raw.map(validBlock) : undefined;
}

function validCard(
  raw: unknown,
  poster: LocalFunctionDefinition,
  functions: readonly LocalFunctionDefinition[],
): ValidCard {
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
  const buttons = cardButtons(args.buttons, poster, functions);
  const blocks = cardBlocks(args.blocks);
  return { key, title, body, path, blocks, buttons };
}

export async function postFeedCard(
  state: SandboxState,
  raw: unknown,
  poster: LocalFunctionDefinition,
  functions: readonly LocalFunctionDefinition[],
): Promise<{ id: string; replaced: boolean }> {
  const card = validCard(raw, poster, functions);
  const now = new Date().toISOString();
  let result = { id: "", replaced: false };
  await state.feed.update((data) => {
    const live = data.cards.find((existing) => existing.key === card.key);
    if (live) {
      live.title = card.title;
      live.updatedAt = now;
      live.sourceFunction = poster.name;
      if (card.body === undefined) delete live.body;
      else live.body = card.body;
      if (card.path === undefined) delete live.path;
      else live.path = card.path;
      if (card.blocks === undefined) delete live.blocks;
      else live.blocks = card.blocks;
      if (card.buttons === undefined) delete live.buttons;
      else live.buttons = card.buttons;
      result = { id: live.id, replaced: true };
      return;
    }
    const id = randomUUID();
    data.cards.push({
      id,
      ...card,
      postedAt: now,
      updatedAt: now,
      sourceFunction: poster.name,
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
