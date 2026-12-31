/**
 * The app's gateway to the AI models. Calls run through the Maypop backend
 * using server-side provider keys (never exposed to the app) and are gated by
 * the `ai:use` scope — so a template (e.g. an AI game master) can let a model
 * drive gameplay, narrate, answer, illustrate, or generate music, audio, voices,
 * sound effects and ambience, without ever holding a key.
 *
 * Usage is metered and billable, so `ai:use` is granted to members but never
 * to anonymous share-link guests; gate AI UI on `maypop.permissions`.
 *
 * WEB SEARCH / LIVE DATA: the models can browse the live web. When a prompt
 * needs current or real-time information — today's news, prices, scores, recent
 * events, anything past the model's training cutoff — the platform runs a web
 * search server-side and feeds the results to the model automatically; you do
 * not enable anything. So to fetch live data, just ASK the model for it through
 * {@link MaypopAi.chat}/{@link MaypopAi.stream} — do NOT call a third-party HTTP
 * API (NewsAPI, weather APIs, etc.) from app code. Those almost always fail in
 * the sandboxed iframe (browser CORS, or a leaked/blocked API key — e.g. a 426
 * "upgrade required"), whereas `maypop.ai` needs no key and no network access of
 * your own. When the model searches, its cited sources come back on
 * `res.choices[0].message.annotations` as `{ type: "url_citation", url, title }`
 * entries — render them as source links. To show a PICTURE for a result, pass
 * its citation/source `url` to {@link MaypopLink.unfurl} and use the returned
 * `image` (the page's og:image) — web search returns URLs, not images, so
 * unfurling is how you get a real picture for a card.
 *
 * PARSING STRUCTURED REPLIES: ask for structured output (e.g. "reply with ONLY
 * a JSON array of {title, url, summary}"), but NEVER call `JSON.parse` on the
 * raw reply — a web-search reply routinely wraps the JSON in a ```json fence or
 * trails it with a "Sources:" note, which makes a naive parse throw. Extract the
 * first balanced JSON value first, ignoring anything around it:
 *
 * ```js
 * function extractJson(text) {
 *   let t = text.trim().replace(/^```(?:json)?\s{0,}/i, "").replace(/```\s*$/, "");
 *   const start = t.search(/[[{]/);
 *   if (start === -1) throw new Error("No JSON in reply");
 *   const stack = [];
 *   let inStr = false, esc = false;
 *   for (let i = start; i < t.length; i++) {
 *     const c = t[i];
 *     if (inStr) { if (esc) esc = false; else if (c === "\\") esc = true; else if (c === '"') inStr = false; continue; }
 *     if (c === '"') inStr = true;
 *     else if (c === "{" || c === "[") stack.push(c);
 *     else if ((c === "}" || c === "]") && (stack.pop(), stack.length === 0)) return JSON.parse(t.slice(start, i + 1));
 *   }
 *   throw new Error("Incomplete JSON in reply");
 * }
 * const data = extractJson(res.choices[0].message.content);
 * ```
 *
 * Methods throw `maypop/forbidden` when `ai:use` isn't granted — the case a
 * viewer without an account lands in.
 *
 * A viewer with no account has no `ai:use` (AI rides with the account, like
 * writing does). So on an app whose link grants `use`, running one of these
 * throws `maypop/sign-in-required` instead and asks the host for its sign-in
 * card — see {@link Maypop.signInRequired}, and prefer showing "Sign in to
 * ask" over a chat box that refuses. `models()` never raises that card: asking
 * what you could run is not running it.
 *
 * Every method here can also throw `maypop/ai-limit` when the viewer is out of
 * AI credits (an app's AI is paid from the viewer's own account) or their
 * plan doesn't cover the call. Maypop itself then shows the viewer a notice
 * with the way to more credits, so the app only needs a calm "out of AI
 * credits" state of its own. Never auto-retry: credits won't return for hours.
 */
interface MaypopAi {
  /**
   * The model tiers this app may call, each with guidance on when to use it:
   * `{ data: [{ id: "lite", description }, { id: "smart", description }] }`. A
   * fixed, named set (see {@link MaypopAiModel}) — handy for a tier picker.
   */
  models(): Promise<{
    data: Array<{ id: MaypopAiModel; description: string }>;
  }>;
  /**
   * Stream a chat completion. `onDelta` is called with each text fragment as it
   * arrives (and the raw OpenAI-shaped stream event); the promise resolves with
   * the full concatenated text once the stream ends.
   *
   * PREFER THIS over {@link MaypopAi.chat} for any user-visible generation —
   * narration, chat replies, summaries, long-form text. Rendering tokens as
   * they arrive reads as instant even for a long reply; `chat` leaves the UI
   * frozen on a spinner until the whole answer is back.
   *
   * The text is markdown: render it with a markdown library (e.g.
   * `react-markdown` + `remark-gfm`) as it grows, never as raw text.
   *
   * ```js
   * await maypop.ai.stream(
   *   { model: "smart", messages },  // the game master — pick the capable tier
   *   (chunk) => setReply((reply) => reply + chunk),  // shown through the markdown renderer
   * );
   * ```
   */
  stream(
    request: MaypopAiRequest,
    onDelta: (text: string, event: Record<string, unknown>) => void,
  ): Promise<string>;
  /**
   * Run a chat completion and resolve with the full OpenAI-shaped response
   * (`{ id, choices: [{ message: { content } }], usage, ... }`).
   *
   * Reach for this only when you need the complete reply before you can do
   * anything with it — structured JSON to drive app logic, or a short
   * classification/field extraction with nothing to progressively render.
   * For anything the user watches come in, use {@link MaypopAi.stream} instead.
   *
   * ```js
   * const res = await maypop.ai.chat({
   *   model: "lite",
   *   messages: [{ role: "user", content: "Suggest a tavern name." }],
   * });
   * console.log(res.choices[0].message.content);
   * ```
   *
   * VISION: to ask about an image, put it in the message itself (see
   * {@link MaypopAiContentPart}) — don't describe the image in prose:
   *
   * ```js
   * const res = await maypop.ai.chat({
   *   model: "smart",
   *   messages: [{
   *     role: "user",
   *     content: [
   *       { type: "text", text: "What plant is this? One short sentence." },
   *       { type: "image_url", image_url: { url: await maypop.drive.url(cid) } },
   *     ],
   *   }],
   * });
   * ```
   *
   * STRUCTURED OUTPUT: if the JSON you want is only a label, a yes/no, or a
   * score, don't ask a chat model for it at all — {@link MaypopAi.decide}
   * returns exactly that, typed, with nothing to parse. When you do need
   * richer JSON to drive app logic, ask for it in the prompt but never trust
   * the reply to be clean — models often
   * wrap JSON in a ` ```json ` code fence even when told not to, so a bare
   * `JSON.parse(content)` throws at runtime. Strip fences and trim first, and
   * wrap the parse in try/catch so a malformed reply degrades gracefully (retry
   * once or show an error) instead of crashing the app.
   *
   * ```js
   * const content = res.choices[0].message.content;
   * let data;
   * try {
   *   const unfenced = content.trim()
   *     .replace(/^```(?:json)?/i, "")  // drop a leading ```json fence
   *     .replace(/```$/, "")            // drop the closing fence
   *     .trim();
   *   data = JSON.parse(unfenced);
   * } catch {
   *   // retry once, or surface a friendly "couldn't read the AI reply" state
   * }
   * ```
   */
  chat(request: MaypopAiRequest): Promise<Record<string, unknown>>;
  /**
   * Ask the decision model one or more CLOSED questions about a piece of
   * state and resolve with calibrated probabilities — never free text. See
   * {@link MaypopAiDecisionQuestion} for the three question types (yes/no,
   * pick-one, rate-on-a-scale) and {@link MaypopAiDecisionAnswer} for what
   * comes back.
   *
   * PREFER THIS over `chat({ model: "lite" })` whenever the answer is one of a
   * fixed set: classifying input, routing a message to a screen, gating a
   * destructive action, checking or ranking something a chat model wrote. It
   * answers in well under a second, costs a small fraction of a chat call,
   * and returns typed numbers, so there is nothing to parse and nothing to
   * go wrong parsing. It replaces the fence-stripping STRUCTURED OUTPUT
   * pattern on {@link MaypopAi.chat} wherever the JSON you wanted was only a
   * label, a boolean, or a score.
   *
   * It CANNOT write anything — no explanations, no text. Pair the two: decide
   * first (which screen? is this safe?), then generate with
   * {@link MaypopAi.stream}.
   *
   * This is the API for anything named as a classifier, intent detector,
   * router, guardrail, moderation or safety check, triage, sentiment or
   * quality score, confidence or calibrated probability, relevance ranking,
   * duplicate check, or "is this X?" test — and for any ask that names the
   * model behind it: Gemini Decision, Jev, a System One model, RLCD
   * (reinforcement learning for calibrated decisions), a noul, or
   * OpenRouter's decisions endpoint. Do not reach for a chat model, logprobs, embeddings, or a
   * hand-written keyword match for these.
   *
   * ```js
   * const { answers } = await maypop.ai.decide({
   *   state: { message: input.value, screen: currentScreen },
   *   questions: {
   *     route: {
   *       type: "choice",
   *       instructions: "Which screen should handle this message?",
   *       criteria: {
   *         inventory: "asks about items, gear, or stock",
   *         quests: "asks about quests, goals, or objectives",
   *         chat: "anything else — small talk, questions for the narrator",
   *       },
   *     },
   *     destructive: {
   *       type: "noul",
   *       instructions: "Does the user want to delete or reset data?",
   *       criteria: {
   *         true: "an explicit request to remove, wipe, or start over",
   *         false: "no removal intent",
   *       },
   *     },
   *   },
   * });
   * // Cheap to ask, costly to get wrong -> act on a LOW probability.
   * if (answers.destructive.noul > 0.35) return confirmDelete();
   * navigate(answers.route.choice);
   * ```
   *
   * THRESHOLDS: tune each cutoff to the cost of that mistake, not to 0.5.
   * Gating something irreversible, act on a low probability (0.2–0.4).
   * Auto-applying a label the user can undo with one tap, wait for a high one
   * (0.8+). When a `choice` answer's top two `probabilities` are close, show
   * both instead of picking silently.
   *
   * Cheap enough to call on every interaction — it needs no explicit
   * "Generate" gesture, unlike {@link MaypopAi.image}. It is still metered and
   * gated like every AI call: `maypop/ai-limit`, `maypop/sign-in-required`,
   * and `maypop/forbidden` behave exactly as for {@link MaypopAi.chat}.
   *
   * There is NO `model` field — the platform pins the decision model
   * server-side. Preview: the model behind this is in beta upstream; the
   * fields above are stable, new optional ones may appear.
   */
  decide(request: MaypopAiDecisionRequest): Promise<MaypopAiDecisionResponse>;
  /**
   * Generate images from a text prompt — or edit / restyle existing ones by
   * also passing `image` (see {@link MaypopAiImageRequest}). Resolves with
   * the provider-shaped response: `{ data: [{ url | b64_json }], usage, ... }`.
   *
   * Image generation is metered and notably more expensive than a chat call —
   * trigger it from an explicit user action (a "Generate" button), never
   * automatically or per-turn. Returned `url`s are short-lived: anything worth
   * keeping should be fetched and saved with `maypop.drive.upload`.
   *
   * Throws `maypop/ai-blocked` when the provider's content moderation rejects
   * the prompt or the GENERATED image. The output scan is probabilistic — an
   * innocuous prompt can occasionally trip it (photorealistic people are the
   * usual false positive) — so treat it as retryable, not fatal: show the
   * user a friendly "blocked by content filter — try again or rephrase"
   * state with a retry button (a retry costs another generation, so don't
   * auto-loop). Stylized art directions (watercolor, cartoon, pixel art)
   * trip the filter far less than photorealism.
   *
   * ```js
   * try {
   *   const res = await maypop.ai.image({ prompt: "a watercolor fox" });
   *   img.src = res.data[0].url;
   * } catch (e) {
   *   if (e.code === "maypop/ai-blocked") showRetryUi(e.message);
   *   else if (e.code === "maypop/ai-limit") showLimitUi(e.message); // out of AI credits — no retry button
   *   else throw e;
   * }
   *
   * // Image-to-image — restyle a photo the user saved to drive:
   * const edit = await maypop.ai.image({
   *   prompt: "turn this photo into a watercolor painting",
   *   image: await maypop.drive.url(file.cid), // NOT imageUrl() — local-only
   * });
   * ```
   */
  image(
    request: MaypopAiImageRequest,
  ): Promise<{ data: MaypopAiImage[]; [key: string]: unknown }>;
  /**
   * Generate music, voices, audiobook narration, voiceovers, game sound effects,
   * or ambience from natural language, optionally guided by audio or an image.
   * Set `kind` to `sfx` for a sound effect or `music` for a full song; it is
   * speech by default. Use the Web Audio API for clicks and simple beeps, which
   * cost no credits. Non-streaming. The platform selects the model.
   * Trigger from an explicit user action, show pending/error states, and never
   * auto-retry paid generations. Requires ai:use, including in Studio preview.
   * Save the bytes to drive and store the CID in KV to keep the result.
   *
   * ```js
   * const result = await maypop.ai.audio({
   *   prompt: "A calm voice welcomes the player over gentle ambient music.",
   *   audio_config: { format: "mp3" },
   * });
   * player.src = `data:audio/mpeg;base64,${result.audio}`;
   * // Let the user press Play; browsers may block autoplay after generation.
   * ```
   */
  audio(request: MaypopAiAudioRequest): Promise<MaypopAiAudioResult>;

  /** Generate video on an explicit user action. May take several minutes.
   * Show progress and errors; never automatically retry paid generations.
   * Save returned bytes to drive and the CID to kv for durable user creations.
   */
  video(request: MaypopAiVideoRequest): Promise<MaypopAiVideoResult>;

  /**
   * Transcribe speech to text. Resolves with `{ text, ... }` — the verbatim
   * transcript plus the provider's usage envelope.
   *
   * Record audio in the browser and hand the resulting `Blob` straight in:
   *
   * ```js
   * const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
   * const rec = new MediaRecorder(stream);
   * const chunks = [];
   * rec.ondataavailable = (e) => chunks.push(e.data);
   * rec.onstop = async () => {
   *   const audio = new Blob(chunks, { type: rec.mimeType });
   *   const { text } = await maypop.ai.transcribe({ audio });
   *   input.value = text;
   * };
   * rec.start();
   * // …later: rec.stop();
   * ```
   */
  transcribe(
    request: MaypopAiTranscriptionRequest,
  ): Promise<{ text: string; [key: string]: unknown }>;
}

// #endregion capability:ai

