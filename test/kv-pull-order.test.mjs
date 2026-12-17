import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { ReplicacheImpl } from "replicache/impl";

const { oldCookie, staleSibling } = JSON.parse(
  readFileSync(new URL("fixtures/kv-pull-order.json", import.meta.url)),
);

const ok = { httpRequestInfo: { httpStatusCode: 200, errorMessage: "" } };

async function openTab(t, name) {
  let answer;
  const errors = [];
  const pushed = [];
  const tab = new ReplicacheImpl({
    name,
    licenseKey: "test",
    kvStore: "mem",
    pullInterval: null,
    logSinks: [
      {
        log: (level, _context, ...args) =>
          level === "error" && errors.push(args),
      },
    ],
    mutators: {
      set: (tx, { key, value }) => tx.set(key, { value }),
    },
    puller: async () => {
      const response = answer;
      answer = undefined;
      return { response, ...ok };
    },
    pusher: async ({ mutations }) => {
      pushed.push(...mutations.map(({ id }) => id));
      return ok;
    },
  });
  t.after(() => tab.close());
  const clientID = await tab.clientID;
  return {
    tab,
    errors,
    pushed,
    async edit(revision) {
      await tab.mutate.set({ key: "notes/a", value: { revision } });
      await tab.persist();
      await tab.push({ now: true });
    },
    async receive(response) {
      answer = JSON.parse(
        JSON.stringify(response).replaceAll("$client", clientID),
      );
      await tab.pull({ now: true });
    },
    order: async () => (await tab.cookie).order,
    revision: async () =>
      (await tab.query((tx) => tx.get("notes/a")))?.value.revision,
  };
}

test("a device holding an order from before the change keeps syncing", async (t) => {
  const device = await openTab(t, "old-device");
  const [held, acked, synced] = oldCookie;

  await device.receive(held);
  assert.equal(await device.order(), 5_000_000);
  await device.tab.mutate.set({ key: "notes/a", value: { revision: 1 } });
  assert.equal((await device.tab.experimentalPendingMutations()).length, 1);

  await device.receive(acked);
  assert.equal(await device.revision(), 1);
  assert.deepEqual(await device.tab.experimentalPendingMutations(), []);
  await device.receive(synced);
  assert.equal(await device.revision(), 2);
  assert.deepEqual(device.errors, []);
});

// INTENT(an edit made after another tab saves older data still reaches the server): A tab adopts its sibling's saved snapshot by order alone. An older snapshot that wins takes back an acknowledged mutation ID, and the server skips the next edit as a repeat.
test("an edit made after another tab saves older data still reaches the server", async (t) => {
  const behind = await openTab(t, "two-tabs");
  const ahead = await openTab(t, "two-tabs");
  for (const tab of [behind, ahead]) await tab.receive(staleSibling.shared);
  for (const stale of staleSibling.stale) await behind.receive(stale);

  await ahead.edit(1);
  await ahead.receive(staleSibling.firstEdit);
  await ahead.tab.persist();
  await behind.tab.persist();
  await ahead.tab.refresh();
  assert.equal(await ahead.revision(), 1);

  await ahead.edit(2);
  assert.equal(ahead.pushed.at(-1), 2);
  await ahead.receive(staleSibling.secondEdit);
  assert.equal(await ahead.revision(), 2);
  assert.deepEqual(await ahead.tab.experimentalPendingMutations(), []);
  await ahead.tab.persist();
  await behind.tab.refresh();
  assert.equal(await behind.revision(), 2);
  assert.deepEqual([...behind.errors, ...ahead.errors], []);
});
