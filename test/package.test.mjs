import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const sdkDirectory = fileURLToPath(new URL("..", import.meta.url));

// Regression: a declaration that imports a file dist/ does not ship, or
// drops a public export, compiles in the SDK and breaks every app using it.
// The app compiles with the `typescript` package (5.x), not the TypeScript 7
// that emits the declarations, so they stay readable to older compilers.
test("an app type-checks against the published declarations", () => {
  const result = spawnSync(
    process.execPath,
    [
      join(sdkDirectory, "node_modules", "typescript", "bin", "tsc"),
      "-p",
      join(sdkDirectory, "test", "types"),
    ],
    { cwd: sdkDirectory, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stdout + result.stderr);
});

test("the package export is the hosted window.maypop object", async () => {
  const window = {
    addEventListener() {},
  };
  window.parent = window;

  Object.defineProperties(globalThis, {
    document: {
      configurable: true,
      value: {
        addEventListener() {},
        documentElement: { dataset: {}, style: {} },
      },
    },
    location: { configurable: true, value: { hash: "" } },
    navigator: { configurable: true, value: {} },
    window: { configurable: true, value: window },
  });

  const module = await import("@basilica-digital/maypop-sdk");

  assert.equal(module.default, window.maypop);
  assert.equal(module.maypop, window.maypop);
  assert.equal(module.getMaypop(), window.maypop);
  assert.equal(Object.isFrozen(module.maypop), true);
  assert.equal(typeof module.maypop.ready, "function");
  assert.equal(typeof module.maypop.kv.subscribe, "function");
  assert.equal(typeof module.maypop.drive.write, "function");
  assert.equal(typeof module.maypop.ai.chat, "function");
  assert.equal(typeof module.maypop.ai.decide, "function");
});

test("host-provided chunks remain runtime imports for framework bundlers", async () => {
  const bundle = await readFile(
    new URL("../dist/index.js", import.meta.url),
    "utf8",
  );
  assert.equal(
    bundle.match(/webpackIgnore: true/g)?.length,
    3,
    "webpack must not resolve host-provided modules",
  );
  assert.equal(
    bundle.match(/turbopackIgnore: true/g)?.length,
    3,
    "Turbopack must not resolve host-provided modules",
  );
});

test("the release contains the backend's immutable runtime artifacts", async () => {
  const [sourceShell, builtShell, irohModule, irohWasm] = await Promise.all([
    readFile(new URL("../shell.html", import.meta.url)),
    readFile(new URL("../dist/shell.html", import.meta.url)),
    readFile(new URL("../dist/iroh-v1.js", import.meta.url)),
    readFile(new URL("../dist/iroh-v1_bg.wasm", import.meta.url)),
  ]);

  assert.deepEqual(builtShell, sourceShell);
  assert.ok(irohModule.length > 0);
  assert.deepEqual(irohWasm.subarray(0, 4), Buffer.from("\0asm"));
});

test("server rendering can import the package but cannot use browser capabilities", () => {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      `
        import { maypop } from "@basilica-digital/maypop-sdk";
        try {
          maypop.ready;
          process.exitCode = 1;
        } catch (error) {
          if (!String(error.message).includes("available in the browser")) {
            throw error;
          }
        }
      `,
    ],
    { cwd: sdkDirectory, encoding: "utf8" },
  );

  assert.equal(result.status, 0, result.stderr);
});
