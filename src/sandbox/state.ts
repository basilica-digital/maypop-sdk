import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm } from "node:fs/promises";
import type { ServerResponse } from "node:http";
import { isAbsolute, join, resolve } from "node:path";
import {
  loadDevelopmentConfig,
  type SandboxMember,
  type SandboxRole,
  type SandboxSession,
} from "./development.js";
import type { FeedData } from "./feed-cards.js";
import { HttpError } from "./http.js";
import { validateKvPolicy } from "./kv-policy.js";
import {
  acquireLocalLock,
  moveLegacyLocalData,
  prepareLocalDirectory,
} from "./local-data.js";
import { type MockMcpData, validateMockMcp } from "./mock-mcp.js";
import { createLocalMultiplayerStore } from "./multiplayer-routes.js";
import type {
  NotificationData,
  NotifySubscriptionsData,
} from "./notification-inspector.js";
import {
  type AppMe,
  type AppMember,
  mintDevelopmentSession,
  RemoteAppSession,
  remoteJson,
} from "./remote-session.js";
import type { MaypopSandboxOptions } from "./runtime.js";
import {
  type DriveData,
  JsonStore,
  type KvData,
  loadIdentity,
  readJson,
  type SandboxIdentity,
  writeJsonAtomic,
} from "./store.js";

function fixtureId(
  appId: string,
  member: SandboxMember,
  index: number,
): string {
  if (member.id) return member.id;
  const hex = createHash("sha256")
    .update(`${appId}\0${index}\0${member.username}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  hex[12] = "4";
  hex[16] = ["8", "9", "a", "b"][Number.parseInt(hex[16], 16) % 4];
  return [
    hex.slice(0, 8),
    hex.slice(8, 12),
    hex.slice(12, 16),
    hex.slice(16, 20),
    hex.slice(20),
  ]
    .map((part) => part.join(""))
    .join("-");
}

function sandboxScopes(role: SandboxRole, anonymous: boolean): Set<string> {
  const scopes = new Set([
    "identity:read",
    "group:read",
    "kv:read",
    "drive:read",
    "mp:list",
  ]);
  if (!anonymous && role !== "reader") {
    scopes.add("kv:write");
    scopes.add("drive:write");
    scopes.add("mp:create");
    scopes.add("mp:join");
  }
  return scopes;
}

/**
 * What the local host keeps while it runs: its directories and lock, the
 * development mode and viewer, the local kv, drive and notification stores,
 * and the open poke streams.
 */
export async function openSandboxState(
  root: string,
  options: MaypopSandboxOptions,
) {
  const configuredDirectory = options.dataDirectory ?? ".maypop";
  const dataDirectory = isAbsolute(configuredDirectory)
    ? configuredDirectory
    : resolve(root, configuredDirectory);
  await mkdir(dataDirectory, { recursive: true });
  const localDirectory = await prepareLocalDirectory(dataDirectory);
  const releaseLock = acquireLocalLock(localDirectory, dataDirectory);
  try {
    await moveLegacyLocalData(dataDirectory, localDirectory);
    const development = await loadDevelopmentConfig(localDirectory);
    const remoteSession =
      development.mode === "sandbox"
        ? undefined
        : new RemoteAppSession(
            await mintDevelopmentSession(root, development.profile),
          );
    const remoteMe = remoteSession
      ? await remoteJson<AppMe>(remoteSession, "/me")
      : undefined;
    if (remoteSession && remoteMe) {
      const target = `@${remoteMe.username} · profile ${remoteSession.profile} · ${remoteSession.apiUrl} · app ${remoteSession.appId}`;
      if (development.mode === "connected") {
        console.warn(
          `[maypop] connected development: ${target}. App data and enabled capabilities are real; notifications are ${development.notifications}.`,
        );
      } else {
        console.info(
          `[maypop] hybrid development: ${target}. KV and Drive stay local; authenticated capabilities can consume real allowance.`,
        );
      }
    }
    const usesLocalData = development.mode !== "connected";
    const driveDirectory = join(localDirectory, "drive");
    const driveFilesDirectory = join(driveDirectory, "files");
    const pendingDirectory = join(driveDirectory, "pending");
    if (usesLocalData) {
      await mkdir(driveFilesDirectory, { recursive: true });
      await rm(pendingDirectory, { recursive: true, force: true });
      await mkdir(pendingDirectory, { recursive: true });
    }

    const identity: SandboxIdentity =
      remoteSession && remoteMe
        ? {
            schemaVersion: 1,
            appId: remoteSession.appId,
            viewerId: remoteMe.id,
          }
        : await loadIdentity(localDirectory);
    const token = randomBytes(32).toString("base64url");
    const appRequestToken = randomBytes(18).toString("base64url");
    let sandboxSignedIn = development.viewer?.anonymous !== true;
    const mockMcpPath = join(localDirectory, "mcp.json");
    const emptyMockMcp: MockMcpData = { schemaVersion: 1, servers: [] };
    const mockMcp =
      development.mode === "connected"
        ? emptyMockMcp
        : validateMockMcp(
            mockMcpPath,
            await readJson<unknown>(mockMcpPath, emptyMockMcp),
          );
    if (
      development.mode === "hybrid" &&
      development.remoteCapabilities.includes("mcp") &&
      mockMcp.servers.length > 0
    ) {
      throw new Error(
        "Hybrid MCP cannot use both real app integrations and .maypop/local/mcp.json fixtures. Remove the fixture or remove `mcp` from remoteCapabilities.",
      );
    }
    const kvPolicyPath = resolve(root, ".maypop/kv-policy.json");
    const rawKvPolicy = development.strictStorage
      ? await readJson<unknown | null>(kvPolicyPath, null)
      : null;
    const kvPolicyRules =
      rawKvPolicy == null
        ? undefined
        : validateKvPolicy(kvPolicyPath, rawKvPolicy);

    function activeSandboxViewer(): {
      username: string;
      role: SandboxRole;
      avatarUrl: string | null;
      anonymous: boolean;
      session: SandboxSession;
      signInRequired: boolean;
    } {
      const configured = development.viewer;
      if (!configured) {
        if (!sandboxSignedIn) {
          return {
            username: "Guest",
            role: "reader",
            avatarUrl: null,
            anonymous: true,
            session: "guest",
            signInRequired: false,
          };
        }
        return {
          username: options.username ?? "Developer",
          role: "admin",
          avatarUrl: null,
          anonymous: false,
          session: "member",
          signInRequired: false,
        };
      }
      if (!sandboxSignedIn) {
        return {
          username: configured.anonymous ? configured.username : "Guest",
          role: "reader",
          avatarUrl: configured.anonymous ? configured.avatarUrl : null,
          anonymous: true,
          session: "guest",
          signInRequired: configured.anonymous && configured.signInGrantsWrite,
        };
      }
      if (configured.anonymous) {
        return {
          username: configured.signedInUsername,
          role: configured.signedInRole,
          avatarUrl: configured.avatarUrl,
          anonymous: false,
          session: configured.session,
          signInRequired: false,
        };
      }
      return {
        username: configured.username,
        role: configured.role,
        avatarUrl: configured.avatarUrl,
        anonymous: false,
        session: configured.session,
        signInRequired: false,
      };
    }

    function localDataRole(): SandboxRole {
      if (development.mode === "sandbox") return activeSandboxViewer().role;
      const role = remoteMe?.role as SandboxRole;
      return (["reader", "writer", "editor", "admin"] as const).includes(role)
        ? role
        : "reader";
    }

    function developmentScopes(): string {
      const remoteScopeSet = new Set(
        remoteSession?.scopes.split(/\s+/).filter(Boolean),
      );
      const scopeSet =
        development.mode === "connected"
          ? remoteScopeSet
          : development.mode === "sandbox"
            ? sandboxScopes(
                activeSandboxViewer().role,
                activeSandboxViewer().anonymous,
              )
            : sandboxScopes("admin", false);
      if (development.mode === "hybrid") {
        if (
          development.remoteCapabilities.includes("ai") &&
          remoteScopeSet.has("ai:use")
        ) {
          scopeSet.add("ai:use");
        }
        if (
          (development.remoteCapabilities.includes("members") ||
            development.remoteCapabilities.includes("multiplayer")) &&
          remoteScopeSet.has("group:read")
        ) {
          scopeSet.add("group:read");
        }
        if (development.remoteCapabilities.includes("multiplayer")) {
          for (const scope of ["mp:list", "mp:create", "mp:join"]) {
            if (remoteScopeSet.has(scope)) scopeSet.add(scope);
            else scopeSet.delete(scope);
          }
        }
        if (
          development.remoteCapabilities.includes("mcp") &&
          remoteScopeSet.has("mcp:use")
        ) {
          scopeSet.add("mcp:use");
        }
      }
      if (
        development.notifications === "inspect" &&
        (development.mode !== "sandbox" ||
          (!activeSandboxViewer().anonymous &&
            activeSandboxViewer().role !== "reader"))
      ) {
        scopeSet.add("notify:send");
      }
      if (development.notifications === "disabled")
        scopeSet.delete("notify:send");
      if (mockMcp.servers.length > 0) scopeSet.add("mcp:use");
      return [...scopeSet].join(" ");
    }
    const initialScopes = developmentScopes();
    const kvPath = join(localDirectory, "kv.json");
    const emptyKvData: KvData = {
      schemaVersion: 1,
      version: 0,
      entries: {},
      deleted: [],
      clients: {},
      clientVersions: {},
    };
    const kvData = usesLocalData
      ? await readJson<Partial<KvData>>(kvPath, emptyKvData)
      : emptyKvData;
    if (kvData.schemaVersion != null && kvData.schemaVersion !== 1) {
      throw new Error(`Unsupported Maypop KV schema version in ${kvPath}.`);
    }
    const migrateKvData = kvData.schemaVersion !== 1 || !kvData.clientVersions;
    kvData.schemaVersion = 1;
    kvData.version ??= 0;
    kvData.entries ??= {};
    kvData.deleted ??= [];
    kvData.clients ??= {};
    if (!kvData.clientVersions) {
      kvData.version += 1;
      const version = kvData.version;
      kvData.clientVersions = Object.fromEntries(
        Object.keys(kvData.clients).map((clientId) => [clientId, version]),
      );
    }
    if (usesLocalData && migrateKvData) await writeJsonAtomic(kvPath, kvData);
    const kv = new JsonStore(kvPath, kvData as KvData);
    const drivePath = join(driveDirectory, "index.json");
    const emptyDriveData: DriveData = {
      schemaVersion: 1,
      files: [],
    };
    const driveData = usesLocalData
      ? await readJson<Partial<DriveData>>(drivePath, emptyDriveData)
      : emptyDriveData;
    if (driveData.schemaVersion != null && driveData.schemaVersion !== 1) {
      throw new Error(
        `Unsupported Maypop Drive schema version in ${drivePath}.`,
      );
    }
    const migrateDriveData = driveData.schemaVersion !== 1;
    driveData.schemaVersion = 1;
    driveData.files ??= [];
    if (usesLocalData && migrateDriveData)
      await writeJsonAtomic(drivePath, driveData);
    const drive = new JsonStore(drivePath, driveData as DriveData);
    const notificationPath = join(localDirectory, "notifications.json");
    const notificationData = await readJson<Partial<NotificationData>>(
      notificationPath,
      { schemaVersion: 1, notifications: [] },
    );
    if (
      notificationData.schemaVersion != null &&
      notificationData.schemaVersion !== 1
    ) {
      throw new Error(
        `Unsupported Maypop notification schema version in ${notificationPath}.`,
      );
    }
    notificationData.schemaVersion = 1;
    notificationData.notifications ??= [];
    const notifications = new JsonStore(
      notificationPath,
      notificationData as NotificationData,
    );
    const notifySubscriptionsPath = join(
      localDirectory,
      "notify-subscriptions.json",
    );
    const notifySubscriptionsData = await readJson<
      Partial<NotifySubscriptionsData>
    >(notifySubscriptionsPath, { schemaVersion: 1, subscriptions: {} });
    if (
      notifySubscriptionsData.schemaVersion != null &&
      notifySubscriptionsData.schemaVersion !== 1
    ) {
      throw new Error(
        `Unsupported Maypop notification subscriptions schema version in ${notifySubscriptionsPath}.`,
      );
    }
    notifySubscriptionsData.schemaVersion = 1;
    notifySubscriptionsData.subscriptions ??= {};
    const notifySubscriptions = new JsonStore(
      notifySubscriptionsPath,
      notifySubscriptionsData as NotifySubscriptionsData,
    );
    const feedPath = join(localDirectory, "feed.json");
    const feedData = await readJson<Partial<FeedData>>(feedPath, {
      schemaVersion: 1,
      cards: [],
    });
    if (feedData.schemaVersion != null && feedData.schemaVersion !== 1) {
      throw new Error(`Unsupported Maypop feed schema version in ${feedPath}.`);
    }
    feedData.schemaVersion = 1;
    feedData.cards ??= [];
    const feed = new JsonStore(feedPath, feedData as FeedData);
    const pending = new Map<
      string,
      { mimeType: string | null; size: number }
    >();
    const multiplayer = createLocalMultiplayerStore();
    const pokeClients = new Set<ServerResponse>();
    const remoteControllers = new Set<AbortController>();

    const localViewerId = () =>
      development.standalone && !sandboxSignedIn ? guestId : identity.viewerId;
    const guestId = randomUUID();
    const localMember = (): AppMe => {
      const viewer = activeSandboxViewer();
      return {
        id: localViewerId(),
        username: viewer.username,
        role: viewer.role,
        avatarUrl: viewer.avatarUrl,
        connected: true,
        isAnonymous: viewer.anonymous,
        scopes: developmentScopes(),
      };
    };

    const localMembers = (): AppMember[] => {
      const {
        isAnonymous: _isAnonymous,
        scopes: _scopes,
        ...viewer
      } = localMember();
      return [
        viewer,
        ...development.members.map((member, index) => ({
          id: fixtureId(identity.appId, member, index),
          username: member.username,
          role: member.role,
          avatarUrl: member.avatarUrl,
          connected: member.connected,
        })),
      ].sort((left, right) => left.username.localeCompare(right.username));
    };

    async function currentViewer(): Promise<AppMe | AppMember> {
      return remoteSession
        ? remoteJson<AppMe>(remoteSession, "/me")
        : localMember();
    }

    async function currentMembers(): Promise<AppMember[]> {
      if (
        remoteSession &&
        (development.mode === "connected" ||
          development.remoteCapabilities.includes("members") ||
          development.remoteCapabilities.includes("multiplayer"))
      ) {
        const result = await remoteJson<{
          members: AppMember[];
          guestCount: number;
        }>(remoteSession, "/members");
        return result.members;
      }
      return localMembers();
    }

    function poke(): void {
      for (const response of pokeClients) response.write("data: poke\n\n");
    }

    function hasDevelopmentScope(scope: string): boolean {
      return developmentScopes().split(/\s+/).includes(scope);
    }

    function requireDevelopmentScope(scope: string): void {
      if (!hasDevelopmentScope(scope)) {
        throw new HttpError(403, `missing scope for ${scope}`);
      }
    }

    return {
      dataDirectory,
      releaseLock,
      development,
      remoteSession,
      driveFilesDirectory,
      pendingDirectory,
      identity,
      token,
      appRequestToken,
      mockMcp,
      kvPolicyRules,
      activeSandboxViewer,
      localDataRole,
      developmentScopes,
      initialScopes,
      kv,
      drive,
      notifications,
      notifySubscriptions,
      feed,
      pending,
      multiplayer,
      pokeClients,
      remoteControllers,
      localViewerId,
      localMembers,
      currentViewer,
      currentMembers,
      poke,
      hasDevelopmentScope,
      requireDevelopmentScope,
      signIn(): void {
        sandboxSignedIn = true;
      },
      signOut(): void {
        sandboxSignedIn = false;
      },
    };
  } catch (error) {
    releaseLock();
    throw error;
  }
}

export type SandboxState = Awaited<ReturnType<typeof openSandboxState>>;
