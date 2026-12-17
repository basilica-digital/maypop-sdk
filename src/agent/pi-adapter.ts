/**
 * How `maypop.agent` drives pi: the synthetic model behind the app AI
 * gateway, the stream function, image and tool adaptation, context trimming,
 * and the public view of pi's messages.
 */
import type { AgentMessage, AgentTool } from "@earendil-works/pi-agent-core";
import type {
  Context,
  ImageContent,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import { streamSimple as streamSimpleOpenAICompletions } from "@earendil-works/pi-ai/api/openai-completions";
import type {
  AgentChip,
  AgentHost,
  AgentImageInput,
  AgentMessageView,
  AgentTier,
  AgentToolDef,
  CreateAgentConfig,
} from "./index.js";

// Per-tier cost metadata (USD per 1M tokens). Only used for pi's usage
// accounting; mirrors the studio's proxy catalog.
const LITE_COST = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
const TIER_COST: Record<AgentTier, Model<"openai-completions">["cost"]> = {
  smart: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
  lite: LITE_COST,
  fast: LITE_COST,
};

/**
 * Build the synthetic pi model. `id` is the tier name the backend resolves
 * (not a raw provider model); `baseUrl` is the app AI gateway — the OpenAI SDK
 * appends `/chat/completions`, so we omit that suffix. `cache_control` markers
 * (compat: anthropic) are forwarded verbatim to OpenRouter for cache reads.
 */
export function buildModel(
  tier: AgentTier,
  apiBase: string,
): Model<"openai-completions"> {
  return {
    id: tier,
    name: tier,
    api: "openai-completions",
    provider: "maypop",
    baseUrl: `${apiBase}/app-api/ai`,
    reasoning: true,
    input: ["text", "image"],
    cost: TIER_COST[tier],
    contextWindow: 200000,
    maxTokens: 64000,
    compat: { cacheControlFormat: "anthropic" },
  };
}

// ----------------------------------------------------------- stream functions

/**
 * Live stream function: a real app session, so call the AI gateway directly
 * through pi-ai's openai-completions provider, injecting the rotating app
 * token as the bearer key per call.
 */
export function makeLiveStreamFn(host: AgentHost) {
  return (
    model: Model<string>,
    context: Context,
    options: { apiKey?: string } | undefined,
  ) =>
    streamSimpleOpenAICompletions(
      model as Model<"openai-completions">,
      context,
      {
        ...(options ?? {}),
        apiKey: host.getToken() ?? undefined,
      },
    );
}

// ------------------------------------------------------------- image input

/** Read a Blob into pi image content (base64 bytes + mime type). */
function blobToImageContent(blob: Blob): Promise<ImageContent> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const dataUrl = reader.result as string;
      const comma = dataUrl.indexOf(",");
      // A typeless blob (some fetches, canvas edge cases) still yields a
      // parseable data URL header, e.g. "data:application/octet-stream;base64".
      const mimeType =
        blob.type || dataUrl.slice(5, dataUrl.indexOf(";")) || "image/png";
      resolve({ type: "image", data: dataUrl.slice(comma + 1), mimeType });
    };
    reader.onerror = () =>
      reject(reader.error ?? new Error("could not read image"));
    reader.readAsDataURL(blob);
  });
}

/** Normalize one {@link AgentImageInput} into pi image content. `fetch`
 *  handles `data:` URLs natively, so every string input goes through it. */
async function toImageContent(input: AgentImageInput): Promise<ImageContent> {
  if (typeof input !== "string") return blobToImageContent(input);
  const res = await fetch(input);
  if (!res.ok) {
    throw new Error(`maypop.agent: could not fetch image (${res.status})`);
  }
  return blobToImageContent(await res.blob());
}

/** Build a multimodal user-message content array: the text (when non-empty)
 *  followed by the encoded images. */
export async function buildUserContent(
  text: string,
  images: AgentImageInput[],
): Promise<(TextContent | ImageContent)[]> {
  const content: (TextContent | ImageContent)[] = [];
  if (text) content.push({ type: "text", text });
  for (const image of images) content.push(await toImageContent(image));
  return content;
}

/** Turn a snake_case or camelCase tool name into a human-readable label, as a
 *  fallback when a tool didn't supply its own: `read_board` → "Read board". */
export function humanizeToolName(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length === 0) return name;
  words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
  return words.join(" ");
}

/** Adapt an app tool definition to a pi AgentTool. */
export function adaptTool(def: AgentToolDef): AgentTool {
  return {
    name: def.name,
    label: def.label ?? humanizeToolName(def.name),
    description: def.description,
    parameters: def.parameters,
    execute: async (_toolCallId: string, params: Record<string, unknown>) => {
      const result = await def.execute(params ?? {});
      const text = typeof result === "string" ? result : result.text;
      const details = typeof result === "string" ? {} : (result.details ?? {});
      // A tool can end the loop (e.g. a handoff/interactive card) by returning
      // terminate:true — pi reads it off the tool result and stops instead of
      // taking another, empty turn. Only forward it when set.
      const terminate =
        typeof result === "string" ? false : result.terminate === true;
      return {
        content: [{ type: "text", text }],
        details,
        ...(terminate ? { terminate: true } : {}),
      };
    },
    // pi's openai-completions provider passes `parameters` straight through as
    // the tool input_schema and does not run typebox validation, so a plain
    // JSON Schema object is accepted despite the AgentTool typing.
  } as unknown as AgentTool;
}

// Rough token estimate (~4 chars/token) over a transcript — good enough to
// decide when to start trimming. pi's estimateContextTokens would be exact,
// but it is not a top-level export.
function estimateTokens(messages: AgentMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    chars += JSON.stringify((m as { content?: unknown }).content ?? "").length;
  }
  return Math.ceil(chars / 4);
}

// Once the transcript would blow past the cache window, drop the bulky content
// of OLD tool-result messages (keeping the most recent third verbatim). Tool
// outputs are the heaviest and least useful once the model has moved on; the
// assistant/user turns that give the conversation its shape stay intact.
const CONTEXT_BUDGET_TOKENS = 150_000;

export function makeTransformContext() {
  return async (messages: AgentMessage[]): Promise<AgentMessage[]> => {
    if (estimateTokens(messages) <= CONTEXT_BUDGET_TOKENS) return messages;
    const keepFrom = Math.floor((messages.length * 2) / 3);
    return messages.map((m, i) => {
      if (i >= keepFrom) return m;
      if ((m as { role?: string }).role === "tool") {
        return {
          ...m,
          content: [
            {
              type: "text",
              text: "[earlier tool result trimmed to fit context]",
            },
          ],
        } as AgentMessage;
      }
      return m;
    });
  };
}

export function normalizeChips(chips: CreateAgentConfig["chips"]): AgentChip[] {
  if (!chips) return [];
  return chips.map((c) =>
    typeof c === "string"
      ? { label: c.length > 48 ? `${c.slice(0, 47)}…` : c, prompt: c }
      : c,
  );
}

/** Project a pi AgentMessage into the public view. `labelFor` resolves a tool's
 *  display label (the tool's own `label`, or a humanized name); a call is `done`
 *  once its id appears in `completedToolCallIds`. */
export function toView(
  message: AgentMessage,
  streaming: boolean,
  labelFor: (name: string) => string,
  completedToolCallIds: Set<string>,
): AgentMessageView {
  const role = (message as { role?: string }).role;
  const rawContent = (message as { content?: unknown }).content;
  let text = "";
  const images: string[] = [];
  const toolCalls: {
    name: string;
    arguments: unknown;
    label: string;
    done: boolean;
  }[] = [];

  if (typeof rawContent === "string") {
    text = rawContent;
  } else if (Array.isArray(rawContent)) {
    for (const part of rawContent) {
      const p = part as {
        type?: string;
        text?: string;
        name?: string;
        arguments?: unknown;
        id?: string;
        data?: string;
        mimeType?: string;
      };
      if (p.type === "text" && typeof p.text === "string") text += p.text;
      else if (p.type === "image" && typeof p.data === "string") {
        images.push(`data:${p.mimeType ?? "image/png"};base64,${p.data}`);
      } else if (p.type === "toolCall" || p.type === "tool_call") {
        const name = p.name ?? "";
        toolCalls.push({
          name,
          arguments: p.arguments,
          label: labelFor(name),
          done: typeof p.id === "string" && completedToolCallIds.has(p.id),
        });
      }
    }
  }

  // pi tags tool results with role "toolResult" (not "tool"); fold it into the
  // public "tool" role so apps can hide it. Mislabeling it "user" — the old
  // fall-through — painted raw tool-result dumps into the transcript as if the
  // user had typed them (the agent guide tells apps to render only user +
  // assistant turns, which only works if the role is honest).
  const view: AgentMessageView = {
    role:
      role === "assistant"
        ? "assistant"
        : role === "tool" || role === "toolResult"
          ? "tool"
          : "user",
    text,
  };
  if (toolCalls.length > 0) view.toolCalls = toolCalls;
  if (images.length > 0) view.images = images;
  if (streaming) view.streaming = true;
  return view;
}
