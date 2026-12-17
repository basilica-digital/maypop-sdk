// #region capability:agent

/**
 * A conversational agent embedded in the app — a chat the user talks to that
 * can actually *do* things by calling the tools you give it. This is the
 * uniform way to add an assistant: the runtime (the `pi` agent loop, loaded
 * lazily on first use) handles the model call, streaming, multi-turn tool
 * calling, and context management, so you don't hand-roll any of it.
 *
 * Prefer this over calling {@link MaypopAi} directly whenever the feature is a
 * back-and-forth assistant rather than a single one-shot completion.
 */
interface MaypopAgent {
  /**
   * Create an agent session. Resolves once the runtime has loaded (the first
   * call downloads it; later calls are instant). Rejects when the viewer lacks
   * `ai:use`. Streams token-by-token; tool calls work.
   */
  create(config: MaypopAgentConfig): Promise<MaypopAgentSession>;
  /**
   * Ready-made `list_files`, `read_file`, `write_file`, and `delete_file`
   * tools backed by this app's storage. `write_file` creates only and
   * never overwrites an existing path. `prefix` mounts a path-like subfolder.
   *
   * ```js
   * const session = await maypop.agent.create({
   *   systemPrompt: "Help the group organize its documents.",
   *   tools: maypop.agent.driveTools({ prefix: "notes/" }),
   * });
   * ```
   */
  driveTools(opts?: { prefix?: string }): MaypopAgentToolDef[];
  /**
   * Stored chat history for the current viewer. Reachable without loading the
   * agent runtime — list/read/delete past conversations even before the user
   * opens one. A session persists here automatically when created with a
   * `conversationId`.
   */
  conversations: MaypopAgentConversations;
}

/** Which model tier the agent runs on — resolved to a concrete model server-side. */
type MaypopAgentTier = MaypopAiModel;

/** Summary of one stored conversation, from {@link MaypopAgentConversations.list}. */
interface MaypopAgentConversationSummary {
  /** The id passed as {@link MaypopAgentConfig.conversationId}. */
  id: string;
  /** Title derived from the first user message. */
  title: string;
  /** ISO timestamp of the last saved turn, or null. */
  updatedAt: string | null;
  /** Number of visible messages in the transcript. */
  messageCount: number;
}

/** A stored conversation's transcript, from {@link MaypopAgentConversations.get}. */
interface MaypopAgentConversation {
  id: string;
  title: string;
  updatedAt: string | null;
  /** The transcript in the same shape as {@link MaypopAgentSession.getMessages}. */
  messages: MaypopAgentMessage[];
}

/**
 * Manage the current viewer's stored chat history. History is per-viewer — each
 * person sees only their own conversations.
 */
interface MaypopAgentConversations {
  /** List stored conversations, newest first. */
  list(): Promise<MaypopAgentConversationSummary[]>;
  /** Read one conversation's transcript, or null if it doesn't exist. */
  get(id: string): Promise<MaypopAgentConversation | null>;
  /** Delete a stored conversation. */
  delete(id: string): Promise<void>;
}

/** Configuration for {@link MaypopAgent.create}. */
interface MaypopAgentConfig {
  /**
   * The agent's instructions: who it is, what it helps with, its tone, and how
   * to use its tools. Written for the model. Returned text is markdown — render
   * it as such, ideally parsing while it streams.
   */
  systemPrompt: string;
  /** Tier to run on. Defaults to `"smart"`. See {@link MaypopAiModel}. */
  model?: MaypopAgentTier;
  /**
   * The tools the agent can call to read and write app state. Give it real
   * capabilities over the app's own data — e.g. a recipe app exposes
   * `create_recipe` / `edit_recipe` / `list_recipes` — so it can act, not just
   * talk. Each `execute` runs inside the app, so it can use `maypop.kv` etc.
   */
  tools?: MaypopAgentToolDef[];
  /**
   * Starter prompt chips shown to get the user going. Plain strings are used as
   * both the label and the prompt; pass `{ label, prompt }` to differ.
   */
  chips?: (string | MaypopAgentChip)[];
  /** Reasoning effort. Defaults to `"off"`. */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /**
   * Resume and persist this conversation by id. When set, the session loads any
   * stored transcript on creation (await {@link MaypopAgentSession.ready}) and
   * saves after each turn, so it survives reloads and appears in
   * {@link MaypopAgent.conversations}. Omit for an ephemeral chat. Use a stable,
   * unique id per conversation (e.g. `crypto.randomUUID()`).
   */
  conversationId?: string;
}

/** What a tool's `execute` may return: text, or text plus app-only details. */
interface MaypopAgentToolResult {
  /** Text returned to the model. */
  text: string;
  /** Structured data for your own UI/logging — never shown to the model. */
  details?: unknown;
  /**
   * End the turn immediately after this tool instead of letting the model take
   * another turn. Set it on a tool that hands off to the user (an interactive
   * card, a final confirmation) so the loop doesn't add an empty trailing turn.
   */
  terminate?: boolean;
}

/**
 * One tool the agent can call. `parameters` is a JSON Schema object describing
 * the arguments; the runtime hands the model the schema and validates nothing
 * extra. `execute` does the work and returns a result for the model.
 */
interface MaypopAgentToolDef {
  /** Stable snake_case name the model calls. */
  name: string;
  /**
   * Short human-readable label for this tool's activity, shown while the call
   * runs (e.g. "Reading the board"). Surfaced as `label` on each tool call in
   * the transcript; falls back to a humanized `name` when omitted.
   */
  label?: string;
  /** What it does and when to use it — written for the model. */
  description: string;
  /** JSON Schema for the arguments object (e.g. `{ type: "object", properties: {…} }`). */
  parameters: Record<string, unknown>;
  /**
   * Run the call. Return a string (or {@link MaypopAgentToolResult}) for the
   * model. Throw to report failure — the runtime feeds the error back to the
   * model so it can recover.
   */
  execute: (
    params: Record<string, unknown>,
  ) => Promise<string | MaypopAgentToolResult> | string | MaypopAgentToolResult;
}

/** A starter suggestion. */
interface MaypopAgentChip {
  /** Short tappable label. */
  label: string;
  /** The prompt sent when tapped. */
  prompt: string;
}

/**
 * One transcript message, normalized for rendering. Messages stay in Pi's
 * chronological order. To match Maypop Studio, group messages between user
 * turns and render leading assistant text, then consolidated tool activity,
 * then the final assistant response. `tool` messages are completion metadata
 * for `toolCalls[].done`, not chat bubbles.
 */
interface MaypopAgentMessage {
  /** Who authored it. */
  role: "user" | "assistant" | "tool";
  /**
   * The concatenated text. For assistant messages this is markdown; while
   * `streaming` is true it grows token by token, so parse it incrementally.
   */
  text: string;
  /**
   * Tool calls the assistant requested in this message, if any. Each carries a
   * non-empty `label` (the tool's own, or a humanized name) for the "doing X"
   * affordance, and `done` — true once the call's result is in, so you can flip
   * that affordance from a spinner to a finished state.
   */
  toolCalls?: {
    name: string;
    arguments: unknown;
    label: string;
    done: boolean;
  }[];
  /** True while this message is still streaming in. */
  streaming?: boolean;
}

/**
 * A live agent conversation. The transcript is pull-based: subscribe for a
 * change signal and re-read {@link getMessages} — don't try to diff events.
 */
interface MaypopAgentSession {
  /** Send a user message — starts or continues the conversation. */
  send(text: string): void;
  /** Abort the in-flight turn, if any. */
  abort(): void;
  /**
   * The full chronological transcript, including the in-flight streaming
   * message. Preserve its per-turn leading text → tools → final response
   * presentation order; do not hoist tool activity above the turn.
   */
  getMessages(): MaypopAgentMessage[];
  /** True while a turn is streaming. */
  readonly streaming: boolean;
  /** The id this session persists under, or null when ephemeral. */
  readonly conversationId: string | null;
  /**
   * Resolves once a resumed conversation's stored messages are loaded. For a
   * fresh or ephemeral session it resolves immediately. Await before reading
   * `getMessages()` if you passed a `conversationId`.
   */
  ready(): Promise<void>;
  /** The configured starter chips (normalized to `{ label, prompt }`). */
  readonly chips: MaypopAgentChip[];
  /** Subscribe to "something changed"; returns an unsubscribe fn. */
  subscribe(onChange: () => void): () => void;
}

// #endregion capability:agent

// #region capability:mcp

/**
 * This app's connected integrations — MCP servers **linked onto this app**
 * (connect in Settings, then Add on the app). Any service exposing an MCP server works (web
 * search, maps, project trackers, data APIs, …); there is no fixed catalog.
 * Tool calls run server-side with the connecting user's credentials; the app never
 * sees an API key. Gated by `mcp:use` (members only, never anonymous
 * guests) — so for a viewer with no account, `call()` throws
 * `maypop/sign-in-required` and asks the host for its sign-in card where a
 * sign-in would grant it (see {@link Maypop.signInRequired}). `servers()` and
 * `tools()` never raise that card, so feature-detection stays quiet.
 *
 * **Discover, don't assume.** Servers are admin-configured, so what exists —
 * and what its tools are called — varies per app. `servers()` lists what's
 * connected (names identify service kinds, not stable keys), and
 * `tools()` returns each server's live tool definitions with JSON-Schema
 * parameters. Find capabilities by inspecting tool names/descriptions or
 * matching server names loosely, never by hardcoding ids. In app UI code,
 * invoke a tool with `call()`:
 *
 * ```js
 * await maypop.ready();
 * const [server] = await maypop.mcp.servers(); // feature-detect first
 * const tools = server ? await maypop.mcp.tools(server.id) : [];
 * const search = tools.find((t) => /search/i.test(t.name));
 * if (server && search) {
 *   const result = await maypop.mcp.call(server.id, search.name, {
 *     query: "coffee in Brooklyn",
 *   });
 *   if (!result.isError) {
 *     render(result.structuredContent ?? result.content);
 *   }
 * }
 * ```
 *
 * **Two result shapes — don't mix them.** `call()` resolves to the raw MCP
 * result (`{ content, structuredContent?, isError? }`); parse that in UI
 * code. The defs from `tools()` are for handing to an agent: their
 * `execute()` resolves to the agent shape (`{ text, details }`) and throws
 * on failure — a parser written for the raw shape reads empty from it.
 *
 * **Availability is per app.** An app with nothing linked sees `servers()`
 * resolve to `[]`, and tool calls fail. ALWAYS feature-detect and degrade
 * gracefully — hide or disable the integration-backed feature with a short
 * hint to Add the connection from the app details panel (Settings is only
 * where connections are created), and keep the rest of the app working.
 *
 * **Shared or personal.** A `shared` server is an app admin's connection,
 * used for everyone. A `personal` one is the viewer's own account, which
 * only they can use. When each person should act as themselves (their own
 * inbox, calendar or tracker), call `request()` from a tap: Maypop asks them
 * to connect theirs, and resolves with the server once they have.
 *
 * Results are tool-shaped, not UI-shaped — check `structuredContent` first,
 * fall back to the `content` text blocks, and attribute/cite external
 * results in the UI. Prefer rendering the structured result (lists, cards)
 * yourself; for a conversational surface, pass the tools to an agent
 * instead:
 *
 * ```js
 * const session = await maypop.agent.create({
 *   systemPrompt: "You help the group plan outings.",
 *   tools: await maypop.mcp.tools(),
 * });
 * ```
 */
interface MaypopMcp {
  /** Discover integrations in the selected scope (shared by default) and app-wide service outages. */
  discover(options?: {
    scope?: MaypopMcpScopeFilter;
  }): Promise<MaypopMcpDiscovery>;
  /**
   * Shared integrations by default. Pass `{ scope: "personal" }` for the
   * viewer's own connections or `{ scope: "all" }` for both. With both scopes
   * a connection linked both ways appears once per scope with the same ID.
   */
  servers(options?: {
    scope?: MaypopMcpScopeFilter;
  }): Promise<MaypopMcpServer[]>;
  /**
   * Invoke one MCP tool. `args` must match the tool's `inputSchema` (see
   * {@link MaypopMcp.tools}). Resolves with the raw MCP result; check
   * `isError`, and prefer `structuredContent` when present, falling back to
   * the `content` text blocks.
   */
  call(
    serverId: string,
    name: string,
    args?: Record<string, unknown>,
  ): Promise<MaypopMcpToolResult>;
  /**
   * The connected servers' tools as ready-to-use agent tool definitions —
   * pass directly to `maypop.agent.create({ tools })`, or read `parameters`
   * (JSON Schema) to drive `call()` by hand. One server's tools when
   * `serverId` is given, or tools from the selected scope. Defaults to shared
   * servers. A connection linked in both scopes contributes its tools once.
   */
  tools(
    serverIdOrOptions?:
      | string
      | { serverId?: string; scope?: MaypopMcpScopeFilter },
  ): Promise<MaypopAgentToolDef[]>;
  /**
   * Ask the viewer to connect **their own** account to this app — for
   * example their own calendar, rather than the app creator's. Resolves
   * `{ status: "connected", server }` at once when they already have, or
   * once they finish Maypop's connect sheet. The connection is private to
   * them: only they can see, use or disconnect it, and the app never sees
   * which account it is.
   *
   * Call it from a tap ("Connect your calendar"), not on load. A viewer who
   * is signed out is asked to sign in first (`maypop/sign-in-required`).
   *
   * At the app's own address, Maypop opens in a popup window. On phones, or
   * when the browser blocks the popup, it opens in the same tab and the page
   * loads again afterwards, so this promise never settles there. Asking again
   * then resolves at once.
   *
   * ```js
   * const result = await maypop.mcp.request({
   *   toolkit: "googlecalendar",
   *   reason: "Show your own events next to the team's plan",
   * });
   * if (result.status === "connected") {
   *   const tools = await maypop.mcp.tools(result.server.id);
   * }
   * ```
   */
  request(options?: MaypopMcpConnectRequest): Promise<MaypopMcpConnectResult>;
}

/**
 * Whom a server acts for: `personal` is the viewer's own connection, which
 * no one else can use; `shared` is the one an app admin connected for
 * everyone.
 */
export type MaypopMcpScope = "personal" | "shared";

/** Which servers to keep: one scope, or `all` (the default). */
export type MaypopMcpScopeFilter = MaypopMcpScope | "all";

/** What {@link MaypopMcp.request} asks the viewer to connect. */
export interface MaypopMcpConnectRequest {
  /** A catalog toolkit slug, such as `"gmail"` or `"googlecalendar"`. */
  toolkit?: string;
  /** The host of a custom MCP server, such as `"mcp.example.com"`. */
  host?: string;
  /** What to call the service in the sheet, when it is not in the catalog. */
  name?: string;
  /** One sentence the sheet shows: why the app wants the connection. */
  reason?: string;
  /**
   * Accept the app's shared connection for the same service rather than
   * asking. Default `false`: only the viewer's own connection counts.
   */
  allowSharedFallback?: boolean;
}

/** How {@link MaypopMcp.request} ended. */
export type MaypopMcpConnectResult =
  | { status: "connected"; server: MaypopMcpServer }
  | { status: "cancelled" }
  | {
      status: "unavailable";
      /**
       * `unsupported`: this host has no connect sheet (update the app, or
       * open it in Maypop). `signed_out`: the viewer has no account. `busy`:
       * another connect sheet is open. `error`: something else failed.
       */
      reason: "unsupported" | "signed_out" | "busy" | "error";
    };

/** Discovery contains no connection credentials or owner account details. */
export interface MaypopMcpDiscovery {
  available: Array<{
    id: string;
    need?: MaypopIntegrationNeed;
    scope: MaypopMcpScope;
  }>;
  unavailable: MaypopUnavailableIntegration[];
}

/** A catalog toolkit or the host of a custom MCP server. */
export type MaypopIntegrationNeed =
  | { toolkit: string; name: string; logoUrl: string | null }
  | { host: string };

/** A service kind that an app admin can reconnect or replace. */
export interface MaypopUnavailableIntegration {
  need: MaypopIntegrationNeed;
  reason:
    | "access_revoked"
    | "account_deleted"
    | "disconnected"
    | "sign_in_expired"
    | "unlinked";
}

/** Error returned when a linked integration is unavailable. */
export interface MaypopIntegrationUnavailableError extends Error {
  code: "maypop/integration-unavailable";
}

/** One connected integration, from {@link MaypopMcp.servers}. */
interface MaypopMcpServer {
  /** Pass to `call()`/`tools()`. Not stable across apps — never hardcode. */
  id: string;
  /** Service-kind label — match loosely if at all. */
  name: string;
  /** Empty on hosts that protect connection details. */
  url: string;
  /** Null on hosts that protect account details. */
  account?: string | null;
  /** Service kind, when provided by the host. */
  need?: MaypopIntegrationNeed;
  /** The viewer's own connection, or the app's shared one. */
  scope: MaypopMcpScope;
}

/** Raw MCP tool result, from {@link MaypopMcp.call}. */
interface MaypopMcpToolResult {
  /** Content blocks; text blocks carry the human-readable result. */
  content?: Array<{ type: string; text?: string; [k: string]: unknown }>;
  /** Machine-readable result, when the tool provides one. Prefer this. */
  structuredContent?: unknown;
  /** True when the tool ran but failed — surface the text content as the error. */
  isError?: boolean;
}

// #endregion capability:mcp

