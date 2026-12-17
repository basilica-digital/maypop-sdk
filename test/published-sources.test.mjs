import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";

const expected = JSON.parse(
  readFileSync(
    new URL("./fixtures/published-sources.json", import.meta.url),
    "utf8",
  ),
);

// src/runtime.ts and src/v1.ts are joined from parts at build time
// (join.mjs). The published sources and what is built from them must not
// change by accident, whether through a part edit or a reordered part list. A
// deliberate change to the runtime, the contract or their formatting updates
// these hashes in the same commit.
test("the published single-file sources and their builds are unchanged", () => {
  for (const [path, hash] of Object.entries(expected)) {
    const actual = createHash("sha256")
      .update(readFileSync(new URL(`../${path}`, import.meta.url)))
      .digest("hex");
    assert.equal(actual, hash, `${path} differs from the published bytes`);
  }
});
