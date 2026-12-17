import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createMaypopSandboxRuntime,
  sendMaypopSandboxError,
} from "@basilica-digital/maypop-sdk/sandbox";

export const FUNCTION_REVISION = "11111111-1111-4111-8111-111111111111";

const WORKER_TEMPLATE = (body) => `
import { parentPort, workerData } from "node:worker_threads";

const { input, buffer } = workerData;
const size = new Int32Array(buffer, 0, 1);

function call(op, args = {}) {
  Atomics.store(size, 0, 0);
  parentPort.postMessage({ op, args: JSON.stringify(args) });
  Atomics.wait(size, 0, 0);
  const length = Atomics.load(size, 0);
  const text = Buffer.from(buffer, 4, Math.abs(length)).toString("utf8");
  if (length < 0) throw new Error(text);
  return JSON.parse(text);
}

try {
  const result = await (async (input, call) => {
    ${body}
  })(input, call);
  parentPort.postMessage({ result: JSON.stringify(result) });
} catch (error) {
  parentPort.postMessage({
    result: JSON.stringify({
      __maypop_error: error instanceof Error ? error.message : String(error),
    }),
  });
}
`;

export async function writeFunctionWorker(appRoot, name, body) {
  const dir = join(appRoot, ".maypop", "functions", FUNCTION_REVISION, name);
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, "worker.mjs"), WORKER_TEMPLATE(body));
}

export async function writeManifest(appRoot, functions) {
  const dir = join(appRoot, ".maypop", "functions");
  await mkdir(dir, { recursive: true });
  await writeFile(
    join(dir, "manifest.json"),
    JSON.stringify({ revision: FUNCTION_REVISION, functions }, null, 2),
  );
}

export async function startFunctionSandbox(t, options = {}) {
  const appRoot = await mkdtemp(join(tmpdir(), "maypop-fn-app-"));
  const dataDir = await mkdtemp(join(tmpdir(), "maypop-fn-data-"));
  t.after(() => rm(appRoot, { recursive: true, force: true }));
  t.after(() => rm(dataDir, { recursive: true, force: true }));

  if (options.devConfig) {
    const localDir = join(dataDir, "local");
    await mkdir(localDir, { recursive: true });
    await writeFile(
      join(localDir, "dev.json"),
      JSON.stringify(options.devConfig),
    );
  }
  if (options.kvPolicy) {
    const maypopDir = join(appRoot, ".maypop");
    await mkdir(maypopDir, { recursive: true });
    await writeFile(
      join(maypopDir, "kv-policy.json"),
      JSON.stringify(options.kvPolicy),
    );
  }
  if (options.setup) {
    await options.setup(appRoot);
  }

  const runtime = await createMaypopSandboxRuntime(appRoot, {
    dataDirectory: dataDir,
    username: options.username ?? "Alice",
  });
  const server = createServer((request, response) => {
    void runtime
      .handle(request, response, () => {
        response.writeHead(404);
        response.end();
      })
      .catch((error) => sendMaypopSandboxError(response, error));
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    runtime.close();
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  });

  const { port } = server.address();
  const origin = `http://127.0.0.1:${port}`;
  const session = await fetch(`${origin}/_maypop/session`).then((r) =>
    r.json(),
  );
  const headers = {
    Authorization: `Bearer ${session.token}`,
    "Content-Type": "application/json",
  };
  return { appRoot, dataDir, origin, token: session.token, headers };
}
