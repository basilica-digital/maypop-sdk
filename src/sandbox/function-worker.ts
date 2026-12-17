import { Buffer } from "node:buffer";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { Worker } from "node:worker_threads";

const MAX_HOST_CALLS = 64;
const MAX_HOST_ARG_BYTES = 12 << 20;
const MAX_ERROR_BYTES = 256;
const SHARED_BUFFER_PAYLOAD_BYTES = 32 * 1024 * 1024;

export class GuestTimeout extends Error {}

function writeSharedError(
  buffer: SharedArrayBuffer,
  size: Int32Array,
  error: unknown,
) {
  const raw =
    error instanceof Error
      ? error.message || String(error)
      : String(error) || "Host error";
  const text = raw.slice(0, MAX_ERROR_BYTES) || "Host error";
  const written = Buffer.from(buffer, 4).write(text, "utf8");
  Atomics.store(size, 0, -Math.max(1, written));
  Atomics.notify(size, 0);
}

export async function executeFunction(
  functionsDir: string,
  revision: string,
  name: string,
  input: unknown,
  timeoutMs: number,
  host: (op: string, args: unknown) => Promise<unknown>,
  signal: AbortSignal,
): Promise<string> {
  const entryDir = join(functionsDir, revision, name);
  const workerPath = join(entryDir, "worker.mjs");

  const buffer = new SharedArrayBuffer(SHARED_BUFFER_PAYLOAD_BYTES + 4);
  const size = new Int32Array(buffer, 0, 1);

  if (!existsSync(workerPath)) {
    throw new Error(`Function artifact not found for ${name}`);
  }
  const worker = new Worker(workerPath, {
    workerData: { input, buffer },
    env: {},
    execArgv: [],
  });

  const stop = () => void worker.terminate();
  signal.addEventListener("abort", stop, { once: true });
  let calls = 0;

  try {
    return await new Promise<string>((resolve, reject) => {
      let settled = false;
      const done = (callback: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        callback();
      };
      const timer = setTimeout(
        () => done(() => reject(new GuestTimeout("execution timed out"))),
        timeoutMs,
      );
      worker.once("error", (error) => done(() => reject(error)));
      worker.once("exit", () =>
        done(() => reject(new Error("Guest stopped before returning"))),
      );
      worker.on(
        "message",
        async (message: { result: string } | { op: string; args: string }) => {
          if ("result" in message) {
            done(() => resolve(message.result));
            return;
          }
          calls += 1;
          if (
            calls > MAX_HOST_CALLS ||
            typeof message.args !== "string" ||
            Buffer.byteLength(message.args) > MAX_HOST_ARG_BYTES
          ) {
            writeSharedError(buffer, size, new Error("host budget exceeded"));
            return;
          }
          try {
            const parsedArgs = JSON.parse(message.args);
            const result = await host(message.op, parsedArgs);
            const serialized = JSON.stringify(result ?? null);
            if (Buffer.byteLength(serialized) > SHARED_BUFFER_PAYLOAD_BYTES) {
              throw new Error("Host response too large");
            }
            const written = Buffer.from(buffer, 4).write(serialized, "utf8");
            Atomics.store(size, 0, Math.max(1, written));
            Atomics.notify(size, 0);
          } catch (error) {
            writeSharedError(buffer, size, error);
          }
        },
      );
    });
  } finally {
    signal.removeEventListener("abort", stop);
    stop();
  }
}
