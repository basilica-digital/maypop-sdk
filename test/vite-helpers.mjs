// Shared by the Vite plugin tests: a sandbox runtime behind a bare middleware server.

import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { maypop } from "@basilica-digital/maypop-sdk/vite";

export function readSandboxConfigValue(html, name) {
  const match = html.match(new RegExp(`"${name}":"([^"]+)"`));
  assert.ok(match, `sandbox HTML exposes ${name}`);
  return match[1];
}

export async function startMiddlewareSandbox(root) {
  const middleware = [];
  const lifecycle = new EventEmitter();
  const plugin = maypop();
  const configure =
    typeof plugin.configureServer === "function"
      ? plugin.configureServer
      : plugin.configureServer.handler;
  await configure({
    config: { root, logger: { info() {} } },
    httpServer: lifecycle,
    middlewares: {
      use(handler) {
        middleware.push(handler);
      },
    },
  });

  const server = createHttpServer((request, response) => {
    middleware[0](request, response, () => {
      response.writeHead(418);
      response.end("vite app");
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  const url = `http://127.0.0.1:${address.port}`;

  return {
    url,
    async close() {
      lifecycle.emit("close");
      await new Promise((resolve, reject) => {
        server.close((error) => (error ? reject(error) : resolve()));
      });
    },
  };
}

export async function readStreamChunk(reader) {
  let timeout;
  try {
    return await Promise.race([
      reader.read(),
      new Promise((_, reject) => {
        timeout = setTimeout(
          () => reject(new Error("timed out waiting for sandbox stream data")),
          1_000,
        );
      }),
    ]);
  } finally {
    clearTimeout(timeout);
  }
}
