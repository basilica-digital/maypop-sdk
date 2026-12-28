import type { RefusedMutation } from "./write-refusal.js";

const STORE = "refusals";

const settled = <T>(request: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });

async function withDatabase<T>(
  dbName: string,
  missing: "create" | "skip",
  use: (db: IDBDatabase) => Promise<T>,
): Promise<T | undefined> {
  const opening = indexedDB.open(`${dbName}-refusals`);
  let skipped = false;
  opening.onupgradeneeded = () => {
    if (missing === "create")
      opening.result.createObjectStore(STORE, { keyPath: ["clientID", "id"] });
    else {
      skipped = true;
      opening.transaction?.abort();
    }
  };
  const db = await settled(opening).catch((error) => {
    if (skipped) return undefined;
    throw error;
  });
  if (!db) return undefined;
  try {
    return await use(db);
  } finally {
    db.close();
  }
}

const saved = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
  });

export async function keepRefusals(
  dbName: string,
  refused: readonly RefusedMutation[],
): Promise<void> {
  await withDatabase(dbName, "create", (db) => {
    const tx = db.transaction(STORE, "readwrite");
    for (const mutation of refused) tx.objectStore(STORE).put(mutation);
    return saved(tx);
  });
}

export async function keptRefusals(dbName: string): Promise<RefusedMutation[]> {
  const kept = await withDatabase(dbName, "skip", (db) =>
    settled<RefusedMutation[]>(
      db.transaction(STORE).objectStore(STORE).getAll(),
    ),
  );
  return kept ?? [];
}

export async function forgetRefusal(
  dbName: string,
  { clientID, id }: RefusedMutation,
): Promise<void> {
  await withDatabase(dbName, "skip", (db) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.objectStore(STORE).delete([clientID, id]);
    return saved(tx);
  });
}
