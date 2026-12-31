const MAX_LABEL_CHARS = 40;
const MAX_BLOCKS = 6;
const MAX_STATS = 4;
const MAX_TEXT_VALUE_CHARS = 16;
const MAX_NUMBER = 1e15;
const BETWEEN_BLANK_ENDS = /[^\s\u0085](?:.*[^\s\u0085])?/s;
const NOT_ONE_LINE = /[\p{Cc}\p{Cs}\u2028\u2029]/u;
const STATS_FIELDS = new Set(["type", "items"]);
const STAT_FIELDS = new Set(["label", "value"]);

type FeedStatRecord = { label: string; value: number | string };

export type FeedBlockRecord = { type: "stats"; items: FeedStatRecord[] };

export function refused(reason: string): Error {
  return new Error(`bad_request: ${reason}`);
}

export function fields(raw: unknown, allowed: ReadonlySet<string>, at = "") {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw refused(`${at}expected an object`);
  }
  const unknown = Object.keys(raw).find((key) => !allowed.has(key));
  if (unknown !== undefined) {
    throw refused(`${at}unknown field \`${unknown}\``);
  }
  return raw as Record<string, unknown>;
}

function oneLine(raw: string, maxChars: number): string | undefined {
  const text = raw.match(BETWEEN_BLANK_ENDS)?.[0] ?? "";
  const chars = [...text].length;
  const fits = chars >= 1 && chars <= maxChars && !NOT_ONE_LINE.test(text);
  return fits ? text : undefined;
}

function statValue(raw: unknown, at: string): number | string {
  if (typeof raw === "number") {
    if (Math.abs(raw) <= MAX_NUMBER) return raw || 0;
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

export function cardBlocks(raw: unknown): FeedBlockRecord[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw refused("`blocks` must be an array");
  if (raw.length > MAX_BLOCKS) {
    throw refused(`a card has at most ${MAX_BLOCKS} blocks`);
  }
  return raw.length > 0 ? raw.map(validBlock) : undefined;
}
