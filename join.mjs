// Joins the parts of the two single-file sources the package publishes.
//
// `src/runtime.ts` is the hosted runtime: a classic script with no imports,
// published as `source/runtime` and run as text by contract tests.
// `src/v1.ts` is the public contract, published as `source/v1` and compiled
// into the self-contained `dist/v1.d.ts`. Both are written here, in order,
// from the parts below, and neither is committed. A part is a slice of its
// file, not a module on its own, so the joined text is exactly the parts in
// order.
//
// Biome checks the joined files, since a part does not parse alone. `fix`
// runs a writing Biome command over the whole package, joined files included,
// and splits their result back into the parts: the joined files carry one marker comment per part boundary while
// Biome runs, and the split cuts at those markers and drops them.
//
// Usage:
//   node join.mjs                    write the joined files (build.mjs runs it)
//   node join.mjs fix <biome args>   run `biome <args>` over the package and
//                                    write the joined files back into the parts

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));

export const JOINED = {
  "src/runtime.ts": [
    "src/runtime/prelude.ts", // overview, the script's opening, install guard
    "src/runtime/session.ts", // state, sign-in gate, theme, handshake, http
    "src/runtime/ai-limit-notice.ts",
    "src/runtime/kv.ts", // kv engine and the app cache worker
    "src/runtime/drive.ts", // drive files and the image cache
    "src/runtime/members.ts", // members, group, navigation and sharing
    "src/runtime/haptics.ts",
    "src/runtime/rooms.ts", // multiplayer rooms
    "src/runtime/p2p.ts", // multiplayer peer-to-peer sessions
    "src/runtime/ai.ts", // ai and mcp
    "src/runtime/apps.ts", // links and opening other apps
    "src/runtime/agent.ts", // agent and notifications
    "src/runtime/standalone-checkout.ts",
    "src/runtime/purchases.ts", // products, purchases and ownership
    "src/runtime/surface.ts", // window.maypop and the script's end
  ],
  "src/v1.ts": [
    "src/v1/overview.ts", // loading, events, identity
    "src/v1/storage.ts", // kv and drive
    "src/v1/ai-requests.ts", // ai request and result types
    "src/v1/ai.ts", // the ai namespace
    "src/v1/together.ts", // members, apps, multiplayer
    "src/v1/agent.ts", // agent and mcp
    "src/v1/purchases.ts", // products, purchases and ownership
    "src/v1/surface.ts", // links and the Maypop interface
  ],
};

const MARKER = "// @join-part ";
const MARKER_LINE = /^[ \t]*\/\/ @join-part (\S+)\n/gm;

const read = (path) => readFileSync(join(here, path), "utf8");

/** Write `text` to `path` unless it already holds it, keeping its mtime. */
function write(path, text) {
  const full = join(here, path);
  if (existsSync(full) && readFileSync(full, "utf8") === text) return;
  writeFileSync(full, text);
}

/** Write each joined file whose text changed; an unchanged file keeps its mtime. */
export function joinSources() {
  for (const [target, parts] of Object.entries(JOINED)) {
    write(target, parts.map(read).join(""));
  }
}

/**
 * The joined text with a marker line before every part but the first. A
 * part's leading blank lines move to the end of the part before it, so the
 * marker sits right above code and the formatter treats the blank lines as it
 * would without the marker.
 */
function marked(parts) {
  const texts = parts.map(read);
  for (let i = 1; i < texts.length; i++) {
    const blank = /^(?:[ \t]*\n)*/.exec(texts[i])[0];
    texts[i - 1] += blank;
    texts[i] = texts[i].slice(blank.length);
  }
  return texts
    .map((text, i) => {
      if (i === 0) return text;
      // Indent the marker like the part's first line so the formatter keeps it there.
      const indent = /^[ \t]*/.exec(text)[0];
      return `${indent}${MARKER}${parts[i]}\n${text}`;
    })
    .join("");
}

/** Cut a marked joined file back into its parts, in order, without the markers. */
function split(target, parts, text) {
  const pieces = [];
  let start = 0;
  let expected = 1;
  for (const match of text.matchAll(MARKER_LINE)) {
    if (match[1] !== parts[expected]) {
      throw new Error(
        `${target}: found the marker for ${match[1]} where ${parts[expected]} should start`,
      );
    }
    pieces.push(text.slice(start, match.index));
    start = match.index + match[0].length;
    expected += 1;
  }
  pieces.push(text.slice(start));
  if (pieces.length !== parts.length) {
    throw new Error(
      `${target}: found ${pieces.length - 1} part markers, expected ${parts.length - 1}`,
    );
  }
  return pieces;
}

/** Run `biome <args>` with the joined files marked, then write the parts back, even when Biome fails. */
function fix(args) {
  for (const [target, parts] of Object.entries(JOINED)) {
    writeFileSync(join(here, target), marked(parts));
  }
  let failed = null;
  try {
    execFileSync(join(here, "node_modules/.bin/biome"), args, {
      cwd: here,
      stdio: "inherit",
    });
  } catch (error) {
    failed = error;
  }
  for (const [target, parts] of Object.entries(JOINED)) {
    const pieces = split(target, parts, read(target));
    for (const [i, part] of parts.entries()) write(part, pieces[i]);
  }
  joinSources();
  if (failed) process.exit(failed.status ?? 1);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...args] = process.argv.slice(2);
  if (command === "fix") fix(args);
  else if (command === undefined) joinSources();
  else throw new Error(`unknown command: ${command}`);
}
