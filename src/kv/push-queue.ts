import type { PushedMutation } from "./write-refusal.js";

export interface PushReply {
  status: number;
  ok: boolean;
  json: unknown;
  text: string;
}

type Verdict = "accepted" | "unanswered" | "denied" | "unusable";

const MAX_REQUEST_BYTES = 1024 * 1024;
const UNUSABLE = new Set([400, 413, 422]);
const RETRYABLE = new Set([401, 408, 409, 429]);

function isMaypopRefusal(text: string): boolean {
  try {
    return typeof JSON.parse(text)?.code === "string";
  } catch {
    return false;
  }
}

function verdictOn({ status, ok, text }: PushReply): Verdict {
  if (ok) return "accepted";
  if (UNUSABLE.has(status)) return "unusable";
  if (status < 400 || status >= 500 || RETRYABLE.has(status))
    return "unanswered";
  return isMaypopRefusal(text) ? "denied" : "unanswered";
}

const bytesOf = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).length;

function inBatches<M>(mutations: readonly M[], envelopeBytes: number): M[][] {
  const batches: M[][] = [];
  let room = 0;
  for (const mutation of mutations) {
    const bytes = bytesOf(mutation) + 1;
    if (bytes > room) {
      batches.push([]);
      room = MAX_REQUEST_BYTES - envelopeBytes;
    }
    batches[batches.length - 1].push(mutation);
    room -= bytes;
  }
  return batches;
}

type PushEnd = {
  status: Exclude<Verdict, "unusable">;
  reply: PushReply;
};

const NOTHING_LEFT: PushEnd = {
  status: "accepted",
  reply: { status: 200, ok: true, json: null, text: "" },
};

export async function pushInOrder<M extends PushedMutation>(
  clientGroupID: string,
  mutations: readonly M[],
  post: (body: {
    clientGroupID: string;
    mutations: PushedMutation[];
  }) => Promise<PushReply>,
  onAccepted: (sent: readonly M[], json: unknown) => void,
): Promise<PushEnd> {
  const envelopeBytes = bytesOf({ clientGroupID, mutations: [] });

  async function discard(mutation: M): Promise<PushEnd> {
    const reply = await post({
      clientGroupID,
      mutations: [{ ...mutation, name: "discard", args: {} }],
    });
    const verdict = verdictOn(reply);
    if (verdict === "accepted") onAccepted([mutation], reply.json);
    return { status: verdict === "unusable" ? "unanswered" : verdict, reply };
  }

  async function send(batch: readonly M[]): Promise<PushEnd> {
    const alone = batch.length === 1;
    if (alone && envelopeBytes + bytesOf(batch[0]) > MAX_REQUEST_BYTES)
      return discard(batch[0]);
    const reply = await post({ clientGroupID, mutations: [...batch] });
    const status = verdictOn(reply);
    if (status !== "unusable") {
      if (status === "accepted") onAccepted(batch, reply.json);
      return { status, reply };
    }
    if (alone) return discard(batch[0]);
    const middle = Math.ceil(batch.length / 2);
    return sendAll([batch.slice(0, middle), batch.slice(middle)]);
  }

  async function sendAll(batches: readonly M[][]): Promise<PushEnd> {
    let end: PushEnd = NOTHING_LEFT;
    for (const batch of batches) {
      end = await send(batch);
      if (end.status !== "accepted") return end;
    }
    return end;
  }

  return sendAll(inBatches(mutations, envelopeBytes));
}
