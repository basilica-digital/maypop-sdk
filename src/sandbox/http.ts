/** Request and response helpers for the local Maypop host. */
import { Buffer } from "node:buffer";
import type { IncomingMessage, ServerResponse } from "node:http";

const MAX_BODY_BYTES = 51 * 1024 * 1024;
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export function sendJson(
  response: ServerResponse,
  value: unknown,
  status = 200,
): void {
  response.writeHead(status, {
    "Cache-Control": "no-store",
    "Content-Type": "application/json; charset=utf-8",
  });
  response.end(JSON.stringify(value));
}

export function sendEmpty(response: ServerResponse, status = 204): void {
  response.writeHead(status);
  response.end();
}

/** Serialize a sandbox runtime error through a Node response. */
export function sendMaypopSandboxError(
  response: ServerResponse,
  error: unknown,
): void {
  const httpError =
    error instanceof HttpError
      ? error
      : new HttpError(
          500,
          error instanceof Error ? error.message : String(error),
        );
  sendJson(
    response,
    {
      error: httpError.message,
      ...(httpError.code ? { code: httpError.code } : {}),
    },
    httpError.status,
  );
}

export function requireToken(
  request: IncomingMessage,
  url: URL,
  token: string,
): void {
  const bearer = request.headers.authorization === `Bearer ${token}`;
  const eventSource = url.searchParams.get("token") === token;
  if (!bearer && !eventSource)
    throw new HttpError(401, "invalid sandbox token");
}

export async function readBody(
  request: IncomingMessage,
): Promise<Buffer<ArrayBuffer>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += bytes.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, "request too large");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody<T>(request: IncomingMessage): Promise<T> {
  try {
    return JSON.parse((await readBody(request)).toString("utf8")) as T;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw new HttpError(400, "invalid JSON body");
  }
}

export function validateDriveName(name: unknown): asserts name is string {
  if (
    typeof name !== "string" ||
    name.length === 0 ||
    Buffer.byteLength(name) > 512 ||
    /\p{Cc}/u.test(name) ||
    name.includes("\\") ||
    name
      .split("/")
      .some((segment) => !segment || segment === "." || segment === "..")
  ) {
    throw new HttpError(400, "invalid file name");
  }
}

export function validateCid(cid: string): void {
  if (!/^[0-9a-f-]{36}$/i.test(cid)) throw new HttpError(404, "file not found");
}

type ByteRange = { start: number; end: number };

export function parseByteRange(
  header: string,
  size: number,
): ByteRange | undefined {
  const match = /^bytes=(\d*)-(\d*)$/.exec(header.trim());
  if (!match || size === 0) return undefined;
  const [, rawStart, rawEnd] = match;
  if (!rawStart && !rawEnd) return undefined;

  if (!rawStart) {
    const suffixLength = Number(rawEnd);
    if (!Number.isSafeInteger(suffixLength) || suffixLength <= 0)
      return undefined;
    return { start: Math.max(size - suffixLength, 0), end: size - 1 };
  }

  const start = Number(rawStart);
  const requestedEnd = rawEnd ? Number(rawEnd) : size - 1;
  if (
    !Number.isSafeInteger(start) ||
    !Number.isSafeInteger(requestedEnd) ||
    start < 0 ||
    start >= size ||
    requestedEnd < start
  ) {
    return undefined;
  }
  return { start, end: Math.min(requestedEnd, size - 1) };
}
