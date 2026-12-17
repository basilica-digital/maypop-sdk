import type { IncomingMessage, ServerResponse } from "node:http";

import { sandboxMarkerCleanupScript as createSandboxMarkerCleanupScript } from "./sandbox/app-frame.js";
import { sendMaypopSandboxError as sendSandboxError } from "./sandbox/http.js";
import { createMaypopSandboxRuntime as openSandboxRuntime } from "./sandbox/runtime.js";

/** Options for the local Maypop sandbox host runtime. */
export interface MaypopSandboxOptions {
  /** Storage directory, relative to the project root or absolute. Defaults to `.maypop`. */
  dataDirectory?: string;
  /** Viewer name exposed through `maypop.user`. Defaults to `Developer`. */
  username?: string;
  /** Replicache pull fallback for hosts whose development proxy buffers SSE. */
  kvPullIntervalMs?: number;
}

/** Framework-neutral local Maypop host runtime. */
export interface MaypopSandboxRuntime {
  /** Resolved directory holding local sandbox state and lock files. */
  dataDirectory: string;
  /** Handle a Maypop host or `/app-api/*` request, calling `next` for app assets. */
  handle(
    request: IncomingMessage,
    response: ServerResponse,
    next: () => void,
  ): Promise<void>;
  /** Close open streams and release the sandbox data directory lock. */
  close(): void;
}

/** Create the reusable Node HTTP host used by Maypop local sandbox bindings. */
export function createMaypopSandboxRuntime(
  root: string,
  options: MaypopSandboxOptions = {},
): Promise<MaypopSandboxRuntime> {
  return openSandboxRuntime(root, options);
}

/** Serialize a sandbox runtime error through a Node HTTP response. */
export function sendMaypopSandboxError(
  response: ServerResponse,
  error: unknown,
): void {
  sendSandboxError(response, error);
}

/** Return the inline script that strips the sandbox iframe query marker before app routing. */
export function sandboxMarkerCleanupScript(): string {
  return createSandboxMarkerCleanupScript();
}
