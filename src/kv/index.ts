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
  Pusher,
  PusherResult,
  PushRequestV1,
  ReadTransaction,
} from "replicache";
import { ReplicacheImpl } from "replicache/impl";
import { forgetRefusal, keptRefusals } from "./kept-refusals.js";
import { pushInOrder } from "./push-queue.js";
import {
  isVisible,
  type KvStoredValue,
  kvMutators,
  matchesVisiblePrefix,
  UNCHECKED_LICENSE_KEY,
} from "./store.js";
import { CLOSED, kvTransport } from "./transport.js";
import {
  createRefusalNotice,
  mutationKey,
  type PushedMutation,
  type RefusalReason,
  type RefusedMutation,
  refusedMutations,
  sentWrite,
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
  #pulled!: () => void;
  readonly firstPull = new Promise<void>((resolve) => {
    this.#pulled = resolve;
  });
  onPullApplied = () => {};

  override async beginPull() {
    const result = await super.beginPull();
    // INTENT(a first sync that finds nothing new still counts as synced): an unchanged pull has nothing to apply, so maybeEndPull never runs.
    if (result.ok && result.syncHead === EMPTY_HASH) this.#pulled();
    return result;
  }

  override async maybeEndPull(
    ...args: Parameters<ReplicacheImpl<Mutators>["maybeEndPull"]>
  ): Promise<void> {
    await super.maybeEndPull(...args);
    this.#pulled();
    this.onPullApplied();
  }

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

const EMPTY_HASH = "0".repeat(22);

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
  onSyncStatus?: (status: KvSyncStatus) => void;
}

export type KvSyncStatus =
  | "pending"
  | "syncing"
  | "synced"
  | "refused"
  | "denied";

type Push =
  | { status: "idle" }
  | { status: "sending" }
  | { status: "answered"; ids: ReadonlySet<string> }
  | { status: "unanswered" }
  | { status: "denied" };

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
  seed(key: string, value: unknown): Promise<void>;
  synced(): Promise<void>;
  list(prefix: string): Promise<KvEntry[]>;
  subscribe(prefix: string, cb: (entries: KvEntry[]) => void): () => void;
  /** Pull now — wired to the poke SSE stream by the core SDK. */
  poke(): void;
  reconnect(): void;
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
  const { request, puller } = kvTransport(host);

  let lastPush: Push = { status: "idle" };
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

  function settleAccepted(
    sent: readonly PushedMutation[],
    json: unknown,
  ): number {
    const refused = refusedMutations(json, sent).filter(
      (m) => !rollingBack.has(mutationKey(m)),
    );
    if (refused.length) {
      if (refused.some(isVisible)) outcome = "refused";
      void settleRefused(refused).catch(console.error);
    }
    confirmLater(new Set(sent.map(mutationKey)));
    return refused.length;
  }

  const pusher: Pusher = async (requestBody): Promise<PusherResult> => {
    const { clientGroupID, mutations } = requestBody as PushRequestV1;
    const retrying =
      lastPush.status !== "idle" && lastPush.status !== "answered";
    enterPush({ status: host.getToken() ? "sending" : "unanswered" });
    let refusals = 0;
    const { status, reply } = await pushInOrder(
      clientGroupID,
      mutations,
      (body) =>
        rep.closed
          ? Promise.resolve(CLOSED)
          : request("/kv/push", {
              ...body,
              mutations: body.mutations.map(withoutActor),
            }),
      (sent, json) => {
        refusals += settleAccepted(sent, json);
      },
    ).catch((error) => {
      enterPush({ status: "unanswered" });
      throw error;
    });
    if (status === "accepted") {
      if (retrying && !refusals) pullSoon();
      enterPush({
        status: "answered",
        ids: new Set(mutations.map(mutationKey)),
      });
    } else {
      if (status === "denied" && lastPush.status !== "denied")
        tellOfDenial(mutations);
      enterPush({ status });
      pullSoon();
    }
    return {
      httpRequestInfo: {
        httpStatusCode: reply.status,
        errorMessage: reply.ok ? "" : reply.text,
      },
    };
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
    licenseKey: UNCHECKED_LICENSE_KEY,
    kvStore,
    puller,
    pusher,
    mutators: kvMutators(() => host.getMemberId()),
    // Most hosts are poke-driven. Development proxies that buffer SSE can
    // provide a short polling fallback without adding production backend load.
    pullInterval: host.pullIntervalMs ?? null,
  });

  let reportedStatus: KvSyncStatus | undefined;
  let statusCheck = 0;
  let openWrites = 0;
  let outcome: "synced" | "refused" = "synced";

  // INTENT(a denied queue reports denied, tells the person once, and uploads once access returns): only an answer ends a denial, so its retries do not flicker.
  function enterPush(next: Push): void {
    const unresolved =
      next.status === "sending" || next.status === "unanswered";
    if (lastPush.status !== "denied" || !unresolved) lastPush = next;
    void checkStatus();
  }

  function statusWith(
    pending: readonly { clientID: string; id: number }[],
  ): KvSyncStatus {
    if (openWrites) return lastPush.status === "denied" ? "denied" : "pending";
    if (lastPush.status === "sending") return "syncing";
    if (!pending.length) return outcome;
    if (lastPush.status === "denied") return "denied";
    if (lastPush.status !== "answered") return "pending";
    const { ids } = lastPush;
    return pending.every((m) => ids.has(mutationKey(m)))
      ? "syncing"
      : "pending";
  }

  function reportStatus(status: KvSyncStatus): void {
    if (status === reportedStatus) return;
    reportedStatus = status;
    host.onSyncStatus?.(status);
  }

  async function checkStatus(): Promise<void> {
    const check = ++statusCheck;
    try {
      await keptRead;
      await rep.query(() => {});
      const pending = await rep.experimentalPendingMutations();
      if (check !== statusCheck || rep.closed) return;
      reportStatus(statusWith(pending));
    } catch (error) {
      if (!rep.closed) console.error(error);
    }
  }
  rep.onPullApplied = () => void checkStatus();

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

  function showNotice(reason: RefusalReason): void {
    if (rep.closed) return;
    try {
      notice.show(reason, host.getLanguage?.() ?? navigator.language ?? "en");
    } catch (error) {
      console.error(error);
    }
  }

  function tellOfDenial(kept: readonly PushedMutation[]): void {
    const persons = kept.some((mutation) => {
      const { key, actor } = sentWrite(mutation);
      return actor === "person" && matchesVisiblePrefix("", key);
    });
    if (!persons) return;
    showNotice("not-allowed");
    if (!rollingBack.size) notice.release();
  }

  async function settleRefused(
    refused: RefusedMutation[],
    onTold: (mutation: RefusedMutation) => void = () => {},
  ): Promise<void> {
    const visible = refused.filter(isVisible);
    const told = visible.find(({ actor }) => actor === "person");
    if (told) showNotice(told.refusal.reason);

    const rollback = rollBack(new Set(refused.map(mutationKey)));
    const corrected = visible.map(({ refusal }) =>
      rollback.then(() => correctLists(refusal.key)).catch(console.error),
    );
    const landed = await finishesWithin(ROLLBACK_WAIT_MS, rollback);
    await Promise.all(
      visible.map(async (mutation, i) => {
        const { refusal } = mutation;
        await (landed ? corrected[i] : savesOf(refusal.key));
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (rep.closed) return;
        try {
          host.onWriteRefused?.(refusal);
        } catch (error) {
          console.error(error);
        }
        onTold(mutation);
      }),
    );
  }

  // INTENT(a write refused in a background upload is told once on the next open, which reports refused): no status is reported before the kept refusals are read.
  async function tellKept(): Promise<void> {
    const kept = await keptRefusals(host.dbName);
    if (!kept.length) return;
    outcome = "refused";
    void settleRefused(kept, (told) => {
      void forgetRefusal(host.dbName, told).catch(console.error);
    }).catch(console.error);
  }
  const keptRead = hasIdb ? tellKept().catch(console.error) : undefined;

  const currentActor = (): WriteActor =>
    navigator.userActivation?.isActive === false ? "app" : "person";

  async function write(
    key: string,
    mutate: () => Promise<void>,
  ): Promise<void> {
    openWrites++;
    if (reportedStatus === "refused" || reportedStatus === "denied")
      outcome = "synced";
    if (lastPush.status !== "denied") reportStatus("pending");
    try {
      await save(key, mutate);
    } finally {
      openWrites--;
      void checkStatus();
    }
  }

  async function save(key: string, mutate: () => Promise<void>): Promise<void> {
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
      void checkStatus();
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
    async seed(key, value) {
      await write(key, () => rep.mutate.seed({ key, value, actor: "app" }));
    },
    synced: () => rep.firstPull,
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
    reconnect() {
      void rep.push({ now: true }).catch(() => {});
      pullSoon();
    },
    close() {
      notice.close();
      for (const timer of confirmations) clearTimeout(timer);
      return rep.close();
    },
  };
}
