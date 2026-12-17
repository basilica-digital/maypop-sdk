/** A standalone localhost server for bindings without middleware hooks. */
import { createServer } from "node:http";
import { sendMaypopSandboxError } from "./http.js";
import {
  createMaypopSandboxRuntime,
  type MaypopSandboxOptions,
} from "./runtime.js";

/** A standalone localhost server used by bindings without middleware hooks. */
export interface MaypopSandboxServer {
  origin: string;
  close(): Promise<void>;
}

/** Serve the shared sandbox runtime on a private ephemeral localhost port. */
export async function createMaypopSandboxServer(
  root: string,
  options: MaypopSandboxOptions = {},
): Promise<MaypopSandboxServer> {
  const runtime = await createMaypopSandboxRuntime(root, options);
  const server = createServer((request, response) => {
    void runtime
      .handle(request, response, () => {
        response.writeHead(404);
        response.end();
      })
      .catch((error) => sendMaypopSandboxError(response, error));
  });

  try {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => reject(error);
      server.once("error", onError);
      server.listen(0, "127.0.0.1", () => {
        server.off("error", onError);
        resolve();
      });
    });
  } catch (error) {
    runtime.close();
    throw error;
  }

  const address = server.address();
  if (!address || typeof address === "string") {
    runtime.close();
    server.close();
    throw new Error("Maypop sandbox could not determine its localhost port.");
  }

  server.unref();
  let closed = false;
  const closeRuntime = () => runtime.close();
  process.once("exit", closeRuntime);

  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      if (closed) return;
      closed = true;
      process.off("exit", closeRuntime);
      runtime.close();
      await new Promise<void>((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}
