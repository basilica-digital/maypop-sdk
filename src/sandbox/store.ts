/** The local host's JSON files: kv, drive index and identity. */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

export type JsonValue =
  | null
  | boolean
  | number
  | string
  | JsonValue[]
  | { [key: string]: JsonValue };

export type KvEntry = {
  value: JsonValue;
  author: string;
  updatedAt: string;
};

export type KvData = {
  schemaVersion: 1;
  version: number;
  entries: Record<string, KvEntry>;
  deleted: string[];
  clients: Record<string, number>;
  clientVersions: Record<string, number>;
};

export function deleteKvEntry(data: KvData, key: string): void {
  if (!Object.hasOwn(data.entries, key)) return;
  delete data.entries[key];
  if (!data.deleted.includes(key)) data.deleted.push(key);
}

export type DriveFile = {
  id: string;
  cid: string;
  name: string;
  mimeType: string | null;
  size: number;
  uploadedBy: string;
  createdAt: string;
};

export type DriveData = { schemaVersion: 1; files: DriveFile[] };
export type SandboxIdentity = {
  schemaVersion: 1;
  appId: string;
  viewerId: string;
};

export class JsonStore<T> {
  private queue: Promise<void> = Promise.resolve();

  constructor(
    readonly path: string,
    private current: T,
  ) {}

  get value(): T {
    return this.current;
  }

  update(mutator: (value: T) => void): Promise<void> {
    const run = this.queue.then(async () => {
      const next = structuredClone(this.current);
      mutator(next);
      await writeJsonAtomic(this.path, next);
      this.current = next;
    });
    this.queue = run.catch(() => {});
    return run;
  }
}

export async function readJson<T>(path: string, fallback: T): Promise<T> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as T;
  } catch (error) {
    if ((error as { code?: string }).code === "ENOENT") return fallback;
    if (error instanceof SyntaxError) {
      throw new Error(
        `Maypop sandbox data at ${path} is not valid JSON. Fix or remove that file before restarting.`,
        { cause: error },
      );
    }
    throw new Error(`Could not read Maypop sandbox data at ${path}`, {
      cause: error,
    });
  }
}

export async function writeJsonAtomic(
  path: string,
  value: unknown,
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.tmp`;
  await writeFile(temporary, `${JSON.stringify(value, null, 2)}\n`);
  await rename(temporary, path);
}

export async function loadIdentity(
  dataDirectory: string,
): Promise<SandboxIdentity> {
  const path = join(dataDirectory, "config.json");
  const existing = await readJson<Partial<SandboxIdentity> | null>(path, null);
  if (existing?.appId && existing.viewerId) {
    const identity: SandboxIdentity = {
      schemaVersion: 1,
      appId: existing.appId,
      viewerId: existing.viewerId,
    };
    if (existing.schemaVersion !== 1) await writeJsonAtomic(path, identity);
    return identity;
  }
  const identity: SandboxIdentity = {
    schemaVersion: 1,
    appId: randomUUID(),
    viewerId: randomUUID(),
  };
  await writeJsonAtomic(path, identity);
  return identity;
}
