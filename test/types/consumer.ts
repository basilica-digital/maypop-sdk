// An app's view of the published package: every import resolves through
// package.json `exports` to the built declarations in dist/, so this compiles
// only when those files are self-contained and export the public surface.
import maypop, {
  type Maypop,
  type MaypopExecution,
  type MaypopFunction,
  type MaypopFunctionStats,
  type MaypopHapticImpact,
  type MaypopHapticNotification,
} from "@basilica-digital/maypop-sdk";
import {
  accept,
  access,
  ai,
  caller,
  type Decision,
  drive,
  emit,
  feed,
  kv,
  log,
  members,
  notify,
  purchases,
  reject,
  roles,
} from "@basilica-digital/maypop-sdk/functions";
import type { MaypopSdk } from "@basilica-digital/maypop-sdk/global";
import { withMaypop } from "@basilica-digital/maypop-sdk/next";
import {
  type MaypopKvValue,
  useMaypopKV,
} from "@basilica-digital/maypop-sdk/react";
import { maypop as rsbuildPlugin } from "@basilica-digital/maypop-sdk/rsbuild";
import {
  createMaypopSandboxRuntime,
  type MaypopSandboxOptions,
  type MaypopSandboxRuntime,
  sandboxMarkerCleanupScript,
  sendMaypopSandboxError,
} from "@basilica-digital/maypop-sdk/sandbox";
import { maypop as vitePlugin } from "@basilica-digital/maypop-sdk/vite";

const sdk: MaypopSdk = maypop;
const contract: Maypop = sdk;
const templatePreview: boolean = maypop.session.isPreview;
const standaloneFlag: boolean = maypop.standalone;
async function toggleStandaloneAuth(): Promise<void> {
  if (standaloneFlag && maypop.user?.isAnonymous) {
    maypop.signIn();
  } else if (standaloneFlag) {
    await maypop.signOut();
  }
}
// @ts-expect-error The contract is typed, not `any`.
const notContract: Maypop = 1;
// @ts-expect-error The global contract is typed, not `any`.
const notSdk: MaypopSdk = 1;

async function connectOwnMail(): Promise<string | null> {
  const result = await maypop.mcp.request({ toolkit: "gmail", reason: "x" });
  if (result.status !== "connected") return null;
  result.server.scope satisfies "personal" | "shared";
  await maypop.mcp.tools({ scope: "personal" });
  await maypop.mcp.servers({ scope: "shared" });
  // @ts-expect-error The scope filter is typed, not `string`.
  await maypop.mcp.servers({ scope: "mine" });
  return result.server.id;
}

async function inviteFriends(): Promise<void> {
  await maypop.share();
  await maypop.share({ title: "Play with me" });
  await maypop.share({
    post: {
      title: "Record",
      caption: "Beat that",
      blocks: [{ type: "stats", items: [{ label: "Points", value: 412 }] }],
    },
  });
  // @ts-expect-error A share path is a string, never `null`.
  await maypop.share({ path: null });
}

function useCount(): MaypopKvValue<number> {
  const count = useMaypopKV("count", 0);
  // @ts-expect-error The KV value is typed, not `any`.
  count.value satisfies string;
  return count;
}

const sandboxOptions: MaypopSandboxOptions = {
  dataDirectory: "/tmp/maypop-sandbox",
  username: "Tester",
  kvPullIntervalMs: 500,
};
async function openSandbox(): Promise<MaypopSandboxRuntime> {
  return createMaypopSandboxRuntime("/tmp/app", sandboxOptions);
}

async function exerciseFunctionsAndNotify(): Promise<void> {
  const fns: MaypopFunction[] = await maypop.functions.list();
  const execution: MaypopExecution<{ total: number }> =
    await maypop.functions.invoke<{ total: number }>("tally", { choice: "a" });
  if (execution.status === "accepted") {
    const total: number = execution.data.total;
    void total;
  } else if (execution.status === "rejected") {
    const reason: string = execution.rejection.reason;
    void reason;
  } else if (execution.status === "rate_limited") {
    if (execution.quota) {
      const wait: number = execution.retryAfterSeconds;
      const noId: undefined = execution.executionId;
      void [wait, noId];
    } else {
      const id: string = execution.executionId;
      void id;
    }
  }
  const checked = await maypop.functions.status<{ total: number }>("exec-1");
  const stats: MaypopFunctionStats = await maypop.functions.stats({
    function: fns[0]?.name,
    days: 7,
  });
  const topics: string[] = await maypop.notify.list();
  await maypop.notify.subscribe("post:42");
  await maypop.notify.unsubscribe("post:42");
  await maypop.notify({ to: "all", title: "Legacy" });
  const browserDrivePage = await maypop.drive.listPage({
    prefix: "notes/",
    limit: 10,
    after: null,
  });
  void [
    checked,
    stats,
    topics,
    browserDrivePage.nextCursor,
    browserDrivePage.hasMore,
  ];
}

function guestHandler(input: { key: string }): Decision<{ count: number }> {
  const me = caller();
  const roster = members();
  const viaAccess = access.listUsers();
  const isAdmin: boolean = roles.has("admin");
  const viaRoles = roles.listMembers();
  const existing = kv.get<number>(input.key);
  kv.set(input.key, (existing ?? 0) + 1);
  kv.delete("temp");
  const list = kv.query<number>("item/", 10);
  const page = kv.query<number>("item/", { after: "item/1", limit: 10 });
  const total: number = kv.count("item/");
  const file = drive.write("a.txt", "aGVsbG8=", "text/plain");
  const meta = drive.metadata("a.txt");
  const nullableSize: number | null = meta.size;
  // @ts-expect-error DriveFile.size is nullable and requires narrowing.
  meta.size.toFixed();
  const formattedSize = meta.size !== null ? meta.size.toFixed() : null;
  const read = drive.read("a.txt");
  const link = drive.url("a.txt");
  const files = drive.list("a");
  const drivePage = drive.list("a", { limit: 10, after: null });
  drive.delete("a.txt");
  drive.delete({ cid: file.cid });
  const models = ai.models();
  const chat = ai.chat({ model: "lite", messages: [] });
  const dec = ai.decide({ state: {}, questions: {} });
  const img = ai.image({ prompt: "cat" });
  const vid = ai.video({ prompt: "wave" });
  const aud = ai.audio({
    prompt: "chime",
    kind: "sfx",
    duration_seconds: 1.5,
    loop: true,
  });
  const tr = ai.transcribe({ input_audio: { data: "", format: "wav" } });
  const catalog = purchases.products();
  const held = purchases.owned();
  emit("voted", { by: me.userId });
  log("done", { total });
  notify.subscribe({ topic: "post:42" });
  notify.subscribe({ topic: "post:42", userId: roster[0]?.id });
  notify.unsubscribe({ topic: "post:42" });
  const subs: string[] = notify.subscribers("post:42");
  notify.send({ recipients: subs, title: "Direct", data: { k: 1 } });
  notify.send({ topic: "post:42", title: "Topic", body: "Updated" });
  notify.send({ all: true, title: "Broadcast", path: "/posts/42" });
  // @ts-expect-error notify.send targets are mutually exclusive.
  notify.send({ recipients: subs, topic: "post:42", title: "Invalid" });
  // @ts-expect-error notify.send requires all: true, not false.
  notify.send({ all: false, title: "Invalid" });
  // @ts-expect-error legacy to field is not accepted by guest notify.send.
  notify.send({ to: subs, title: "Invalid" });
  const posted = feed.post({
    key: "poll/1",
    title: "Lunch?",
    path: "/polls/1",
    blocks: [
      {
        type: "stats",
        items: [
          { label: "Votes", value: 12 },
          { label: "Closes in", value: "3:42" },
        ],
      },
    ],
    buttons: [
      {
        id: "tacos",
        label: "Tacos",
        run: "vote",
        input: { option: "tacos" },
        undo: { option: "" },
        tally: "votes/1",
      },
    ],
  });
  const replaced: boolean = posted.replaced;
  const removed: boolean = feed.remove("poll/1").removed;
  // @ts-expect-error feed cards take `buttons`, not `actions`.
  feed.post({ key: "poll/1", title: "Lunch?", actions: [] });
  void [
    posted.id,
    replaced,
    removed,
    viaAccess,
    isAdmin,
    viaRoles,
    list,
    page.nextCursor,
    page.hasMore,
    nullableSize,
    formattedSize,
    meta.size,
    read.base64,
    link.url,
    files,
    drivePage.files,
    drivePage.nextCursor,
    drivePage.hasMore,
    models,
    chat,
    dec,
    img,
    vid,
    aud,
    tr,
    catalog,
    held,
  ];
  if (total < 0) return reject("invalid", { code: "bad_count" });
  return accept({ count: total });
}

void [
  connectOwnMail,
  contract,
  exerciseFunctionsAndNotify,
  guestHandler,
  inviteFriends,
  notContract,
  notSdk,
  openSandbox,
  sandboxMarkerCleanupScript(),
  sendMaypopSandboxError,
  templatePreview,
  toggleStandaloneAuth,
  useCount,
  withMaypop({}, { dataDirectory: ".maypop" }),
  rsbuildPlugin({ dataDirectory: ".maypop" }),
  vitePlugin({ dataDirectory: ".maypop" }),
  // @ts-expect-error The options are typed, not `any`.
  withMaypop({}, { dataDirectory: 1 }),
  // @ts-expect-error The options are typed, not `any`.
  rsbuildPlugin({ dataDirectory: 1 }),
  // @ts-expect-error The options are typed, not `any`.
  vitePlugin({ dataDirectory: 1 }),
  // @ts-expect-error The sandbox options are typed, not `any`.
  createMaypopSandboxRuntime("/tmp/app", { dataDirectory: 1 }),
];

maypop.on("languagechange", () => maypop.language.toUpperCase());
maypop.on("writerefused", ({ key, reason }) => `${key.trim()}: ${reason}`);

maypop.haptics.impact();
maypop.haptics.impact("rigid" satisfies MaypopHapticImpact);
maypop.haptics.selection();
const won: MaypopHapticNotification = "success";
maypop.haptics.notification(won);
// @ts-expect-error A notification needs its outcome.
maypop.haptics.notification();
// @ts-expect-error The styles are a closed set.
maypop.haptics.impact("huge");
