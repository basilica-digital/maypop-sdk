  // -------------------------------------------------------------- drive ---
  // The app's private storage. Bytes go straight to GCS
  // (presign -> POST -> confirm); reads come back as short-lived signed URLs.
  // Files are scoped to this app instance — never another app's storage.
  // Keep this in sync with uploads::MAX_UPLOAD_BYTES on the backend. Checking
  // before the upload starts keeps an oversized Blob from exhausting the
  // iframe while the browser clones it.
  const MAX_DRIVE_UPLOAD_BYTES = 50 * 1024 * 1024;
  //
  // `url()` mints a fresh signed URL on every call (unique query string, so
  // the browser's HTTP cache never dedupes it) — fine for video/audio, where
  // native Range-request streaming matters more than caching. `imageUrl()` is
  // a separate, additive method for pictures: it caches the decoded bytes in
  // IndexedDB, keyed by cid (content-addressed — a cid's bytes never change),
  // so a repeat load of the same image is instant and works offline. It's
  // IndexedDB rather than the Cache API/a service worker because this script's
  // bytes are fetched cross-origin from the maypop API, so it can't register a
  // same-origin SW for the app's own iframe origin — but IndexedDB opened by
  // an already-executing script lives in the origin it runs in regardless of
  // where the script came from.
  const IMAGE_CACHE_STORE = "images";
  let imageCacheDbPromise = null;
  // cid -> object URL, so repeat calls within one session reuse the same
  // blob: URL instead of minting (and leaking) a new one each time.
  const imageObjectUrls = new Map();

  function imageCacheDbName() {
    const app = context?.appId || "app";
    return `maypop-drive-cache-${app}`;
  }

  function openImageCacheDb() {
    imageCacheDbPromise ||= new Promise((resolve, reject) => {
      const req = indexedDB.open(imageCacheDbName(), 1);
      req.onupgradeneeded = () =>
        req.result.createObjectStore(IMAGE_CACHE_STORE);
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error);
    });
    return imageCacheDbPromise;
  }

  async function cachedImageBlob(cid) {
    try {
      const db = await openImageCacheDb();
      return await new Promise((resolve, reject) => {
        const tx = db.transaction(IMAGE_CACHE_STORE, "readonly");
        const req = tx.objectStore(IMAGE_CACHE_STORE).get(cid);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => reject(req.error);
      });
    } catch {
      return null; // best-effort — private browsing / quota / unsupported
    }
  }

  // No eviction: relies on the browser's own storage-pressure eviction for
  // this origin. An LRU or size cap would bound apps that cache many or large
  // images.
  function storeImageBlob(cid, blob) {
    openImageCacheDb()
      .then(
        (db) =>
          new Promise((resolve, reject) => {
            const tx = db.transaction(IMAGE_CACHE_STORE, "readwrite");
            tx.objectStore(IMAGE_CACHE_STORE).put(blob, cid);
            tx.oncomplete = resolve;
            tx.onerror = () => reject(tx.error);
          }),
      )
      .catch(() => {}); // best-effort — a cache-write failure shouldn't surface
  }

  // duplicate-name resolution.
  function driveMimeFromName(name) {
    const base = name.split("/").pop() ?? name;
    const dot = base.lastIndexOf(".");
    const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : "";
    const map = {
      md: "text/markdown",
      markdown: "text/markdown",
      txt: "text/plain",
      json: "application/json",
      csv: "text/csv",
      html: "text/html",
      htm: "text/html",
      css: "text/css",
      js: "text/javascript",
      mjs: "text/javascript",
      xml: "application/xml",
      svg: "image/svg+xml",
      yaml: "application/yaml",
      yml: "application/yaml",
      png: "image/png",
      jpg: "image/jpeg",
      jpeg: "image/jpeg",
      gif: "image/gif",
      webp: "image/webp",
      pdf: "application/pdf",
      mp3: "audio/mpeg",
      wav: "audio/wav",
      mp4: "video/mp4",
      webm: "video/webm",
    };
    return map[ext] ?? "";
  }

  function driveContentToBlob(content, name) {
    if (typeof content === "string") {
      return new Blob([content], {
        type: driveMimeFromName(name) || "text/plain",
      });
    }
    if (content instanceof Blob) return content;
    if (content instanceof ArrayBuffer || ArrayBuffer.isView(content)) {
      return new Blob([content], { type: driveMimeFromName(name) });
    }
    throw err(
      "maypop/invalid-file",
      "write requires a string, Blob, ArrayBuffer, or typed array",
    );
  }

  const MAX_DRIVE_NAME_BYTES = 512;

  function validateDriveName(name) {
    const ok =
      typeof name === "string" &&
      name.length > 0 &&
      new TextEncoder().encode(name).length <= MAX_DRIVE_NAME_BYTES &&
      !/\p{Cc}/u.test(name) &&
      !name.includes("\\") &&
      name.split("/").every((seg) => seg && seg !== "." && seg !== "..");
    if (!ok)
      throw err("maypop/invalid-file", `invalid file name: ${String(name)}`);
  }

  const previewFiles = new Map();
  const hiddenFiles = new Set();

  function clearPreviewFiles() {
    for (const { url } of previewFiles.values()) URL.revokeObjectURL(url);
    previewFiles.clear();
    hiddenFiles.clear();
  }
  window.addEventListener("pagehide", (event) => {
    if (!event.persisted) clearPreviewFiles();
  });

  function storePreviewFile(name, file) {
    const id = crypto.randomUUID();
    const metadata = Object.freeze({
      id,
      cid: id,
      name,
      mimeType: file.type || null,
      size: file.size,
      uploadedBy: me.id,
      createdAt: new Date().toISOString(),
    });
    previewFiles.set(id, {
      file: metadata,
      url: URL.createObjectURL(file),
    });
    return metadata;
  }

  function hidePreviewFile(cid) {
    const handle = previewFiles.get(cid);
    if (handle) URL.revokeObjectURL(handle.url);
    previewFiles.delete(cid);
    hiddenFiles.add(cid);
  }

  function previewFileNamed(name) {
    for (const handle of previewFiles.values()) {
      if (handle.file.name === name) return handle;
    }
  }

  function previewUrl(cid) {
    if (hiddenFiles.has(cid)) throw err("maypop/not-found", "file deleted");
    return previewFiles.get(cid)?.url;
  }

  async function driveFileHandle(name) {
    if (previewing) throw noSession();
    if (!can("drive:read"))
      throw err("maypop/forbidden", "missing scope for drive:read");
    const local = previewFileNamed(name);
    if (local) return local;
    const result = await api(
      "GET",
      `/drive/file?name=${encodeURIComponent(name)}`,
      undefined,
      undefined,
      true,
    );
    if (hiddenFiles.has(result.file.cid))
      throw err("maypop/not-found", "file deleted");
    return result;
  }

  const drive = {
    /** Maximum accepted size for one upload or write, in bytes. */
    maxUploadBytes: MAX_DRIVE_UPLOAD_BYTES,
    /** List files, optionally filtered by a path-like prefix. */
    async list(opts) {
      await readyPromise;
      const prefix = opts?.prefix ?? "";
      if (!can("drive:read")) return [];
      const files = [];
      let after = null;
      for (;;) {
        const page = await drive.listPage({ prefix, after, limit: 500 });
        files.push(...page.files);
        if (!page.hasMore || !page.nextCursor) return files;
        after = page.nextCursor;
      }
    },
    async listPage(opts) {
      await readyPromise;
      if (!can("drive:read")) {
        return { files: [], nextCursor: null, hasMore: false };
      }
      const params = new URLSearchParams();
      if (opts?.prefix) params.set("prefix", opts.prefix);
      if (opts?.after) params.set("after", opts.after);
      params.set("limit", String(opts?.limit ?? 50));
      const local = templatePreview && opts?.after?.startsWith("preview:");
      const page = local
        ? { files: [], hasMore: false, nextCursor: null }
        : await api("GET", `/drive?${params.toString()}`);
      if (!templatePreview) return page;
      page.files = page.files.filter((file) => !hiddenFiles.has(file.cid));
      if (page.hasMore) return page;
      const offset = local ? Number(opts.after.slice(8)) : 0;
      const files = Array.from(
        previewFiles.values(),
        ({ file }) => file,
      ).filter((file) => file.name.startsWith(opts?.prefix ?? ""));
      const end = offset + Math.max(1, opts?.limit ?? 50) - page.files.length;
      page.files.push(...files.slice(offset, end));
      page.hasMore = end < files.length;
      page.nextCursor = page.hasMore ? `preview:${end}` : null;
      return page;
    },
    /** File metadata by name, or null when it does not exist. */
    async stat(name) {
      await readyPromise;
      try {
        const res = await driveFileHandle(name);
        return res.file;
      } catch (e) {
        if (e?.code === "maypop/not-found") return null;
        throw e;
      }
    },
    /** Read a file's content as text by name. */
    async read(name) {
      await readyPromise;
      const res = await driveFileHandle(name);
      const bytes = await fetch(res.url);
      if (!bytes.ok)
        throw err("maypop/error", `GET file bytes -> ${bytes.status}`);
      return bytes.text();
    },
    /** Read a file's content as a Blob by name. */
    async readBlob(name) {
      await readyPromise;
      const res = await driveFileHandle(name);
      const bytes = await fetch(res.url);
      if (!bytes.ok)
        throw err("maypop/error", `GET file bytes -> ${bytes.status}`);
      return bytes.blob();
    },
    /**
     * Create a new file by name. This never overwrites: an existing name
     * rejects with `maypop/conflict`.
     */
    async write(name, content) {
      await readyPromise;
      if (!templatePreview || !can("drive:read"))
        requireWrite("drive:write", "save files");
      validateDriveName(name);
      const blob = driveContentToBlob(content, name);
      if (blob.size > MAX_DRIVE_UPLOAD_BYTES) {
        throw err(
          "maypop/file-too-large",
          "file is too large; the maximum write size is 50 MiB",
        );
      }

      if (templatePreview) {
        const current = generation;
        const existing = await drive.stat(name);
        if (current !== generation)
          throw err("maypop/error", "session replaced");
        if (existing || previewFileNamed(name))
          throw err("maypop/conflict", "file already exists");
        return storePreviewFile(name, blob);
      }
      const { url, fields, cid } = await api("POST", "/drive/presign");
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      form.append("Content-Type", blob.type || "application/octet-stream");
      form.append("file", blob);
      const up = await fetch(url, { method: "POST", body: form });
      if (!up.ok)
        throw err("maypop/upload-failed", `GCS upload -> ${up.status}`);
      return api(
        "POST",
        "/drive/confirm",
        { cid, name, createOnly: true },
        undefined,
        true,
      );
    },
    /**
     * Upload a File/Blob to the app's storage. Resolves to the created file
     * ({ id, cid, name, mimeType, size, uploadedBy, createdAt }).
     */
    async upload(file, opts) {
      await readyPromise;
      if (!templatePreview || !can("drive:read"))
        requireWrite("drive:write", "upload files");
      if (
        !file ||
        typeof file.size !== "number" ||
        !Number.isFinite(file.size)
      ) {
        throw err("maypop/invalid-file", "upload requires a File or Blob");
      }
      if (file.size > MAX_DRIVE_UPLOAD_BYTES) {
        throw err(
          "maypop/file-too-large",
          "file is too large; the maximum upload size is 50 MiB",
        );
      }
      const name = opts?.name ?? file?.name ?? "file";
      if (templatePreview) return storePreviewFile(name, file);

      const { url, fields, cid } = await api("POST", "/drive/presign");
      // Multipart POST straight to GCS: policy fields first, our Content-Type
      // next, and the file field LAST (GCS requires the file to come last).
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, v);
      form.append("Content-Type", file.type || "application/octet-stream");
      form.append("file", file);
      const up = await fetch(url, { method: "POST", body: form });
      if (!up.ok)
        throw err("maypop/upload-failed", `GCS upload -> ${up.status}`);

      return api("POST", "/drive/confirm", { cid, name });
    },
    /** A short-lived signed download URL for a file by cid. */
    async url(cid) {
      await readyPromise;
      if (previewing) throw noSession();
      const local = previewUrl(cid);
      if (local) return local;
      if (!can("drive:read"))
        throw err("maypop/forbidden", "missing scope for drive:read");
      const res = await api("GET", `/drive/${encodeURIComponent(cid)}`);
      return res.url;
    },
    /**
     * Like `url()`, but for images: caches the bytes locally (IndexedDB) so a
     * repeat load of the same cid is instant and works offline, instead of
     * re-signing + re-fetching from GCS every call. Returns an object URL
     * (`blob:...`) valid for this page's lifetime — safe to drop into an
     * `<img>` `src`, not something to persist or share.
     */
    async imageUrl(cid) {
      await readyPromise;
      if (previewing) throw noSession();
      const local = previewUrl(cid);
      if (local) return local;
      if (!can("drive:read"))
        throw err("maypop/forbidden", "missing scope for drive:read");

      // Prefer the cache worker when it's up: same-origin, cache-first, and
      // (unlike the IndexedDB path below) safe for Range requests too. Falls
      // through to IndexedDB if registration failed or hasn't resolved yet.
      if (await ensureCacheWorker()) {
        return `/_upload/${encodeURIComponent(cid)}`;
      }

      const existingObjectUrl = imageObjectUrls.get(cid);
      if (existingObjectUrl) return existingObjectUrl;

      const cachedBlob = await cachedImageBlob(cid);
      if (cachedBlob) {
        const objectUrl = URL.createObjectURL(cachedBlob);
        imageObjectUrls.set(cid, objectUrl);
        return objectUrl;
      }

      const res = await api("GET", `/drive/${encodeURIComponent(cid)}`);
      const signedRes = await fetch(res.url);
      if (!signedRes.ok)
        throw err("maypop/error", `GET ${res.url} -> ${signedRes.status}`);
      const blob = await signedRes.blob();
      storeImageBlob(cid, blob);
      const objectUrl = URL.createObjectURL(blob);
      imageObjectUrls.set(cid, objectUrl);
      return objectUrl;
    },
    /** Delete a file from the app's storage by cid. */
    async delete(cid) {
      await readyPromise;
      if (templatePreview && can("drive:read")) {
        hidePreviewFile(cid);
        return;
      }
      requireWrite("drive:write", "delete files");
      await api("DELETE", `/drive/${encodeURIComponent(cid)}`);
    },
    /** Delete every live file with this exact name. */
    async remove(name) {
      await readyPromise;
      if (templatePreview && can("drive:read")) {
        const current = generation;
        const matches = (await drive.list({ prefix: name })).filter(
          (file) => file.name === name,
        );
        if (current !== generation)
          throw err("maypop/error", "session replaced");
        if (!matches.length) throw err("maypop/not-found", "file not found");
        for (const file of matches) hidePreviewFile(file.cid);
        return;
      }
      requireWrite("drive:write", "delete files");
      await api(
        "DELETE",
        `/drive/file?name=${encodeURIComponent(name)}`,
        undefined,
        undefined,
        true,
      );
    },
  };

