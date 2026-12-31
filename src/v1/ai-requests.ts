// #region capability:ai

/**
 * One part of a multimodal message: text, or an image for the model to look
 * at. Both tiers accept image input — when the user's question is about a
 * picture, pass the picture itself; never describe/transcribe an image into
 * text with a separate call as a workaround.
 */
type MaypopAiContentPart =
  | { type: "text"; text: string }
  | {
      type: "image_url";
      /**
       * `url` is a base64 `data:` URL (`FileReader.readAsDataURL` on an
       * upload, `canvas.toDataURL()`), or an `https:` URL — a drive file via
       * `await maypop.drive.url(cid)` (NOT `imageUrl()`, which is page-local)
       * is inlined and resized server-side before it reaches the provider.
       */
      image_url: { url: string };
    };

/** One message in a chat conversation (OpenAI-compatible). */
interface MaypopAiMessage {
  /** Who authored the message. */
  role: "system" | "user" | "assistant" | "tool";
  /** The message text — or, to show the model images (vision input), an
   *  array mixing text and image parts. */
  content: string | MaypopAiContentPart[];
}

/**
 * Which model tier to run a request on. You name a *tier*, not a specific
 * model — the platform maps each tier to a concrete model and may re-point it
 * over time, so choose by the shape of the task, not a model you have in mind.
 */
type MaypopAiModel =
  /**
   * Small and inexpensive: the lowest-cost tier. Best for simple or
   * high-volume calls where a smaller model will plainly do: short rewrites,
   * extracting a field, generating a name or title, quick suggestions. Reach
   * for this first when the task is well-scoped. It is not always quicker
   * than `"smart"`. (For classifying or routing input,
   * {@link MaypopAi.decide} is cheaper and needs no parsing.)
   *
   * e.g. an RPG app uses `"lite"` to suggest character names or a quest title.
   */
  | "lite"
  /**
   * Larger and more capable, at higher latency and cost. Use when the task
   * needs genuine reasoning, creativity, or long, coherent output — where
   * quality clearly matters more than speed.
   *
   * e.g. an RPG app uses `"smart"` for the game master that narrates scenes and
   * runs the world.
   */
  | "smart"
  /** @deprecated Use `"lite"`. */
  | "fast";

/**
 * An OpenAI-compatible chat-completions request body. Forwarded almost
 * verbatim, so any common field (`temperature`, `tools`, `response_format`, …)
 * passes through. `stream` is managed for you: omit it for {@link MaypopAi.chat},
 * it is forced on for {@link MaypopAi.stream}.
 */
interface MaypopAiRequest {
  /**
   * Which model tier to run on — `"lite"` or `"smart"`. Required. See
   * {@link MaypopAiModel} for how to choose. You can't request a raw provider
   * model; the tier is resolved to one server-side.
   */
  model: MaypopAiModel;
  /** The conversation so far. The API is stateless — send the full history. */
  messages: MaypopAiMessage[];
  /** Any other provider-supported field (temperature, max_tokens, tools, …). */
  [key: string]: unknown;
}

/**
 * An image generation request. Only `prompt` is required. Choose a `tier` for
 * the picture you need. Add `image` to transform existing images instead of
 * generating from scratch. There is NO `model` field — the platform pins the
 * image model server-side (one is ignored if sent).
 */
type MaypopAiImageRequest =
  | MaypopAiLiteImageRequest
  | MaypopAiSingleImageRequest;

/** Lite is the default: the lowest-cost tier, for most pictures and for lots of
 *  them. The only tier with 3K/4K and batches. */
interface MaypopAiLiteImageRequest extends MaypopAiImageOptions {
  tier?:
    | "lite"
    /** @deprecated Use `"lite"`. */
    | "fast";
  /** Output resolution; defaults to 2K. */
  size?: "2K" | "3K" | "4K" | MaypopAiImagePixelSize;
}

/** Smart and Pro cost more and make one image per request, with no 3K/4K
 *  presets or batches. */
interface MaypopAiSingleImageRequest extends MaypopAiImageOptions {
  /** `"smart"` is for a key picture, at 1K. `"pro"` is for a hero picture or
   *  detailed text, at 2K. */
  tier:
    | "smart"
    | "pro"
    /** @deprecated Use `"pro"`. */
    | "quality";
  /** Sets the shape; the tier sets the resolution. Custom pixel dimensions must
   *  fit the 2K pixel limit, which the backend validates at runtime. */
  size?: "2K" | MaypopAiImagePixelSize;
  n?: 1;
  sequential_image_generation?: "disabled";
  sequential_image_generation_options?: { max_images: 1 };
}

/**
 * Output size. Either a resolution PRESET — `"2K"`, `"3K"`, or `"4K"` — or
 * an explicit `"WIDTHxHEIGHT"` pixel string, e.g. `"2048x2048"` or
 * `"2560x1440"`. Omit for `"2K"`.
 * Request at least 2K, using a preset or the recommended pixel dimensions below.
 * Smart and Pro reject 3K/4K and batches; use Lite for those requests.
 *
 * There is NO aspect-ratio form: `"16:9"`, `"1:1"`, `"auto"`, etc. are NOT
 * valid `size` values and are rejected by the gateway (a common failure),
 * and there is no separate `aspect_ratio` field. A preset always yields a
 * SQUARE image — for any other shape pass explicit pixels. Recommended
 * 2K-tier sizes per ratio (swap width/height for the portrait variant):
 *   1:1  → "2048x2048"
 *   4:3  → "2304x1728"   (3:4  → "1728x2304")
 *   3:2  → "2496x1664"   (2:3  → "1664x2496")
 *   16:9 → "2560x1440"   (9:16 → "1440x2560")
 *   21:9 → "3024x1296"
 * These 2K sizes are the right default; reach for 4K only for final,
 * zoomable assets (4K 1:1 is "4096x4096"). Pixels must stay within the
 * provider's range after normalization: total pixels in `[2560x1440,
 * 4096x4096]` for Lite (Smart and Pro cap at 4,624,220 pixels) and aspect
 * ratio within `[1/16, 16]`.
 */
type MaypopAiImagePixelSize = `${number}x${number}`;

/** Shared image inputs and options; output limits depend on the tier. */
interface MaypopAiImageOptions {
  /** What to draw. Required — even with `image` input, where it describes the
   *  EDIT ("make it watercolor", "add a night sky"), not the whole scene. */
  prompt: string;
  /**
   * Optional input image(s) — the model supports image-to-image: editing,
   * style transfer, or combining references ("this character in this scene").
   * A single image or an array of up to 10. Each entry is either a publicly
   * fetchable `https:` URL or a base64 data URL
   * (`data:image/png;base64,...` — jpeg/png/webp also fine).
   *
   * Getting a usable value:
   * - user upload / canvas: a data URL via `FileReader.readAsDataURL(file)`
   *   or `canvas.toDataURL("image/png")`;
   * - a drive file: `await maypop.drive.url(cid)` — the short-lived signed
   *   URL is fetchable by the provider if used immediately. `imageUrl()`
   *   does NOT work here: it returns a local/blob URL only this page can
   *   resolve;
   * - a just-generated image: the short-lived `url` from a previous
   *   `ai.image` call.
   */
  image?: string | string[];
  /**
   * `"url"` (default) returns short-lived hosted URLs; `"b64_json"` returns
   * the image bytes inline as base64.
   */
  response_format?: "url" | "b64_json";
  /** Other fields are accepted. `seed` and `watermark` have no effect. */
  [key: string]: unknown;
}

/**
 * One generated image: a short-lived `url` OR inline `b64_json`, depending on
 * the request's `response_format`.
 */
interface MaypopAiImage {
  url?: string;
  b64_json?: string;
}

/** Video generation with server-selected Seedance models. */
interface MaypopAiVideoRequest {
  /** Describe the scene, action, camera motion and sound in up to 5000 characters. */
  prompt: string;
  /** Fast is the default; quality supports longer clips and costs more credits. */
  model?: "fast" | "quality";
  /** Integer seconds: 4–15 for fast, 4–30 for quality; defaults to 5. */
  duration?: number;
  resolution?: "480p" | "720p";
  ratio?: "16:9" | "9:16" | "4:3" | "3:4" | "1:1" | "21:9";
  /** Up to nine reference images as HTTPS or image data URLs. */
  images?: string[];
  /** Request synchronized audio; defaults to false. 720p clips with no `seed`
   *  and at most one image always include sound. */
  generate_audio?: boolean;
  seed?: number;
}

/** Durable MP4 bytes, independent of expiring provider URLs. */
interface MaypopAiVideoResult {
  /** Raw base64; play with `data:video/mp4;base64,${result.video}`. */
  video: string;
  mime_type: "video/mp4";
  duration: number;
}

/** A reference voice/clip or image. Audio and image references cannot be mixed. */
type MaypopAiAudioReference =
  | {
      speaker: string;
      audio_url?: never;
      audio_data?: never;
      image_url?: never;
      image_data?: never;
    }
  | {
      audio_url: string;
      speaker?: never;
      audio_data?: never;
      image_url?: never;
      image_data?: never;
    }
  | {
      audio_data: string;
      speaker?: never;
      audio_url?: never;
      image_url?: never;
      image_data?: never;
    }
  | {
      image_url: string;
      image_data?: never;
      speaker?: never;
      audio_url?: never;
      audio_data?: never;
    }
  | {
      image_data: string;
      image_url?: never;
      speaker?: never;
      audio_url?: never;
      audio_data?: never;
    };

/** Generate speech, music, or sound effects. */
interface MaypopAiAudioRequest {
  /** Natural-language scene, timbre, effects, or speech; at most 3000 characters.
   * Use @Audio1 through @Audio3 for reference clips. With an image reference,
   * supply only the text to speak. Speech is limited to 120 seconds. */
  prompt: string;
  /** What to make: `speech` (default), `sfx` for chimes, foley and short loops
   * (0.4 credits per second), or `music` for a full song (about 20 credits). */
  kind?: "speech" | "music" | "sfx";
  /** Sound effect length, 0.5 to 30 seconds. Only with `kind: "sfx"`. */
  duration_seconds?: number;
  /** Make a sound effect that loops smoothly. Only with `kind: "sfx"`, as MP3. */
  loop?: boolean;
  /** Speech only: up to three audio references (30s/10MB each), OR one image (10MB).
   * Use public URLs or raw base64 bytes. No model/key is needed. */
  references?: MaypopAiAudioReference[];
  audio_config?: {
    format?: "wav" | "mp3" | "pcm" | "ogg_opus";
    sample_rate?: number;
    speech_rate?: number;
    loudness_rate?: number;
    pitch_rate?: number;
    enable_subtitle?: boolean;
  };
  watermark?: Record<string, unknown>;
}

/** Buffered audio bytes plus the provider's timing and optional subtitles. */
interface MaypopAiAudioResult {
  /** Raw base64 audio. MIME type follows the requested format (default WAV). */
  audio: string;
  /** Temporary download URL; expires after two hours. */
  url?: string;
  duration?: number;
  original_duration?: number;
  [key: string]: unknown;
}

/**
 * A speech-to-text request. There is NO `model` field — the platform pins the
 * transcription model server-side (one is ignored if sent).
 */
interface MaypopAiTranscriptionRequest {
  /**
   * The audio to transcribe. Pass a `Blob`/`File` (e.g. a `MediaRecorder`
   * recording) — it's base64-encoded for you — or a pre-encoded base64 string
   * of the raw bytes (no `data:` URI prefix).
   */
  audio: Blob | string;
  /**
   * Audio container/codec, e.g. `"webm"`, `"mp3"`, `"wav"`, `"m4a"`, `"ogg"`.
   * Inferred from a `Blob`'s MIME type when omitted; required for a base64
   * string.
   */
  format?: string;
  /** Optional ISO-639-1 hint (e.g. `"en"`) — improves accuracy and latency. */
  language?: string;
  /** Any other provider-supported field. */
  [key: string]: unknown;
}

/**
 * What a decision is made about: everything the decision model may look at.
 * Plain text, or a JSON object/array — pass structured state as-is (the user's
 * message plus the current screen, a draft the model wrote, the arguments of a
 * tool call) rather than flattening it into prose. Up to ~250k tokens.
 *
 * To decide about media, pass an array mixing text and parts:
 * `{ type: "image_url", image_url: { url } }` or
 * `{ type: "video_url", video_url: { url: "data:video/mp4;base64,..." } }`.
 * A video must be an inline base64 data URL (mp4, mpeg, mov or webm), and the
 * whole request must stay under 24 MiB.
 */
type MaypopAiDecisionState = string | Record<string, unknown> | unknown[];

/** A question's wording, or one criterion: prose, or structured JSON. */
type MaypopAiDecisionInstructions =
  | string
  | Record<string, unknown>
  | unknown[];

/**
 * One closed question for {@link MaypopAi.decide}. Every question is answered
 * independently over the same `state`; its key in the request's `questions`
 * map is the key its answer comes back under. The `criteria` wording matters
 * more than the `instructions`: describe each side or option as the model
 * should recognise it IN THE STATE ("an explicit request to remove, wipe, or
 * reset data"), not as a label.
 */
type MaypopAiDecisionQuestion =
  /**
   * A yes/no question, answered as the probability of "true" (upstream calls
   * this a "noul"). `criteria.true` / `criteria.false` describe each side.
   */
  | {
      type: "noul";
      instructions: MaypopAiDecisionInstructions;
      criteria: {
        true: MaypopAiDecisionInstructions;
        false: MaypopAiDecisionInstructions;
      };
    }
  /**
   * Pick one of a fixed set of options. `criteria` maps each option key to
   * what it covers; the answer names the winning key and gives a probability
   * per option. Include a catch-all option ("other", "chat") so the model has
   * somewhere to put input that fits none of the real ones.
   */
  | {
      type: "choice";
      instructions: MaypopAiDecisionInstructions;
      criteria: Record<string, MaypopAiDecisionInstructions>;
    }
  /**
   * Rate the state on an ordered scale. `criteria` lists the levels from
   * lowest (index 0) to highest; the answer is a probability-weighted position
   * on that index scale, plus a probability per level.
   */
  | {
      type: "score";
      instructions: MaypopAiDecisionInstructions;
      criteria: string[];
    };

/**
 * A decisions request — the OpenRouter decisions body, forwarded verbatim.
 * There is NO `model` field: the platform pins the decision model server-side
 * (one is ignored if sent). The response arrives as
 * {@link MaypopAiDecisionResponse}.
 */
interface MaypopAiDecisionRequest {
  /** What to decide about. See {@link MaypopAiDecisionState}. */
  state: MaypopAiDecisionState;
  /**
   * Named questions, answered independently. Name the keys for what they
   * decide (`route`, `destructive`, `urgency`) — they come back as
   * `answers[name]`. At least one is required.
   */
  questions: Record<string, MaypopAiDecisionQuestion>;
  /**
   * Optional id grouping related calls (one conversation, one editing
   * session) for provider-side continuity. Scoped to the current user
   * server-side, so two viewers can never share one.
   */
  session_id?: string;
  /** Any other decision-model field. */
  [key: string]: unknown;
}

/**
 * The answer to one {@link MaypopAiDecisionQuestion}, under the same key.
 * Discriminate on `type`. Every probability is 0..1.
 */
type MaypopAiDecisionAnswer =
  /** `noul` is the probability the answer is "true". 0.96 means almost
   *  certainly yes; values near 0.5 mean the state doesn't say. */
  | { type: "noul"; noul: number }
  /**
   * `choice` is the winning option key. `probabilities` compares every option
   * (use it for a runner-up, or to show "did you mean…" when the top two are
   * close); `confidence` summarises how concentrated that distribution is.
   */
  | {
      type: "choice";
      choice: string;
      confidence?: number;
      probabilities?: Record<string, number>;
    }
  /**
   * `score` is the probability-weighted position on the level index scale —
   * e.g. `1.99` on a three-level scale means "almost certainly the top
   * level". `probabilities` and `legend` are keyed by level index as strings
   * (`"0"`, `"1"`, …); `legend` echoes the level descriptions.
   */
  | {
      type: "score";
      score: number;
      confidence?: number;
      probabilities?: Record<string, number>;
      legend?: Record<string, string>;
    };

/** What {@link MaypopAi.decide} resolves with. */
interface MaypopAiDecisionResponse {
  id: string;
  /** The decision model that answered — informational only, and may change. */
  model: string;
  provider?: string;
  /** One answer per question, under the question's key. */
  answers: Record<string, MaypopAiDecisionAnswer>;
  /** Token counts and the provider's cost in USD, for your own accounting. */
  usage: { input_tokens: number; output_tokens: number; cost: number };
  [key: string]: unknown;
}

