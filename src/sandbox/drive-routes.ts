import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import { createReadStream } from "node:fs";
import { rename, rm, stat, writeFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join } from "node:path";
import {
  HttpError,
  parseByteRange,
  readBody,
  readJsonBody,
  sendEmpty,
  sendJson,
  validateCid,
  validateDriveName,
} from "./http.js";
import type { SandboxState } from "./state.js";
import type { DriveFile } from "./store.js";

const HTTP_DRIVE_LIST_LIMIT = 500;
const UNPAGINATED_HTTP_DRIVE_LIST_LIMIT = 5_000;
const DEFAULT_DRIVE_PAGE_LIMIT = 50;

function encodeDriveCursor(file: DriveFile): string {
  return Buffer.from(
    JSON.stringify({ timestamp: file.createdAt, id: file.id }),
  ).toString("base64url");
}

function decodeDriveCursor(raw: string): { timestamp: string; id: string } {
  try {
    const parsed = JSON.parse(
      Buffer.from(raw, "base64url").toString("utf8"),
    ) as unknown;
    if (
      parsed &&
      typeof parsed === "object" &&
      !Array.isArray(parsed) &&
      typeof (parsed as Record<string, unknown>).timestamp === "string" &&
      typeof (parsed as Record<string, unknown>).id === "string"
    ) {
      return {
        timestamp: (parsed as Record<string, string>).timestamp,
        id: (parsed as Record<string, string>).id,
      };
    }
  } catch {}
  throw new HttpError(400, "invalid cursor");
}

export function paginateDriveFiles(
  allFiles: DriveFile[],
  opts: {
    prefix: string;
    after?: string;
    limit?: number;
    maxLimit: number;
  },
): { files: DriveFile[]; nextCursor: string | null; hasMore: boolean } {
  const ordered = allFiles
    .filter((file) => file.name.startsWith(opts.prefix))
    .sort(
      (left, right) =>
        left.createdAt.localeCompare(right.createdAt) ||
        left.id.localeCompare(right.id),
    );
  if (
    opts.limit !== undefined &&
    (!Number.isInteger(opts.limit) || opts.limit < 1)
  ) {
    throw new HttpError(400, "limit must be at least 1");
  }
  const limit = Math.min(
    opts.limit ?? Math.min(DEFAULT_DRIVE_PAGE_LIMIT, opts.maxLimit),
    opts.maxLimit,
  );
  const cursor = opts.after ? decodeDriveCursor(opts.after) : null;
  const filtered = cursor
    ? ordered.filter(
        (file) =>
          file.createdAt > cursor.timestamp ||
          (file.createdAt === cursor.timestamp && file.id > cursor.id),
      )
    : ordered;
  const files = filtered.slice(0, limit);
  const hasMore = filtered.length > files.length;
  const last = files.at(-1);
  return {
    files,
    nextCursor: hasMore && last ? encodeDriveCursor(last) : null,
    hasMore,
  };
}

export async function handleLocalDriveFile(
  state: SandboxState,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const { driveFilesDirectory, pendingDirectory, drive, pending } = state;
  if (method === "POST" && url.pathname.startsWith("/_maypop/upload/")) {
    const cid = decodeURIComponent(
      url.pathname.slice("/_maypop/upload/".length),
    );
    validateCid(cid);
    const contentType = request.headers["content-type"];
    if (!contentType?.startsWith("multipart/form-data")) {
      throw new HttpError(400, "expected multipart upload");
    }
    const form = await new Response(await readBody(request), {
      headers: { "Content-Type": contentType },
    }).formData();
    const file = form.get("file");
    if (!(file instanceof Blob))
      throw new HttpError(400, "missing upload file");
    const bytes = Buffer.from(await file.arrayBuffer());
    await writeFile(join(pendingDirectory, cid), bytes);
    pending.set(cid, { mimeType: file.type || null, size: bytes.length });
    sendEmpty(response);
    return true;
  }

  if (method === "GET" && url.pathname.startsWith("/_maypop/drive/")) {
    const cid = decodeURIComponent(
      url.pathname.slice("/_maypop/drive/".length),
    );
    validateCid(cid);
    const file = drive.value.files.find((candidate) => candidate.cid === cid);
    if (!file) throw new HttpError(404, "file not found");
    const headers = {
      "Accept-Ranges": "bytes",
      "Cache-Control": "no-store",
      "Content-Type": file.mimeType ?? "application/octet-stream",
    };
    const requestedRange = request.headers.range;
    if (!requestedRange) {
      response.writeHead(200, { ...headers, "Content-Length": file.size });
      createReadStream(join(driveFilesDirectory, cid)).pipe(response);
      return true;
    }
    const range = parseByteRange(requestedRange, file.size);
    if (!range) {
      response.writeHead(416, {
        ...headers,
        "Content-Range": `bytes */${file.size}`,
      });
      response.end();
      return true;
    }
    response.writeHead(206, {
      ...headers,
      "Content-Length": range.end - range.start + 1,
      "Content-Range": `bytes ${range.start}-${range.end}/${file.size}`,
    });
    createReadStream(join(driveFilesDirectory, cid), range).pipe(response);
    return true;
  }
  return false;
}

export async function handleDriveApi(
  state: SandboxState,
  method: string,
  url: URL,
  request: IncomingMessage,
  response: ServerResponse,
): Promise<boolean> {
  const {
    driveFilesDirectory,
    pendingDirectory,
    identity,
    drive,
    pending,
    requireDevelopmentScope,
  } = state;
  if (method === "GET" && url.pathname === "/app-api/drive") {
    const prefix = url.searchParams.get("prefix") ?? "";
    const rawAfter = url.searchParams.get("after");
    const rawLimit = url.searchParams.get("limit");
    const after = rawAfter !== null && rawAfter !== "" ? rawAfter : undefined;
    let limit: number | undefined;
    if (rawLimit !== null) {
      const parsed = Number(rawLimit);
      if (!Number.isInteger(parsed)) {
        throw new HttpError(400, "invalid limit");
      }
      limit = parsed;
    }
    if (after === undefined && limit === undefined) {
      const page = paginateDriveFiles(drive.value.files, {
        prefix,
        limit: UNPAGINATED_HTTP_DRIVE_LIST_LIMIT,
        maxLimit: UNPAGINATED_HTTP_DRIVE_LIST_LIMIT,
      });
      response.setHeader("X-Maypop-Has-More", page.hasMore ? "true" : "false");
      if (page.nextCursor) {
        response.setHeader("X-Maypop-Next-Cursor", page.nextCursor);
      }
      sendJson(response, page.files);
      return true;
    }
    sendJson(
      response,
      paginateDriveFiles(drive.value.files, {
        prefix,
        after,
        limit,
        maxLimit: HTTP_DRIVE_LIST_LIMIT,
      }),
    );
    return true;
  }

  if (method === "POST" && url.pathname === "/app-api/drive/presign") {
    requireDevelopmentScope("drive:write");
    const cid = randomUUID();
    sendJson(response, {
      cid,
      fields: {},
      url: `/_maypop/upload/${encodeURIComponent(cid)}`,
    });
    return true;
  }

  if (method === "POST" && url.pathname === "/app-api/drive/confirm") {
    requireDevelopmentScope("drive:write");
    const body = await readJsonBody<{
      cid?: string;
      name?: unknown;
      createOnly?: boolean;
    }>(request);
    if (!body.cid) throw new HttpError(400, "missing cid");
    validateCid(body.cid);
    validateDriveName(body.name);
    const existing = drive.value.files.find((file) => file.cid === body.cid);
    if (existing) {
      sendJson(response, existing);
      return true;
    }
    if (
      body.createOnly &&
      drive.value.files.some((file) => file.name === body.name)
    ) {
      throw new HttpError(409, "file name already exists");
    }
    const pendingPath = join(pendingDirectory, body.cid);
    const upload = pending.get(body.cid);
    const fileStats = await stat(pendingPath).catch(() => null);
    if (!fileStats) throw new HttpError(404, "uploaded bytes not found");
    const file: DriveFile = {
      id: randomUUID(),
      cid: body.cid,
      name: body.name,
      mimeType: upload?.mimeType ?? null,
      size: upload?.size ?? fileStats.size,
      uploadedBy: identity.viewerId,
      createdAt: new Date().toISOString(),
    };
    await rename(pendingPath, join(driveFilesDirectory, body.cid));
    pending.delete(body.cid);
    await drive.update((data) => data.files.push(file));
    sendJson(response, file);
    return true;
  }

  if (url.pathname === "/app-api/drive/file") {
    const name = url.searchParams.get("name");
    if (method === "GET") {
      const file = [...drive.value.files]
        .reverse()
        .find((candidate) => candidate.name === name);
      if (!file) throw new HttpError(404, "file not found");
      sendJson(response, {
        file,
        url: `/_maypop/drive/${encodeURIComponent(file.cid)}`,
      });
      return true;
    }
    if (method === "DELETE") {
      requireDevelopmentScope("drive:write");
      const removed = drive.value.files.filter((file) => file.name === name);
      if (removed.length === 0) throw new HttpError(404, "file not found");
      await drive.update((data) => {
        data.files = data.files.filter((file) => file.name !== name);
      });
      await Promise.all(
        removed.map((file) =>
          rm(join(driveFilesDirectory, file.cid), { force: true }),
        ),
      );
      sendEmpty(response);
      return true;
    }
  }

  if (url.pathname.startsWith("/app-api/drive/")) {
    const cid = decodeURIComponent(
      url.pathname.slice("/app-api/drive/".length),
    );
    validateCid(cid);
    const file = drive.value.files.find((candidate) => candidate.cid === cid);
    if (!file) throw new HttpError(404, "file not found");
    if (method === "GET") {
      sendJson(response, {
        url: `/_maypop/drive/${encodeURIComponent(cid)}`,
      });
      return true;
    }
    if (method === "DELETE") {
      requireDevelopmentScope("drive:write");
      await drive.update((data) => {
        data.files = data.files.filter((candidate) => candidate.cid !== cid);
      });
      await rm(join(driveFilesDirectory, cid), { force: true });
      sendEmpty(response);
      return true;
    }
  }
  return false;
}
