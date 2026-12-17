/** The live conversation behind {@link MaypopAgentSession}. */

import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { Agent } from "@earendil-works/pi-agent-core";
import type { Model } from "@earendil-works/pi-ai";
import type {
  AgentChip,
  AgentHost,
  AgentMessageView,
  AgentSendOptions,
  CreateAgentConfig,
  MaypopAgentSession,
} from "./index.js";
import {
  adaptTool,
  buildModel,
  buildUserContent,
  humanizeToolName,
  makeLiveStreamFn,
  makeTransformContext,
  normalizeChips,
  toView,
} from "./pi-adapter.js";

export class AgentSessionImpl implements MaypopAgentSession {
  readonly chips: AgentChip[];
  private readonly agent: Agent;
  private readonly listeners = new Set<() => void>();
  // The app-facing `streaming` flag, tracked from explicit agent_start/agent_end
  // events rather than read live off agent.state.isStreaming. See the subscribe()
  // wiring in the constructor for why the latter latches stale-true.
  private turnActive = false;
  // tool name -> display label, resolved once from the configured tools so the
  // message view can hand the app a non-empty label for every tool call.
  private readonly toolLabels: Map<string, string>;
  readonly conversationId: string | null;
  private readonly host: AgentHost;
  // Resolves once a resumed conversation's stored messages are seeded; immediate
  // for a fresh/ephemeral session.
  private readonly loadedPromise: Promise<void>;

  constructor(config: CreateAgentConfig, host: AgentHost) {
    this.chips = normalizeChips(config.chips);
    this.host = host;
    this.conversationId = config.conversationId ?? null;
    this.toolLabels = new Map(
      (config.tools ?? []).map((t) => [
        t.name,
        t.label ?? humanizeToolName(t.name),
      ]),
    );
    const model = buildModel(config.model ?? "smart", host.apiBase);

    // The session calls the AI gateway directly with the app's own session
    // token (the provider registry is stubbed out of the bundle).
    const streamFn = makeLiveStreamFn(host);

    this.agent = new Agent({
      initialState: {
        systemPrompt: config.systemPrompt,
        model: model as Model<string>,
        thinkingLevel: config.thinkingLevel ?? "off",
        tools: (config.tools ?? []).map(adaptTool),
        messages: [],
      },
      getApiKey: () => host.getToken() ?? undefined,
      toolExecution: "sequential",
      transformContext: makeTransformContext(),
      streamFn: streamFn as Agent["streamFunction"],
    });

    // Drive the public `streaming` flag from explicit turn-lifecycle events, not
    // from agent.state.isStreaming. pi clears isStreaming inside finishRun() AFTER
    // it emits agent_end, with no further change notification — so an app that
    // reads `session.streaming` from inside its onChange handler latches the
    // stale `true` it saw on the agent_end notification, and its "thinking"
    // indicator spins forever. agent_start/agent_end are the honest signal.
    this.agent.subscribe((event) => {
      const type = (event as { type?: string }).type;
      if (type === "agent_start") this.turnActive = true;
      else if (type === "agent_end") {
        this.turnActive = false;
        this.persist();
      }
      this.emit();
    });

    // Resume a stored conversation: seed the agent's transcript before the
    // first turn. Only when nothing has been added yet, so a racing send()
    // doesn't get clobbered. Capture locals so the async closure doesn't read
    // possibly-unassigned `this` fields.
    const id = this.conversationId;
    const agent = this.agent;
    const emit = () => this.emit();
    this.loadedPromise =
      id && host.loadConversation
        ? (async () => {
            try {
              const messages = await host.loadConversation?.(id);
              if (
                Array.isArray(messages) &&
                messages.length > 0 &&
                agent.state.messages.length === 0
              ) {
                agent.state.messages = messages as AgentMessage[];
                emit();
              }
            } catch (error) {
              console.error("maypop.agent: failed to load conversation", error);
            }
          })()
        : Promise.resolve();
  }

  ready(): Promise<void> {
    return this.loadedPromise;
  }

  // Persist the conversation after a turn ends. No-op for an ephemeral session
  // (no conversationId) or a host without a store. Stores the raw pi messages
  // (to resume) plus the public view (so the history API can render without pi).
  private persist(): void {
    const id = this.conversationId;
    if (!id || !this.host.saveConversation) return;
    const view = this.getMessages();
    const firstUser = view.find((m) => m.role === "user");
    const title = (firstUser?.text ?? "").trim().slice(0, 80) || "New chat";
    const messages = this.agent.state.messages as unknown[];
    void this.host
      .saveConversation(id, { title, messages, view })
      .catch((error) => {
        console.error("maypop.agent: failed to save conversation", error);
      });
  }

  send(text: string, options?: AgentSendOptions): void {
    const images = options?.images ?? [];
    if (!this.agent.state.isStreaming) {
      // Reflect the new turn immediately so the UI shows activity before the
      // first agent_start arrives (image encoding adds an async hop before the
      // prompt call); agent_end (or the failure path below) clears it.
      this.turnActive = true;
      this.emit();
    }
    void (async () => {
      const message = {
        role: "user",
        // Plain text stays a bare string so stored transcripts keep their
        // pre-image shape; images promote the content to a multimodal array.
        content:
          images.length === 0 ? text : await buildUserContent(text, images),
        timestamp: Date.now(),
      } as AgentMessage;
      // Re-checked after the (possibly async) build: a turn that started in
      // the meantime takes the message as steering input instead.
      if (this.agent.state.isStreaming) {
        this.agent.steer(message);
        return;
      }
      await this.agent.prompt(message);
    })().catch((error) => {
      console.error("maypop.agent: prompt failed", error);
      // A prompt (or image read) that throws before the loop emits agent_end
      // would otherwise leave the turn stuck active — clear it ourselves.
      this.turnActive = false;
      this.emit();
    });
  }

  abort(): void {
    this.agent.abort();
    // pi emits agent_end on a clean abort, but clear eagerly in case teardown
    // races ahead of that event.
    this.turnActive = false;
    this.emit();
  }

  get streaming(): boolean {
    return this.turnActive;
  }

  getMessages(): AgentMessageView[] {
    const state = this.agent.state;
    const labelFor = (name: string) => this.labelFor(name);
    // A tool call is done once its result message has arrived. Collect those ids
    // so each call view reports done vs still-running, and the app can flip its
    // "doing X…" spinner to a completed state instead of looping forever.
    const completedToolCallIds = new Set<string>();
    for (const m of state.messages) {
      const mm = m as { role?: string; toolCallId?: unknown };
      if (mm.role === "toolResult" && typeof mm.toolCallId === "string") {
        completedToolCallIds.add(mm.toolCallId);
      }
    }
    const views = state.messages.map((m) =>
      toView(m, false, labelFor, completedToolCallIds),
    );
    if (
      state.isStreaming &&
      state.streamingMessage &&
      state.messages[state.messages.length - 1] !== state.streamingMessage
    ) {
      views.push(
        toView(state.streamingMessage, true, labelFor, completedToolCallIds),
      );
    }
    // Drop truly-empty assistant turns: no text and no tool calls. pi emits one
    // as a dead trailing turn (and momentarily at the start of a stream); it
    // carries nothing and would render as a blank bubble. Tool-call-only turns
    // (empty text but with toolCalls) are kept so the app can show the activity.
    return views.filter(
      (v) =>
        v.role !== "assistant" ||
        v.text.trim().length > 0 ||
        (v.toolCalls?.length ?? 0) > 0,
    );
  }

  private labelFor(name: string): string {
    return this.toolLabels.get(name) ?? humanizeToolName(name);
  }

  subscribe(onChange: () => void): () => void {
    this.listeners.add(onChange);
    return () => {
      this.listeners.delete(onChange);
    };
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}
