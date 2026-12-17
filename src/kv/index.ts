/**
 * maypop.kv — the local-first shared key-value store, backed by Replicache.
 *
 * This is the lazily-loaded engine behind the core SDK's `maypop.kv`. The core
 * (window.maypop, src/runtime.ts) keeps the PUBLIC surface and dynamically imports
 * this chunk on first use, delegating every kv read/write to the
 * {@link KvEngine} returned by {@link createKvEngine}. Kept out of the core
 * bundle so the ~100KB Replicache runtime only downloads for apps that
 * actually sync.
 *
 * The backend's `/app-api/kv/{pull,push,poke}` is the standard Replicache DD31
 * protocol scoped to one kv store, so this is a stock Replicache client driven
 * by a custom puller/pusher that wrap those endpoints with the app session
 * token (which rotates — see the 401→refresh→retry in `request`). No backend
 * change was needed; the previous hand-rolled engine already mimicked this
 * wire format.
 *
 * The public surface this engine feeds (get/set/delete/list/subscribe and the
 * {@link KvEntry} shape) is defined in src/v1.ts and is unchanged — only the
 * implementation moved here.
 */

import type {
  MutatorDefs,
  Puller,
  PullerResultV1,
  PullRequestV1,
  Pusher,
  PusherResult,
  PushRequestV1,
  ReadTransaction,
  WriteTransaction,
} from "replicache";
import { ReplicacheImpl } from "replicache/impl";
import {
  createRefusalNotice,
  mutationKey,
  type RefusedMutation,
  refusedMutations,
  type WriteActor,
  type WriteRefusal,
  withoutActor,
} from "./write-refusal.js";

// INTENT(KV writes survive closing before the deferred browser flush): Use the pinned Replicache's own persistence so recovery can resend the original mutation IDs.
class DurableReplicache<
  Mutators extends MutatorDefs,
> extends ReplicacheImpl<Mutators> {
  #persistTail = Promise.resolve();
  #queuedPersist: Promise<void> | undefined;

  override persist(): Promise<void> {
    // INTENT(KV writes survive closing before the deferred browser flush): Replicache forbids overlapping persists, including its scheduled flush.
    if (this.#queuedPersist) return this.#queuedPersist;
    const queued = this.#persistTail.then(() => {
      this.#queuedPersist = undefined;
      return super.persist();
    });
    this.#queuedPersist = queued;
    this.#persistTail = queued.catch(() => {});
    return queued;
  }
}

// Reserved key prefixes layered on top of kv (see v1.js): multiplayer rooms and
// per-viewer agent chat history. Hidden from generic kv reads so room
// heartbeats and transcripts don't leak into an app's `subscribe("")`. Kept in
// sync with the same constants in v1.js.
const MP_PREFIX = "~mp/";
const CHAT_PREFIX = "~chat/";

function matchesVisiblePrefix(prefix: string, key: string): boolean {
  return (
    key.startsWith(prefix) &&
    (!key.startsWith(MP_PREFIX) || prefix.startsWith(MP_PREFIX)) &&
    (!key.startsWith(CHAT_PREFIX) || prefix.startsWith(CHAT_PREFIX))
  );
}

// Replicache 15.x performs no license check at runtime (the field is
// vestigial); we pass the same dummy the main app uses purely for parity.
const LICENSE_KEY = "l0000000000000000000000000000000";

/** The stored value behind every kv key — the shape the backend pulls down. */
interface KvStoredValue {
  value: unknown;
  author: string | null;
  updatedAt: string;
}

/** One entry as exposed to apps (mirrors `MaypopKvEntry` in v1.d.ts). */
export interface KvEntry {
  key: string;
  value: unknown;
  author: string | null;
  updatedAt: string;
}

/**
 * Hooks the core SDK injects (it owns the session token + context). Mirrors the
 * agent runtime's `AgentHost` pattern — apps never see this.
 * @internal
 */
export interface KvHost {
  /** Backend origin, e.g. `https://api.maypop.ai`. */
  apiBase: string;
  /**
   * Replicache database name — must be stable per (viewer × app instance) so a
   * reload rehydrates the same local store, and distinct across viewers so they
   * never share an IndexedDB. The core SDK derives it from the app + viewer id.
   */
  dbName: string;
  /** Current app session token (rotates), or null if revoked. */
  getToken: () => string | null;
  /**
   * Ask the host for a fresh token; resolves once it has rotated in (so the
   * caller can retry). Mirrors the core SDK's `freshToken()`.
   */
  refreshToken: () => Promise<void>;
  /**
   * The current viewer's pseudonymous id, stamped as the optimistic `author` on
   * local writes so the optimistic view matches the server's projection.
   */
  getMemberId: () => string | null;
  /** Optional polling fallback when the host cannot stream SSE pokes. */
  pullIntervalMs?: number | null;
  getLanguage?: () => string;
  onWriteRefused?: (refusal: WriteRefusal) => void;
}

/**
 * The internal engine the core SDK's `maypop.kv` delegates to on a networked
 * session. Method contracts match the public kv surface in v1.d.ts.
 * @internal
 */
export interface KvEngine {
  /** Expose local data and kick off an initial background sync. */
  start(): Promise<void>;
  get(key: string): Promise<unknown>;
  set(key: string, value: unknown, actor?: WriteActor): Promise<void>;
  delete(key: string, actor?: WriteActor): Promise<void>;
  list(prefix: string): Promise<KvEntry[]>;
  subscribe(prefix: string, cb: (entries: KvEntry[]) => void): () => void;
  /** Pull now — wired to the poke SSE stream by the core SDK. */
  poke(): void;
  /** Tear down (close the Replicache instance). */
  close(): Promise<void>;
}

type Correction = (key: string, entry: KvEntry | undefined) => void;

const CONFIRM_MS = 3_000;
const ROLLBACK_WAIT_MS = 5_000;

async function finishesWithin(
  ms: number,
  work: Promise<void>,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<boolean>((resolve) => {
    timer = setTimeout(resolve, ms, false);
  });
  return Promise.race([work.then(() => true), expiry]).finally(() =>
    clearTimeout(timer),
  );
}

/**
 * Build a Replicache-backed kv engine for a real (networked) session. The
 * Replicache instance is created eagerly so every method can use it the moment
 * the factory returns; {@link KvEngine.start} only triggers the first pull.
 */
export function createKvEngine(host: KvHost): KvEngine {
  // POST a kv endpoint with the current token, retrying once through a token
  // refresh on a 401 — the app token rotates mid-session and Replicache's
  // puller/pusher must ride the refresh rather than surface a transient auth
  // failure. Mirrors the core SDK's `api()` helper.
  async function request(
    path: string,
    body: unknown,
    retried = false,
  ): Promise<{ status: number; ok: boolean; json: unknown; text: string }> {
    const token = host.getToken();
    if (!token) return { status: 401, ok: false, json: null, text: "no token" };
    const res = await fetch(`${host.apiBase}/app-api${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      await host.refreshToken().catch(() => {});
      return request(path, body, true);
    }
    let json: unknown = null;
    let text = "";
    if (res.ok) {
      if (res.status !== 204) {
        try {
          const body = await res.text();
          json = body ? JSON.parse(body) : null;
        } catch {
          return { status: 0, ok: false, json, text: "unreadable response" };
        }
      }
    } else {
      try {
        text = await res.text();
      } catch {
        text = "";
      }
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  // Custom puller/pusher: the backend already returns/accepts the exact DD31 v1
  // shapes, so we forward Replicache's request body verbatim (only the fields
  // the endpoints read) and wrap the result in the puller/pusher envelopes.
  const puller: Puller = async (requestBody): Promise<PullerResultV1> => {
    const req = requestBody as PullRequestV1;
    const { status, ok, json, text } = await request("/kv/pull", {
      clientGroupID: req.clientGroupID,
      cookie: req.cookie ?? null,
    });
    const httpRequestInfo = {
      httpStatusCode: status,
      errorMessage: ok ? "" : text,
    };
    if (!ok) return { httpRequestInfo };
    // Backend pull response is `{ cookie, lastMutationIDChanges, patch }` —
    // already a PullResponseOKV1.
    return { response: json as PullerResultV1["response"], httpRequestInfo };
  };

  let lastPush: "answered" | "unanswered" = "answered";
  const rollingBack = new Set<string>();
  const confirmations = new Set<ReturnType<typeof setTimeout>>();

  async function isPending(ids: ReadonlySet<string>): Promise<boolean> {
    const pending = await rep.experimentalPendingMutations();
    return pending.some((m) => ids.has(mutationKey(m)));
  }

  function pullSoon(): void {
    if (!rep.closed) void rep.pull({ now: true }).catch(() => {});
  }

  function confirmLater(ids: ReadonlySet<string>): void {
    if (rep.closed) return;
    const timer = setTimeout(() => {
      confirmations.delete(timer);
      if (rep.closed) return;
      void isPending(ids)
        .then((pending) => {
          if (pending) pullSoon();
        })
        .catch(console.error);
    }, CONFIRM_MS);
    confirmations.add(timer);
  }

  const pusher: Pusher = async (requestBody): Promise<PusherResult> => {
    const req = requestBody as PushRequestV1;
    const retrying = lastPush === "unanswered";
    lastPush = "unanswered";
    const { status, ok, json, text } = await request("/kv/push", {
      clientGroupID: req.clientGroupID,
      mutations: req.mutations.map(withoutActor),
    });
    if (ok) {
      lastPush = "answered";
      const refused = refusedMutations(json, req.mutations).filter(
        (m) => !rollingBack.has(mutationKey(m)),
      );
      if (refused.length) {
        void settleRefused(refused).catch(console.error);
      } else if (retrying) pullSoon();
      confirmLater(new Set(req.mutations.map(mutationKey)));
    } else pullSoon();
    return {
      httpRequestInfo: { httpStatusCode: status, errorMessage: ok ? "" : text },
    };
  };

  // Optimistic mutators. `set` stamps the same `{ value, author, updatedAt }`
  // the server will project, so the optimistic view never flickers when the
  // authoritative pull lands. Names match the backend mutators ("set" / "del").
  const mutators = {
    async set(
      tx: WriteTransaction,
      args: { key: string; value: unknown; actor: WriteActor },
    ) {
      const v: KvStoredValue = {
        value: args.value,
        author: host.getMemberId(),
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
  };

  // Persist to IndexedDB so a reload rehydrates instantly and offline reads
  // work. A sandbox without `allow-same-origin` gives the iframe an opaque
  // origin ("null"), where `indexedDB` is present but every call throws — fall
  // back to the in-memory store there.
  const hasIdb =
    typeof indexedDB !== "undefined" &&
    typeof location !== "undefined" &&
    location.origin !== "null";
  const kvStore = hasIdb ? "idb" : "mem";

  const rep = new DurableReplicache({
    name: host.dbName,
    licenseKey: LICENSE_KEY,
    kvStore,
    puller,
    pusher,
    mutators,
    // Most hosts are poke-driven. Development proxies that buffer SSE can
    // provide a short polling fallback without adding production backend load.
    pullInterval: host.pullIntervalMs ?? null,
  });

  const pendingWrites = new Set<{ key: string; durable: Promise<void> }>();
  const corrections = new Set<Correction>();
  const notice = createRefusalNotice();

  async function rollBack(ids: ReadonlySet<string>): Promise<void> {
    for (const id of ids) rollingBack.add(id);
    try {
      await rep.pull({ now: true }).catch(() => {});
      while (!rep.closed && (await isPending(ids)))
        await rep.pull().catch(() => {});
    } finally {
      for (const id of ids) rollingBack.delete(id);
      if (!rollingBack.size) notice.release();
    }
  }

  async function savesOf(key: string): Promise<void> {
    await Promise.allSettled(
      Array.from(pendingWrites)
        .filter((write) => write.key === key)
        .map(({ durable }) => durable),
    );
  }

  async function correctLists(key: string): Promise<void> {
    await savesOf(key);
    if (rep.closed) return;
    const entries = await rep.query((tx) => matching(tx, key));
    const entry = entries.find((row) => row.key === key);
    for (const correct of corrections) correct(key, entry);
  }

  async function settleRefused(refused: RefusedMutation[]): Promise<void> {
    const visible = refused.filter(({ refusal }) =>
      matchesVisiblePrefix("", refusal.key),
    );
    const told = visible.find(({ actor }) => actor === "person");
    if (told && !rep.closed) {
      try {
        notice.show(
          told.refusal.reason,
          host.getLanguage?.() ?? navigator.language ?? "en",
        );
      } catch (error) {
        console.error(error);
      }
    }

    const rollback = rollBack(new Set(refused.map(mutationKey)));
    const corrected = visible.map(({ refusal }) =>
      rollback.then(() => correctLists(refusal.key)).catch(console.error),
    );
    const landed = await finishesWithin(ROLLBACK_WAIT_MS, rollback);
    await Promise.all(
      visible.map(async ({ refusal }, i) => {
        await (landed ? corrected[i] : savesOf(refusal.key));
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (rep.closed) return;
        try {
          host.onWriteRefused?.(refusal);
        } catch (error) {
          console.error(error);
        }
      }),
    );
  }

  const currentActor = (): WriteActor =>
    navigator.userActivation?.isActive === false ? "app" : "person";

  async function write(
    key: string,
    mutate: () => Promise<void>,
  ): Promise<void> {
    const mutation = mutate();
    if (!hasIdb) return mutation;

    const durable = mutation.then(
      async () => {
        await rep.persist();
        if (rep.closed) throw new DOMException("", "InvalidStateError");
      },
      () => {},
    );
    const pending = { key, durable };
    pendingWrites.add(pending);
    try {
      await Promise.all([mutation, durable]);
    } finally {
      pendingWrites.delete(pending);
    }
  }

  // Scan `prefix`, projecting stored values to public entries and hiding the
  // reserved prefixes unless the caller explicitly targets them. Replicache
  // scans in ascending key order, so the result is already sorted by key.
  async function matching(
    tx: ReadTransaction,
    prefix: string,
  ): Promise<KvEntry[]> {
    const out: KvEntry[] = [];
    for await (const [key, raw] of tx.scan({ prefix }).entries()) {
      if (!matchesVisiblePrefix(prefix, key)) continue;
      const v = raw as unknown as KvStoredValue;
      out.push({
        key,
        value: v.value,
        author: v.author ?? null,
        updatedAt: v.updatedAt,
      });
    }
    return out;
  }

  return {
    async start() {
      // Replicache opens its persistent local store during construction. Do
      // not hide that snapshot behind the network: subscribers must be able
      // to render IndexedDB immediately while a fresh pull runs in the
      // background. A brand-new store still fills as soon as the pull completes.
      void rep.pull({ now: true }).catch(() => {});
    },
    async get(key) {
      const v = await rep.query((tx) => tx.get(key));
      return v != null ? (v as unknown as KvStoredValue).value : null;
    },
    async set(key, value, actor = currentActor()) {
      await write(key, () => rep.mutate.set({ key, value, actor }));
    },
    async delete(key, actor = currentActor()) {
      await write(key, () => rep.mutate.del({ key, actor }));
    },
    list(prefix) {
      return rep.query((tx) => matching(tx, prefix));
    },
    subscribe(prefix, cb) {
      let revision = 0;
      let shown: KvEntry[] | undefined;
      const deliver = (entries: KvEntry[]) => {
        shown = [...entries];
        try {
          cb(entries);
        } catch (error) {
          console.error(error);
        }
      };
      const correct: Correction = (key, entry) => {
        if (!shown || !matchesVisiblePrefix(prefix, key)) return;
        const old = shown.find((row) => row.key === key);
        if (
          old?.updatedAt === entry?.updatedAt &&
          Object.is(old?.value, entry?.value)
        )
          return;
        deliver([
          ...shown.filter((row) => row.key < key),
          ...(entry ? [entry] : []),
          ...shown.filter((row) => row.key > key),
        ]);
      };
      corrections.add(correct);
      const unsubscribe = rep.subscribe((tx) => matching(tx, prefix), {
        onData(entries) {
          const snapshot = ++revision;
          const relevantWrites = Array.from(pendingWrites)
            .filter(({ key }) => matchesVisiblePrefix(prefix, key))
            .map(({ durable }) => durable);
          if (!relevantWrites.length) {
            deliver(entries);
            return;
          }
          // INTENT(KV writes survive closing from their subscription notification): Replicache calls onData inside the mutator, so wait outside its transaction.
          void Promise.all(relevantWrites)
            .then(
              () => {
                if (snapshot === revision && !rep.closed) deliver(entries);
              },
              () => {},
            )
            .catch(console.error);
        },
      });
      return () => {
        revision++;
        corrections.delete(correct);
        unsubscribe();
      };
    },
    poke() {
      rep.pull().catch(() => {});
    },
    close() {
      notice.close();
      for (const timer of confirmations) clearTimeout(timer);
      return rep.close();
    },
  };
}
