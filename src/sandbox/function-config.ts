import { join } from "node:path";
import type {
  MaypopFunction,
  MaypopFunctionAccess,
  MaypopFunctionKind,
  MaypopFunctionRole,
} from "../index.js";
import type { callerPersona } from "./function-host.js";
import { HttpError } from "./http.js";
import { jsonContainsNul } from "./notify-routes.js";
import { readJson } from "./store.js";

const DEFAULT_TIMEOUT_MS = 5_000;
const MAX_TIMEOUT_MS = 30_000;
const DEFAULT_FUEL = 500_000_000;
const MAX_FUEL = 2_000_000_000;
const MAX_CALL_COST = 100;

export type QuotaScope = "user" | "app";

type ManifestEntry = {
  kind?: MaypopFunctionKind;
  title?: string | null;
  description?: string | null;
  input_schema?: Record<string, unknown> | null;
  inputSchema?: Record<string, unknown> | null;
  access?: MaypopFunctionAccess;
  roles?: MaypopFunctionRole[];
  elevated?: boolean;
  notify?: boolean;
  feed?: boolean;
  timeout_ms?: number;
  timeoutMs?: number;
  fuel?: number;
  quota_scope?: QuotaScope;
  quotaScope?: QuotaScope;
  cost?: number;
};

type Manifest = {
  revision: string;
  functions: Record<string, ManifestEntry>;
};

export type LocalFunctionDefinition = MaypopFunction & {
  feed: boolean;
  timeoutMs: number;
  fuel: number;
  quotaScope: QuotaScope;
  cost: number;
  hasExplicitSchema: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

export async function loadManifestFunctions(
  dir: string,
): Promise<LocalFunctionDefinition[]> {
  const manifest = await readJson<Manifest | null>(
    join(dir, "manifest.json"),
    null,
  );
  if (!manifest) return [];
  if (!/^[a-f0-9-]{36}$/i.test(manifest.revision)) {
    throw new Error("Invalid build revision");
  }
  const entries = Object.entries(manifest.functions ?? {});
  return entries
    .map(([name, def]): LocalFunctionDefinition => {
      if (!/^[A-Za-z0-9_-]{1,64}$/.test(name)) {
        throw new Error("Invalid function name");
      }
      const explicitSchema = def.input_schema ?? def.inputSchema ?? null;
      const inputSchema = explicitSchema ?? {
        type: "object",
        additionalProperties: true,
      };
      const kind: MaypopFunctionKind = def.kind === "wasm" ? "wasm" : "js";
      const access: MaypopFunctionAccess = def.access ?? "none";
      const roles: MaypopFunctionRole[] = Array.isArray(def.roles)
        ? def.roles
        : [];
      const timeoutMs = clamp(
        def.timeout_ms ?? def.timeoutMs ?? DEFAULT_TIMEOUT_MS,
        1,
        MAX_TIMEOUT_MS,
      );
      const fuel = clamp(def.fuel ?? DEFAULT_FUEL, 1, MAX_FUEL);
      const quotaScope: QuotaScope =
        (def.quota_scope ?? def.quotaScope) === "app" ? "app" : "user";
      const cost = clamp(Math.trunc(def.cost ?? 1) || 1, 1, MAX_CALL_COST);
      return {
        name,
        kind,
        revision: manifest.revision,
        title: def.title ?? null,
        description: def.description ?? null,
        inputSchema,
        access,
        roles,
        elevated: def.elevated ?? false,
        notify: def.notify ?? false,
        feed: def.feed ?? false,
        timeoutMs,
        fuel,
        quotaScope,
        cost,
        hasExplicitSchema: explicitSchema !== null,
      };
    })
    .sort((left, right) =>
      left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
    );
}

const REFUSALS = {
  function_forbidden: "You do not have access to this function",
  function_sign_in_required: "Sign in to use this function",
  function_members_only: "Only members of this app can use this function",
  function_role_required: "Your role in this app does not allow this function",
} as const;

type RefusalCode = keyof typeof REFUSALS;

function refusalCode(
  fn: Pick<MaypopFunction, "access" | "roles">,
  who: ReturnType<typeof callerPersona>,
): RefusalCode | null {
  let accessOk = false;
  let refusal: RefusalCode = "function_forbidden";
  switch (fn.access) {
    case "none":
      accessOk = false;
      break;
    case "owner":
      accessOk = who.isOwner;
      break;
    case "admin":
      accessOk = who.isAdmin;
      break;
    case "member":
      accessOk = who.isMember;
      refusal = "function_members_only";
      break;
    case "signed_in":
      accessOk = who.userId !== null;
      refusal = "function_sign_in_required";
      break;
    case "any":
      accessOk = true;
      break;
  }
  if (!accessOk) return refusal;
  return fn.roles.length === 0 || fn.roles.includes(who.viewer.role)
    ? null
    : "function_role_required";
}

export function permitsCaller(
  fn: Pick<MaypopFunction, "access" | "roles">,
  who: ReturnType<typeof callerPersona>,
): boolean {
  return refusalCode(fn, who) === null;
}

export function requireCaller(
  fn: Pick<MaypopFunction, "access" | "roles">,
  who: ReturnType<typeof callerPersona>,
): void {
  const code = refusalCode(fn, who);
  if (code) throw new HttpError(403, REFUSALS[code], code);
}

function matchesSchemaType(value: unknown, expected: unknown): boolean {
  if (Array.isArray(expected)) {
    return expected.some((item) => matchesSchemaType(value, item));
  }
  switch (expected) {
    case "object":
      return (
        typeof value === "object" && value !== null && !Array.isArray(value)
      );
    case "array":
      return Array.isArray(value);
    case "string":
      return typeof value === "string";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "integer":
      return typeof value === "number" && Number.isInteger(value);
    case "boolean":
      return typeof value === "boolean";
    case "null":
      return value === null;
    default:
      return true;
  }
}

export function validateFunctionInput(
  fn: LocalFunctionDefinition,
  input: unknown,
): string | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return "input must be a JSON object";
  }
  if (jsonContainsNul(input)) {
    return "input must not contain NUL characters";
  }
  if (!fn.hasExplicitSchema) return null;
  const schema = fn.inputSchema;
  const record = input as Record<string, unknown>;
  if (Array.isArray(schema.required)) {
    for (const field of schema.required) {
      if (typeof field === "string" && !Object.hasOwn(record, field)) {
        return `missing required property \`${field}\``;
      }
    }
  }
  const properties =
    schema.properties &&
    typeof schema.properties === "object" &&
    !Array.isArray(schema.properties)
      ? (schema.properties as Record<string, Record<string, unknown>>)
      : undefined;
  if (schema.additionalProperties === false && properties) {
    for (const key of Object.keys(record)) {
      if (!Object.hasOwn(properties, key)) {
        return `additional property \`${key}\` is not allowed`;
      }
    }
  }
  if (properties) {
    for (const [key, propSchema] of Object.entries(properties)) {
      if (!Object.hasOwn(record, key)) continue;
      if (
        propSchema &&
        typeof propSchema === "object" &&
        "type" in propSchema &&
        !matchesSchemaType(record[key], propSchema.type)
      ) {
        return `property \`${key}\` does not match expected type`;
      }
    }
  }
  return null;
}

export function toListedFunction(fn: LocalFunctionDefinition): MaypopFunction {
  return {
    name: fn.name,
    kind: fn.kind,
    revision: fn.revision,
    title: fn.title,
    description: fn.description,
    inputSchema: fn.inputSchema,
    access: fn.access,
    roles: fn.roles,
    elevated: fn.elevated,
    notify: fn.notify,
  };
}
