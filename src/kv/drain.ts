import type { Pusher, PushRequestV1 } from "replicache";
import { ReplicacheImpl } from "replicache/impl";
import { keepRefusals, keptRefusals } from "./kept-refusals.js";
import { pushInOrder } from "./push-queue.js";
import { isVisible, kvMutators, UNCHECKED_LICENSE_KEY } from "./store.js";
import { CLOSED, kvTransport } from "./transport.js";
import {
  type PushedMutation,
  type RefusedMutation,
  refusedMutations,
  withoutActor,
} from "./write-refusal.js";

type DrainEnd = "uploaded" | "refused" | "denied" | "waiting";

export interface DrainSession {
  appId: string;
  token: string;
  me: { id: string };
}

export interface DrainHost {
  apiBase: string;
  openSession: (signal: AbortSignal) => Promise<DrainSession | null>;
  stop: AbortSignal;
}

type Run = "uploading" | "stopped" | "unanswered" | "denied";

interface StoredClientGroup {
  mutationIDs: Record<string, number>;
  lastServerAckdMutationIDs: Record<string, number>;
}

const NO_PROGRESS_MS = 30_000;
const STOP_WAIT_MS = 2_000;

class DrainReplicache extends ReplicacheImpl<ReturnType<typeof kvMutators>> {
  // INTENT(older writes upload before newer ones, whatever version of the SDK saved them): Replicache starts this by itself on open, beside the current queue.
  override async recoverMutations(): Promise<boolean> {
    return false;
  }

  recoverOlderQueues(): Promise<boolean> {
    return super.recoverMutations();
  }

  // INTENT(a queue saved by another SDK version is not uploaded until its own push is accepted): experimentalPendingMutations leaves out other client groups, and recovery swallows its errors.
  async holdsUnsent(): Promise<boolean> {
    const read = await this.perdag.read();
    try {
      const head = await read.getHead("client-groups");
      const chunk = head && (await read.getChunk(head));
      if (!chunk) return true;
      const groups = Object.values(
        chunk.data as Record<string, StoredClientGroup>,
      );
      return groups.some(({ mutationIDs, lastServerAckdMutationIDs }) =>
        Object.entries(mutationIDs).some(
          ([clientID, id]) => id > (lastServerAckdMutationIDs[clientID] ?? 0),
        ),
      );
    } finally {
      read.release();
    }
  }
}

export async function drain(host: DrainHost): Promise<DrainEnd> {
  const network = new AbortController();
  let deadline: ReturnType<typeof setTimeout> | undefined;
  const allow = (ms: number) => {
    clearTimeout(deadline);
    deadline = setTimeout(() => network.abort(), ms);
  };
  let run: Run = "uploading";
  const onStop = () => {
    if (run === "uploading") run = "stopped";
    allow(STOP_WAIT_MS);
  };
  if (host.stop.aborted) return "waiting";
  host.stop.addEventListener("abort", onStop);
  progress();
  try {
    const session = await host.openSession(network.signal);
    if (!session?.me?.id || !isUploading()) return "waiting";
    return await upload(session);
  } catch (error) {
    console.error(error);
    return "waiting";
  } finally {
    clearTimeout(deadline);
    host.stop.removeEventListener("abort", onStop);
  }

  function isUploading(): boolean {
    return run === "uploading";
  }

  function progress(): void {
    if (isUploading()) allow(NO_PROGRESS_MS);
  }

  async function upload(session: DrainSession): Promise<DrainEnd> {
    const dbName = `maypop-kv-${session.appId}-${session.me.id}`;
    let token = session.token;
    let refusedHere = false;
    let keeping = Promise.resolve();

    const { request, puller } = kvTransport({
      apiBase: host.apiBase,
      getToken: () => token,
      refreshToken: async () => {
        token = (await host.openSession(network.signal))?.token ?? token;
      },
      signal: network.signal,
    });

    // INTENT(a drain closed right after a refusal is saved still delivers it on the next open): the push ends only once its refusals are kept, and the rollback pull comes after it.
    function keep(refused: RefusedMutation[]): void {
      if (!refused.length) return;
      refusedHere = true;
      keeping = keeping
        .then(() => keepRefusals(dbName, refused))
        .catch(console.error);
    }

    async function post(body: {
      clientGroupID: string;
      mutations: PushedMutation[];
    }) {
      if (!isUploading()) return CLOSED;
      progress();
      return request("/kv/push", {
        ...body,
        mutations: body.mutations.map(withoutActor),
      });
    }

    const pusher: Pusher = async (requestBody) => {
      const { clientGroupID, mutations } = requestBody as PushRequestV1;
      const { status, reply } = await pushInOrder(
        clientGroupID,
        mutations,
        post,
        (sent, json) => keep(refusedMutations(json, sent).filter(isVisible)),
      ).catch((error) => ({
        status: "unanswered" as const,
        reply: { ...CLOSED, text: String(error) },
      }));
      await keeping;
      if (status !== "accepted" && run !== "denied") run = status;
      return {
        httpRequestInfo: {
          httpStatusCode: reply.status,
          errorMessage: reply.ok ? "" : reply.text,
        },
      };
    };

    const rep = new DrainReplicache(
      {
        name: dbName,
        licenseKey: UNCHECKED_LICENSE_KEY,
        kvStore: "idb",
        puller(requestBody, requestID) {
          progress();
          return puller(requestBody, requestID);
        },
        pusher,
        mutators: kvMutators(() => session.me.id),
        pullInterval: null,
      },
      { enablePullAndPushInOpen: false, enableScheduledPersist: false },
    );
    rep.onClientStateNotFound = null;
    rep.onUpdateNeeded = null;
    try {
      await rep.query(() => {});
      await rep.recoverOlderQueues();
      if (isUploading() && (await rep.experimentalPendingMutations()).length) {
        await rep.push({ now: true });
        if (isUploading()) {
          await rep.pull({ now: true });
          await rep.persist();
        }
      }
      if (run === "denied") return "denied";
      if (await rep.holdsUnsent()) return "waiting";
      const kept = await keptRefusals(dbName);
      return refusedHere || kept.length ? "refused" : "uploaded";
    } finally {
      await rep.close();
    }
  }
}
