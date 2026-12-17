# Maypop SDK

Rules for `sdk/`. The root `AGENTS.md` still applies; building and releasing
are in [`README.md`](README.md).

- **The SDK is a published contract.** Apps already on npm compile against
  `src/v1/` and run `src/runtime/`. Add to what a method accepts or returns;
  never change or remove it without a deprecation path. A contract change
  ships with the backend and frontend code that uses it, the public docs and
  a `changelog.d/` fragment.
- **The package is public.** Doc comments on the public API are what app
  authors read in their editor: write them for someone outside the company,
  and never name internal hosts, services or tickets, in comments or config.
  Only the declarations a `types` export in `package.json` compiles from
  (`src/index.ts`, `src/react.ts`, the dev-host entries and `src/v1/`) keep
  untagged JSDoc; the rest of the package follows the strict comment rule.
- **`src/runtime/` and `src/v1/` are slices of one file each**, joined in
  order by `join.mjs`. A part need not parse alone, so Biome checks the
  joined files: fix a finding with `pnpm lint:fix` or `pnpm format:fix`,
  which write the result back into the parts. The joined files are
  published as source, and `test/fixtures/published-sources.json` pins their
  bytes and builds; a deliberate change updates the hashes in the same
  commit. `src/runtime.ts` runs as a classic script (contract tests evaluate
  its text), so it stays plain JavaScript: no type annotations.
- **Test through the package.** Import `@basilica-digital/maypop-sdk` or run
  the built `dist/`. A change to the published declarations is tested by the
  app in `test/types/`, which compiles against them.
