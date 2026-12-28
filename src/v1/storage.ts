// #region capability:kv

/** One entry in the app's KV store, as returned by `list` / `subscribe`. */
interface MaypopKvEntry {
  /** The entry's key. */
  key: string;
  /** The stored value — whatever was written (must be JSON-serializable). */
  value: unknown;
  /**
   * Pseudonymous id of the viewer who last wrote this entry, or null. Matches
   * a `MaypopUser.id` — compare with `maypop.user.id` to find your own writes.
   */
  author: string | null;
  /** ISO-8601 timestamp of the last write. */
  updatedAt: string;
}

/**
 * A write Maypop refused after `set` or `delete` had already applied it on
 * this device. Passed to a `maypop.on("writerefused", …)` callback.
 */
export interface MaypopWriteRefusal {
  /** The key the write was for. */
  key: string;
  /** What the write tried to do. */
  action: "set" | "delete";
  /** The value that was not saved. Absent for a `delete`. */
  value?: unknown;
  /**
   * `"not-allowed"`: the app's saved-data policy does not let this viewer make
   * the write, or they have no write access to the app. `"invalid"`: the key or
   * value can't be stored, for example because it is too large.
   * `"storage-full"`: the app's storage is full.
   */
  reason: "not-allowed" | "invalid" | "storage-full";
}

/**
 * The app's shared key-value store — one store per app, wherever it is opened
 * from. Everyone who can reach the app reads and writes the SAME store, so
 * this is how an app shares and syncs state across people.
 *
 * Local-first: a write applies locally at once and is reconciled with the
 * server last-write-wins, so concurrent writes to a key resolve to the last
 * one. Changes — your own and other members', the latter delivered over a live
 * poke stream — flow to `subscribe` callbacks.
 *
 * Keys under `~mp/` are reserved (older `maypop.multiplayer` rooms stored
 * session state there; rooms now sync peer-to-peer instead) and are hidden
 * from `list`/`subscribe` unless the prefix explicitly targets them — don't
 * write there yourself.
 */
interface MaypopKv {
  /**
   * Read one key, once. Resolves to the value, or null if absent.
   *
   * One-shot: it can resolve before the local store has finished hydrating or
   * before a remote write has synced in, so it may return null or a stale value
   * for data that exists or is about to arrive. Use it only for a true
   * point-in-time read; for anything you render or keep current, use
   * `subscribe`, which fires with the present value and again on every change.
   */
  get(key: string): Promise<unknown>;
  /**
   * Write one key. In template previews, edits last until reload.
   * Otherwise requires `kv:write` and throws `maypop/read-only`
   * for a read-only viewer, so gate write UI on `maypop.mode` (and listen for
   * `"modechange"`). The value must be JSON-serializable.
   *
   * The refusal is `maypop/sign-in-required` instead, and comes with a request
   * for the host's sign-in card, when signing in is all that stands in the
   * way. See {@link Maypop.signInRequired}.
   *
   * Resolves once the write is applied on this device, before Maypop has
   * accepted it. If Maypop then refuses it, the value rolls back and
   * `maypop.on("writerefused", …)` fires.
   */
  set(key: string, value: unknown): Promise<void>;
  /** Delete one key under the same preview and permission rules as `set`. */
  delete(key: string): Promise<void>;
  /**
   * Give a new app its starter or sample entries, once. `entries` maps full
   * keys, each starting with `prefix`, to JSON values.
   *
   * This is the only safe way to write entries because a collection is empty.
   * Don't check `get`, `list` or `subscribe` and then call `set`: on a new
   * device they are empty until the first sync, so `set` would replace what
   * people saved.
   *
   * `seed` waits for this visit's first sync and does nothing if anything
   * under `prefix` exists. Maypop then creates each key only if it has never
   * been written, so entries people changed or deleted stay that way, even
   * when several people open the app at once. Use fixed keys such as
   * `plants/sample-1`: random ones would be added again.
   *
   * The entries reach `subscribe` once Maypop has saved them. The promise stays
   * pending while the device can't sync, so don't hold up your first render for
   * it. Does nothing for a viewer who can't write.
   *
   * ```js
   * void maypop.kv.seed("plants/", {
   *   "plants/sample-1": { name: "Monstera", sample: true },
   * });
   * ```
   */
  seed(prefix: string, entries: Record<string, unknown>): Promise<void>;
  /**
   * One-shot snapshot of entries whose key starts with `prefix` (default `""` =
   * every key), sorted by key.
   *
   * Like `get`, this can resolve before the store has hydrated or before remote
   * writes have synced in, so the snapshot may be empty or incomplete moments
   * after load. Use it for a one-time export or read; to populate and keep a
   * list in sync, use `subscribe` instead — it delivers the current entries and
   * re-fires as they load and change.
   */
  list(opts?: { prefix?: string }): Promise<MaypopKvEntry[]>;
  /**
   * Subscribe to entries matching `prefix`. The callback fires once with the
   * current matches, then again on every change (a local write, or another
   * member's via the poke stream). Returns an unsubscribe function.
   *
   * Prefer this over one-shot `get`/`list` for anything you render or keep
   * current: because it re-fires as data hydrates and syncs in, the UI fills in
   * automatically instead of being stuck with the empty/stale result of a read
   * that ran too early.
   *
   * ```js
   * const off = maypop.kv.subscribe("todo/", (entries) => render(entries));
   * // later: off();
   * ```
   */
  subscribe(prefix: string, cb: (entries: MaypopKvEntry[]) => void): () => void;
}

// #endregion capability:kv

// #region capability:drive

/** A file in the app's storage. */
interface MaypopDriveFile {
  /** Stable id of this drive file (UUID). */
  id: string;
  /** Content id — pass to `maypop.drive.url(cid)` / `delete(cid)`. */
  cid: string;
  /** Display name. */
  name: string;
  /** MIME type GCS recorded at upload, or null. */
  mimeType: string | null;
  /** Size in bytes, or null if unknown. */
  size: number | null;
  /**
   * Pseudonymous id of the member who uploaded it. Matches a `MaypopUser.id`.
   */
  uploadedBy: string;
  /** ISO-8601 upload timestamp. */
  createdAt: string;
}

/** One page of Drive files returned by `maypop.drive.listPage`. */
interface MaypopDrivePage {
  /** Files on this page, ordered oldest first. */
  files: MaypopDriveFile[];
  /** Cursor to pass as `after` for the next page, or `null` at the end. */
  nextCursor: string | null;
  /** Whether more files exist after this page. */
  hasMore: boolean;
}

/**
 * The app's private storage — durable files scoped to the current app.
 * Name-addressed files are immutable:
 * `write(name, content)` creates a new file and rejects if that name already
 * exists; use `read`/`readBlob` to read and `remove` to delete it.
 *
 * Bytes are stored in object storage; reads come back as short-lived signed
 * URLs you can drop into an `<img>`/`<video>` `src` or fetch directly. For
 * images specifically, prefer `imageUrl()` — it caches the bytes locally so
 * repeat loads of the same file are instant and work offline.
 *
 */
interface MaypopDrive {
  /** Maximum accepted size for one upload or write, in bytes (currently 50 MiB). */
  readonly maxUploadBytes: number;
  /**
   * List files in this app's storage. `opts.prefix` narrows to names beginning
   * with that path-like prefix. Requires `drive:read`; resolves to `[]`
   * without it.
   */
  list(opts?: { prefix?: string }): Promise<MaypopDriveFile[]>;
  /**
   * List one page of files in this app's storage, ordered oldest first. Pass
   * `nextCursor` as `opts.after` to fetch subsequent pages. Requires
   * `drive:read`; resolves to an empty page without it.
   */
  listPage(opts?: {
    prefix?: string;
    after?: string | null;
    limit?: number;
  }): Promise<MaypopDrivePage>;
  /** File metadata by name, or `null` if it does not exist. */
  stat(name: string): Promise<MaypopDriveFile | null>;
  /** Read a file's content as text by name. Rejects `maypop/not-found`. */
  read(name: string): Promise<string>;
  /** Read a file's content as a `Blob` by name. Rejects `maypop/not-found`. */
  readBlob(name: string): Promise<Blob>;
  /**
   * Create a new file by name from a string, `Blob`, `ArrayBuffer`, or typed
   * array. Existing files are never overwritten: rejects `maypop/conflict` if
   * the name already exists. Also rejects `maypop/invalid-file` for an invalid
   * path-like name and `maypop/storage-full` when the app's storage is full.
   * In template previews, a new file stays in memory until reload.
   */
  write(
    name: string,
    content: string | Blob | ArrayBuffer | ArrayBufferView,
  ): Promise<MaypopDriveFile>;
  /**
   * Upload a `File`/`Blob`. In template previews the file stays in memory
   * until reload. Otherwise requires `drive:write` and
   * throws `maypop/read-only` for a read-only viewer, or
   * `maypop/sign-in-required` when a sign-in would grant it (see
   * {@link Maypop.signInRequired}). `opts.name` overrides the
   * display name (defaults to the file's name). Resolves to the created file.
   * Rejects with `code === "maypop/file-too-large"` before reading or sending
   * the Blob when `file.size` exceeds `maxUploadBytes`.
   *
   * ```js
   * const file = await maypop.drive.upload(input.files[0]);
   * img.src = await maypop.drive.imageUrl(file.cid); // use url() for non-image files
   * ```
   */
  upload(file: Blob, opts?: { name?: string }): Promise<MaypopDriveFile>;
  /**
   * A short-lived signed download URL for a file by `cid`. Requires
   * `drive:read`. The URL expires — fetch a fresh one rather than persisting it.
   */
  url(cid: string): Promise<string>;
  /**
   * Like `url()`, but for images: caches the bytes locally so a repeat load
   * of the same `cid` is instant and works offline, instead of re-signing +
   * re-fetching from GCS every call. Requires `drive:read`. Resolves to
   * either a same-origin path or an object URL (`blob:...`) depending on the
   * browser — either way, valid only for this page's lifetime: drop it
   * straight into an `<img>` `src`; don't persist or share it.
   *
   * ```js
   * const file = await maypop.drive.upload(input.files[0]);
   * img.src = await maypop.drive.imageUrl(file.cid);
   * ```
   */
  imageUrl(cid: string): Promise<string>;
  /**
   * Delete a file by `cid`. Template previews hide it until reload.
   * Otherwise requires `drive:write`.
   */
  delete(cid: string): Promise<void>;
  /**
   * Delete every file with this exact name. Rejects `maypop/not-found` when
   * no matching file exists. Template previews hide matches until reload.
   * Otherwise requires `drive:write`.
   */
  remove(name: string): Promise<void>;
}

// #endregion capability:drive

