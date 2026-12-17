/** The committed KV policy, enforced by the local host in strict storage. */
import { Buffer } from "node:buffer";
import type { SandboxRole } from "./development.js";
import type { JsonValue, KvEntry } from "./store.js";

export type KvPolicyAction = "read" | "create" | "update" | "delete" | "sync";
type KvPolicyRole = "guest" | "user" | "admin" | "owner";
type KvPolicyOwner =
  | { source: "entryAuthor" }
  | { source: "jsonPointer"; pointer: string };
type KvPolicyRule = {
  actions: KvPolicyAction[];
  key: string;
  owner?: KvPolicyOwner;
} & (
  | { roles: KvPolicyRole[]; entitlement?: never }
  | { entitlement: string; roles?: never }
);
type KvPolicyManifest = {
  schemaVersion: 1;
  mode?:
    | "shared_app_data"
    | "shared_group_data"
    | "owner_private"
    | "everyone_reads_admins_write"
    | "group_read_admin_write"
    | "governed"
    | "advanced";
  rules?: KvPolicyRule[];
};

const KV_ACTIONS: KvPolicyAction[] = [
  "read",
  "create",
  "update",
  "delete",
  "sync",
];
const KV_ROLES: KvPolicyRole[] = ["guest", "user", "admin", "owner"];

function presetKvRules(
  mode: NonNullable<KvPolicyManifest["mode"]>,
): KvPolicyRule[] {
  const memberRoles: KvPolicyRole[] = ["user", "admin", "owner"];
  const adminRoles: KvPolicyRole[] = ["admin", "owner"];
  const read: KvPolicyAction[] = ["read", "sync"];
  const write: KvPolicyAction[] = ["create", "update", "delete"];
  const guestRead: KvPolicyRule = {
    actions: read,
    roles: ["guest"],
    key: "**",
  };
  if (mode === "shared_app_data" || mode === "shared_group_data") {
    return [{ actions: KV_ACTIONS, roles: memberRoles, key: "**" }, guestRead];
  }
  if (mode === "owner_private") {
    return [
      {
        actions: KV_ACTIONS,
        roles: memberRoles,
        key: "private/{memberId}/**",
      },
    ];
  }
  if (
    mode === "everyone_reads_admins_write" ||
    mode === "group_read_admin_write" ||
    mode === "governed"
  ) {
    return [
      { actions: read, roles: memberRoles, key: "**" },
      { actions: write, roles: adminRoles, key: "**" },
      guestRead,
    ];
  }
  return [];
}

function validAudience(rule: KvPolicyRule): boolean {
  if (rule.entitlement != null) {
    return (
      rule.roles === undefined &&
      typeof rule.entitlement === "string" &&
      /^[a-z0-9][a-z0-9._-]{0,63}$/.test(rule.entitlement)
    );
  }
  return (
    Array.isArray(rule.roles) &&
    rule.roles.length > 0 &&
    rule.roles.every((role) => KV_ROLES.includes(role))
  );
}

export function validateKvPolicy(path: string, value: unknown): KvPolicyRule[] {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error(`Invalid Maypop KV policy at ${path}: expected an object`);
  }
  const manifest = value as KvPolicyManifest;
  const modes = [
    "shared_app_data",
    "shared_group_data",
    "owner_private",
    "everyone_reads_admins_write",
    "group_read_admin_write",
    "governed",
    "advanced",
  ];
  if (
    manifest.schemaVersion !== 1 ||
    (manifest.mode != null && !modes.includes(manifest.mode)) ||
    (manifest.rules != null && !Array.isArray(manifest.rules))
  ) {
    throw new Error(`Invalid Maypop KV policy at ${path}`);
  }
  const explicit = manifest.rules ?? [];
  if (manifest.mode && manifest.mode !== "advanced") {
    if (explicit.length > 0) {
      throw new Error(
        `Invalid Maypop KV policy at ${path}: preset policies cannot declare rules`,
      );
    }
    return presetKvRules(manifest.mode);
  }
  if (explicit.length > 128) {
    throw new Error(`Invalid Maypop KV policy at ${path}: too many rules`);
  }
  for (const [index, rule] of explicit.entries()) {
    const segments = typeof rule?.key === "string" ? rule.key.split("/") : [];
    if (
      !Array.isArray(rule?.actions) ||
      rule.actions.length === 0 ||
      rule.actions.some((action) => !KV_ACTIONS.includes(action)) ||
      !validAudience(rule) ||
      typeof rule.key !== "string" ||
      !rule.key ||
      Buffer.byteLength(rule.key) > 1_024 ||
      segments.some(
        (segment, segmentIndex) =>
          !segment ||
          segment === "." ||
          segment === ".." ||
          (segment === "**" && segmentIndex !== segments.length - 1) ||
          (segment !== "*" &&
            segment !== "**" &&
            segment !== "{memberId}" &&
            (segment.includes("{") ||
              segment.includes("}") ||
              [...segment].some((character) => /\p{Cc}/u.test(character)))),
      )
    ) {
      throw new Error(
        `Invalid Maypop KV policy at ${path}: invalid rule ${index + 1}`,
      );
    }
    if (
      rule.owner != null &&
      (typeof rule.owner !== "object" ||
        !["entryAuthor", "jsonPointer"].includes(rule.owner.source) ||
        (rule.owner.source === "jsonPointer" &&
          (typeof rule.owner.pointer !== "string" ||
            !rule.owner.pointer.startsWith("/"))))
    ) {
      throw new Error(
        `Invalid Maypop KV policy at ${path}: invalid owner in rule ${index + 1}`,
      );
    }
  }
  return explicit;
}

function policyRole(role: SandboxRole): KvPolicyRole {
  return { reader: "guest", writer: "user", editor: "admin", admin: "owner" }[
    role
  ] as KvPolicyRole;
}

function keyMatches(pattern: string, key: string, memberId: string): boolean {
  const expected = pattern.split("/");
  const actual = key.split("/");
  for (const [index, segment] of expected.entries()) {
    if (segment === "**") return true;
    const value = actual[index];
    if (value == null) return false;
    if (segment === "*") continue;
    if (segment === "{memberId}") {
      if (value !== memberId) return false;
      continue;
    }
    if (segment !== value) return false;
  }
  return actual.length === expected.length;
}

function jsonPointer(value: JsonValue, pointer: string): unknown {
  let current: unknown = value;
  for (const encoded of pointer.split("/").slice(1)) {
    const segment = encoded.replaceAll("~1", "/").replaceAll("~0", "~");
    if (Array.isArray(current)) {
      const index = Number(segment);
      if (!Number.isSafeInteger(index)) return undefined;
      current = current[index];
    } else if (typeof current === "object" && current !== null) {
      current = (current as Record<string, unknown>)[segment];
    } else {
      return undefined;
    }
  }
  return current;
}

function ownerMatches(
  owner: KvPolicyOwner | undefined,
  action: KvPolicyAction,
  viewerId: string,
  current: KvEntry | undefined,
  proposed: KvEntry | undefined,
): boolean {
  if (!owner) return true;
  const recordMatches = (record: KvEntry | undefined): boolean => {
    if (!record) return false;
    return owner.source === "entryAuthor"
      ? record.author === viewerId
      : jsonPointer(record.value, owner.pointer) === viewerId;
  };
  if (action === "create") return recordMatches(proposed);
  if (action === "update") {
    return recordMatches(current) && recordMatches(proposed);
  }
  return recordMatches(current);
}

export function kvPolicyAllows(
  rules: KvPolicyRule[] | undefined,
  action: KvPolicyAction,
  key: string,
  viewerId: string,
  role: SandboxRole,
  current?: KvEntry,
  proposed?: KvEntry,
): boolean {
  if (!rules) return true;
  const principal = policyRole(role);
  return rules.some(
    (rule) =>
      rule.actions.includes(action) &&
      rule.roles?.includes(principal) &&
      keyMatches(rule.key, key, viewerId) &&
      ownerMatches(rule.owner, action, viewerId, current, proposed),
  );
}
