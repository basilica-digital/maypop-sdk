/**
 * maypop.agent — the in-app conversational agent runtime.
 *
 * Bundles the `pi` agent loop (multi-turn tool calling, streaming, context
 * management) and drives the model through the app's existing `/app-api/ai`
 * proxy via pi-ai's openai-completions provider — the same provider, and the
 * same OpenRouter-backed endpoint, the studio uses. Apps supply a system
 * prompt and a set of read/write tools; the loop handles streaming markdown,
 * tool dispatch, and context compaction so every app's agent behaves the same.
 *
 * This module is loaded lazily by the core SDK (window.maypop.agent.create
 * dynamically imports it), so apps that never use an agent never download pi.
 *
 * The public surface below intentionally references only its own types — no
 * pi-* types appear in exported signatures — so the generated agent-v1.d.ts is
 * self-contained for app authors who don't have pi installed.
 */
import { AgentSessionImpl } from "./session.js";

// ----------------------------------------------------------------- public API

/** Model tier — resolved to a concrete model server-side. */
export type AgentTier = "lite" | "smart" | "fast";

/** Result an app tool may return — a bare string, or text plus structured
 *  details for the app's own UI/logging (not shown to the model). */
export interface AgentToolResult {
  text: string;
  details?: unknown;
  /** End the turn immediately after this tool instead of letting the model take
   *  another turn. Set it on a tool that hands off to the user — an interactive
   *  card, a final confirmation — so the loop doesn't tack on an empty trailing
   *  turn (which would render as a blank bubble and leave the indicator
   *  spinning). Leave it unset for ordinary read/write tools the model should
   *  keep reasoning from. */
  terminate?: boolean;
}

/**
 * One capability the agent can call. `parameters` is a JSON Schema object
 * describing the arguments; `execute` runs inside the app iframe, so it can
 * read and write app state (e.g. via maypop.kv) to actually do the work.
 */
export interface AgentToolDef {
  /** Tool name the model calls (snake_case, stable). */
  name: string;
  /** Short human-readable label for this tool's activity, shown by the app
   *  while the call runs (e.g. "Reading the board"). Surfaced on each tool call
   *  in the message view; when omitted, the SDK falls back to a humanized
   *  `name` so the app always has something non-empty to render. */
  label?: string;
  /** What it does and when to use it — written for the model. */
  description: string;
  /** JSON Schema for the arguments object. */
  parameters: Record<string, unknown>;
  /** Run the call. Return text (and optional details) for the model. Throw to
   *  signal failure — the loop surfaces it to the model as an error result. */
  execute: (
    params: Record<string, unknown>,
  ) => Promise<string | AgentToolResult> | string | AgentToolResult;
}

/**
 * An image to show the model alongside a message:
 * - a `Blob`/`File` (a camera or file input's file, a canvas blob),
 * - a base64 `data:` URL (`FileReader.readAsDataURL`, `canvas.toDataURL`), or
 * - a fetchable URL — a drive file via `await maypop.drive.url(cid)` or a
 *   just-generated `ai.image` URL. The SDK fetches the bytes, so a third-party
 *   host must allow CORS; prefer drive/data URLs.
 */
export type AgentImageInput = Blob | string;

/** Options for {@link MaypopAgentSession.send}. */
export interface AgentSendOptions {
  /** Images for the model to look at with this message (it has vision — pass
   *  the image itself; never describe or transcribe an image into text as a
   *  workaround). Keep them user-initiated and few: images are large, and they
   *  persist in the stored transcript. */
  images?: AgentImageInput[];
}

/** A starter suggestion shown before/with the conversation. */
export interface AgentChip {
  /** Short tappable label. */
  label: string;
  /** The prompt sent when the chip is tapped. */
  prompt: string;
}

/** Configuration for {@link MaypopAgent.create}. */
export interface CreateAgentConfig {
  /** The agent's instructions. */
  systemPrompt: string;
  /** Tier to run on. Defaults to `"smart"`. */
  model?: AgentTier;
  /** Tools the agent may call. */
  tools?: AgentToolDef[];
  /** Starter prompt chips. Plain strings become `{ label, prompt }`. */
  chips?: (string | AgentChip)[];
  /** Reasoning level. Defaults to `"off"`. */
  thinkingLevel?: "off" | "low" | "medium" | "high";
  /** Resume and persist this conversation by id. When set, the session loads
   *  any stored transcript on creation (await {@link MaypopAgentSession.ready})
   *  and saves after each turn, so it survives reloads and is listed by
   *  {@link MaypopAgentConversations}. Omit for an ephemeral chat that is never
   *  stored. Use a stable, unique id per conversation (e.g. crypto.randomUUID). */
  conversationId?: string;
}

/** Summary of one stored conversation, from {@link MaypopAgentConversations.list}. */
export interface AgentConversationSummary {
  /** The conversation id (as passed to {@link CreateAgentConfig.conversationId}). */
  id: string;
  /** Title derived from the first user message. */
  title: string;
  /** ISO timestamp of the last turn, or null if never saved a turn. */
  updatedAt: string | null;
  /** Number of visible messages in the transcript. */
  messageCount: number;
}

/** A stored conversation's full transcript, from {@link MaypopAgentConversations.get}. */
export interface AgentConversation {
  id: string;
  title: string;
  updatedAt: string | null;
  /** The transcript in the same view shape as {@link MaypopAgentSession.getMessages}. */
  messages: AgentMessageView[];
}

/** Manage stored chat history for the current viewer. Reachable as
 *  `maypop.agent.conversations` without loading the agent runtime. */
export interface MaypopAgentConversations {
  /** List the current viewer's stored conversations, newest first. */
  list(): Promise<AgentConversationSummary[]>;
  /** Read one stored conversation's transcript, or null if it doesn't exist. */
  get(id: string): Promise<AgentConversation | null>;
  /** Delete a stored conversation. */
  delete(id: string): Promise<void>;
}

/** A view of one transcript message, decoupled from pi internals. Messages stay
 *  in Pi's chronological order. To match Maypop Studio, group messages between
 *  user turns and render leading assistant text, then consolidated tool
 *  activity, then the final assistant response. `tool` messages are completion
 *  metadata for `toolCalls[].done`, not chat bubbles. */
export interface AgentMessageView {
  role: "user" | "assistant" | "tool";
  /** Concatenated text content. For assistant messages this is markdown — parse
   *  it incrementally while `streaming` is true. */
  text: string;
  /** Tool calls the assistant requested in this message, if any. Each carries a
   *  `label` (the tool's own `label`, or a humanized `name`) so the app can show
   *  a non-empty "doing X" affordance without maintaining its own name→label
   *  map, and `done` — true once the call's result is in — so the app can flip
   *  that affordance from a spinner to a completed state instead of leaving it
   *  loading forever. */
  toolCalls?: {
    name: string;
    arguments: unknown;
    label: string;
    done: boolean;
  }[];
  /** Images attached to this message (base64 `data:` URLs, ready for an
   *  `<img src>`), if any. Render them with the user's bubble. */
  images?: string[];
  /** True while this message is still being streamed. */
  streaming?: boolean;
}

/** A live agent conversation. Re-read {@link getMessages} on every change. */
export interface MaypopAgentSession {
  /** Send a user message (starts or continues the conversation). Pass
   *  `{ images }` to let the model look at pictures — see
   *  {@link AgentSendOptions}. */
  send(text: string, options?: AgentSendOptions): void;
  /** Abort the in-flight turn, if any. */
  abort(): void;
  /** The full chronological transcript, including the in-flight streaming
   *  message. Preserve its per-turn leading text → tools → final response
   *  presentation order; do not hoist tool activity above the turn. */
  getMessages(): AgentMessageView[];
  /** True while a turn is streaming. */
  readonly streaming: boolean;
  /** The id this session persists under, or null when ephemeral. */
  readonly conversationId: string | null;
  /** Resolves once a resumed conversation's stored messages are loaded. For a
   *  fresh or ephemeral session it resolves immediately. */
  ready(): Promise<void>;
  /** The configured starter chips (normalized). */
  readonly chips: AgentChip[];
  /** Subscribe to "something changed" — re-read getMessages()/streaming. */
  subscribe(onChange: () => void): () => void;
}

/** The `maypop.agent` namespace. */
export interface MaypopAgent {
  create(config: CreateAgentConfig): MaypopAgentSession;
  /** Stored chat history for the current viewer. */
  conversations: MaypopAgentConversations;
}

/**
 * Host hooks the core SDK passes in (it owns the session token + context). Not
 * called by apps directly.
 * @internal
 */
export interface AgentHost {
  /** Backend origin, e.g. `https://api.maypop.ai`. */
  apiBase: string;
  /** Current app session token (rotates), or null if revoked. */
  getToken: () => string | null;
  /** Scope check, e.g. `can("ai:use")`. */
  can: (scope: string) => boolean;
  /**
   * Chat-history persistence (optional). The core SDK backs these with its
   * per-viewer kv store; the session calls them when a `conversationId` is set.
   * `loadConversation` returns the stored raw pi messages to seed (or null);
   * `saveConversation` stores the turn after each `agent_end`. `view` is the
   * public transcript so the history list/read API can render without pi.
   */
  loadConversation?: (id: string) => Promise<unknown[] | null>;
  saveConversation?: (
    id: string,
    record: { title: string; messages: unknown[]; view: AgentMessageView[] },
  ) => Promise<void>;
}

/**
 * Create an agent session. Called by the core SDK's `maypop.agent.create`
 * facade (which supplies the host hooks).
 * @internal
 */
export function createAgentSession(
  config: CreateAgentConfig,
  host: AgentHost,
): MaypopAgentSession {
  if (!host.can("ai:use")) {
    throw new Error("maypop/forbidden: missing scope for ai:use");
  }
  return new AgentSessionImpl(config, host);
}
