/** What a visible app and the drain page both store under a kv key; prefixes and mutator names match `v1.js` and the backend. */

import type { WriteTransaction } from "replicache";
import type { RefusedMutation, WriteActor } from "./write-refusal.js";

const MULTIPLAYER_PREFIX = "~mp/";
const CHAT_PREFIX = "~chat/";

export function matchesVisiblePrefix(prefix: string, key: string): boolean {
  return (
    key.startsWith(prefix) &&
    (!key.startsWith(MULTIPLAYER_PREFIX) ||
      prefix.startsWith(MULTIPLAYER_PREFIX)) &&
    (!key.startsWith(CHAT_PREFIX) || prefix.startsWith(CHAT_PREFIX))
  );
}

export const isVisible = ({ refusal }: RefusedMutation): boolean =>
  matchesVisiblePrefix("", refusal.key);

export const UNCHECKED_LICENSE_KEY = "l0000000000000000000000000000000";

export interface KvStoredValue {
  value: unknown;
  author: string | null;
  updatedAt: string;
}

export function kvMutators(getMemberId: () => string | null) {
  return {
    async set(
      tx: WriteTransaction,
      args: { key: string; value: unknown; actor: WriteActor },
    ) {
      const v: KvStoredValue = {
        value: args.value,
        author: getMemberId(),
        updatedAt: new Date().toISOString(),
      };
      await tx.set(
        args.key,
        v as unknown as Parameters<WriteTransaction["set"]>[1],
      );
    },
    async del(tx: WriteTransaction, args: { key: string; actor: WriteActor }) {
      await tx.del(args.key);
    },
    // INTENT(a seed shows nothing until the server creates it): only the server knows whether the key was ever written.
    async seed(
      _tx: WriteTransaction,
      _args: { key: string; value: unknown; actor: WriteActor },
    ) {},
  };
}
