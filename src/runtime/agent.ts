  // -------------------------------------------------------------- agent ---
  // Lazily-loaded conversational agent runtime: the `pi` agent loop (multi-turn
  // tool calling, streaming, context management) bundled with an
  // openai-completions provider — see /sdk/agent-v1.js. Kept out of the core
  // SDK so apps that never use an agent never download it; the chunk loads on
  // the first create() call and the browser caches it thereafter.
  let agentModulePromise = null;
  function loadAgentModule() {
    agentModulePromise ||= import(`${context.apiBase}/sdk/agent-v1.js`);
    return agentModulePromise;
  }

  // --- stored chat history (per viewer) ---
  // History lives in kv under CHAT_PREFIX, namespaced by viewer id so each
  // person sees only their own conversations: ~chat/{viewerId}/{id}. A stored
  // record is { id, title, updatedAt, messages, view } — `messages` is the raw
  // pi transcript (to resume a session) and `view` is the public transcript (so
  // the conversations API can list/read without loading the agent runtime).
  function chatUserPrefix() {
    return `${CHAT_PREFIX + encodeURIComponent(me?.id ?? "local")}/`;
  }
  function chatKey(id) {
    return chatUserPrefix() + encodeURIComponent(id);
  }
  async function loadConversation(id) {
    if (!can("kv:read")) return null;
    const r = await kv.get(chatKey(id));
    return r && Array.isArray(r.messages) ? r.messages : null;
  }
  async function saveConversation(id, record) {
    // Deliberately a silent no-op rather than a refusal: this fires on the
    // agent's own schedule, so a read-only viewer's transcript simply doesn't
    // outlive the tab. (It never reaches `requireWrite`, so a guest is never
    // shown a login card they didn't ask for.)
    if (!can("kv:write")) return;
    await kv.set(chatKey(id), {
      id,
      title: record?.title || "",
      updatedAt: new Date().toISOString(),
      messages: record?.messages || [],
      view: record?.view || [],
    });
  }
  const conversations = {
    async list() {
      await readyPromise;
      if (!can("kv:read")) return [];
      const entries = await kv.list({ prefix: chatUserPrefix() });
      return entries
        .map((e) => e.value || {})
        .filter((r) => r.id)
        .map((r) => ({
          id: r.id,
          title: r.title || "",
          updatedAt: r.updatedAt || null,
          messageCount: Array.isArray(r.view)
            ? r.view.length
            : Array.isArray(r.messages)
              ? r.messages.length
              : 0,
        }))
        .sort((a, b) => (b.updatedAt || "").localeCompare(a.updatedAt || ""));
    },
    async get(id) {
      await readyPromise;
      if (!can("kv:read")) return null;
      const r = await kv.get(chatKey(id));
      if (!r) return null;
      return {
        id: r.id || id,
        title: r.title || "",
        updatedAt: r.updatedAt || null,
        messages: Array.isArray(r.view) ? r.view : [],
      };
    },
    async delete(id) {
      await readyPromise;
      if (!can("kv:write")) return;
      await kv.delete(chatKey(id));
    },
  };

  // Ready-made create/read/remove tools over the app's storage. Files are
  // immutable by name: write_file creates and reports a conflict rather than
  // silently replacing existing content.
  const DRIVE_TEXT_MIME_RE =
    /^(text\/|application\/(json|xml|yaml|javascript|ecmascript)|image\/svg)/;
  const DRIVE_READ_TOOL_MAX_CHARS = 48000;

  function driveTools(opts) {
    const mount = opts?.prefix ?? "";
    const full = (path) => mount + String(path ?? "");
    const rel = (name) =>
      mount && name.startsWith(mount) ? name.slice(mount.length) : name;
    const isText = (mimeType) => !mimeType || DRIVE_TEXT_MIME_RE.test(mimeType);

    return [
      {
        name: "list_files",
        label: "Listing files",
        description:
          'List files in this app\'s drive storage. An optional prefix such as "notes/" lists one path-like folder.',
        parameters: {
          type: "object",
          properties: {
            prefix: {
              type: "string",
              description: "Only list file paths beginning with this prefix.",
            },
          },
        },
        execute: async (p) => {
          const files = await drive.list({ prefix: full(p?.prefix ?? "") });
          if (!files.length) return "(no files)";
          return files
            .map(
              (f) =>
                rel(f.name) +
                " — " +
                (f.mimeType || "unknown type") +
                ", " +
                (f.size ?? 0) +
                " bytes, created " +
                (f.createdAt ?? "unknown"),
            )
            .join("\n");
        },
      },
      {
        name: "read_file",
        label: "Reading a file",
        description:
          "Read a file by path. Text files return content; binary files return metadata and a download URL.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "File path, e.g. notes/todo.md",
            },
          },
          required: ["path"],
        },
        execute: async (p) => {
          const file = await drive.stat(full(p.path));
          if (!file) return `File not found: ${p.path}`;
          if (!isText(file.mimeType)) {
            const url = await drive.url(file.cid);
            return (
              "[binary " +
              (file.mimeType || "unknown type") +
              ", " +
              (file.size ?? 0) +
              " bytes] url: " +
              url
            );
          }
          const content = await drive.read(full(p.path));
          if (content.length <= DRIVE_READ_TOOL_MAX_CHARS) return content;
          return (
            content.slice(0, DRIVE_READ_TOOL_MAX_CHARS) +
            "\n[truncated: file is " +
            content.length +
            " chars; showing the first " +
            DRIVE_READ_TOOL_MAX_CHARS +
            "]"
          );
        },
      },
      {
        name: "write_file",
        label: "Creating a file",
        description:
          "Create a new text file by path. Existing files are never overwritten.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "New file path, e.g. notes/todo.md",
            },
            content: {
              type: "string",
              description: "The new file's complete contents.",
            },
          },
          required: ["path", "content"],
        },
        execute: async (p) => {
          try {
            const file = await drive.write(
              full(p.path),
              String(p.content ?? ""),
            );
            return `Created ${p.path} (${file.size ?? 0} bytes)`;
          } catch (e) {
            if (e?.code === "maypop/conflict") {
              return `File already exists and was not changed: ${p.path}`;
            }
            throw e;
          }
        },
      },
      {
        name: "delete_file",
        label: "Deleting a file",
        description: "Delete a file by path.",
        parameters: {
          type: "object",
          properties: {
            path: {
              type: "string",
              description: "File path, e.g. notes/todo.md",
            },
          },
          required: ["path"],
        },
        execute: async (p) => {
          try {
            await drive.remove(full(p.path));
          } catch (e) {
            if (e?.code === "maypop/not-found")
              return `File not found: ${p.path}`;
            throw e;
          }
          return `Deleted ${p.path}`;
        },
      },
    ];
  }

  const agent = {
    /**
     * Create an in-app agent session. Resolves to the session once the runtime
     * has loaded. `config` is { systemPrompt, model?, tools?, chips?,
     * thinkingLevel?, conversationId? }. Throws when the viewer lacks `ai:use`.
     *
     * Pass `conversationId` to persist + resume the chat (await session.ready()
     * for the stored transcript); manage stored chats via `agent.conversations`.
     */
    async create(config) {
      await readyPromise;
      requireAi("use AI");
      const mod = await loadAgentModule();
      return mod.createAgentSession(config ?? {}, {
        apiBase: context.apiBase,
        getToken: () => (token ? token.token : null),
        can,
        // Chat-history persistence — backed by the per-viewer kv store above.
        loadConversation,
        saveConversation,
      });
    },
    /** Create/read/remove file tools backed by this app's storage. */
    driveTools,
    /** Stored chat history for the current viewer (list / get / delete). */
    conversations,
  };

  // -------------------------------------------------------------- notify ---
  // Send a push/bell notification to one or more group members. The backend
  // enforces rate limits per app instance and per recipient; over-limit calls
  // reject with Error("rate_limited"). Requires the notify:send scope — check
  // maypop.user.scopes before calling.
  /**
   * Send a notification to people who use this app. Requires the notify:send
   * scope (feature-detect via maypop.user.scopes). Recipients are member ids
   * from maypop.members(), or "all" for everyone in the app except the sender
   * — the same audience members() reports. Rate-limited per app instance and
   * per recipient; rejects with Error("rate_limited") when over.
   *
   * `path` (optional) deep-links into your app: the recipient opening the
   * notification lands on that site-relative path (e.g. `"/poll/7"`). Read it
   * back on open via `maypop.launchPath`; with a HashRouter your router picks
   * it up automatically.
   */
  async function notify(opts) {
    await readyPromise;
    if (!opts || typeof opts.title !== "string" || !opts.title.trim()) {
      throw new Error("notify: title is required");
    }
    var to =
      opts.to === "all" ? "all" : Array.isArray(opts.to) ? opts.to : null;
    if (to === null)
      throw new Error('notify: to must be "all" or an array of member ids');
    try {
      await api("POST", "/notify", {
        to: to,
        title: opts.title,
        body: opts.body,
        path: opts.path,
      });
    } catch (e) {
      // api() surfaces the 429 response body's "rate_limited" string as the
      // error message; map it to the documented rejection shape.
      if (e && e.message === "rate_limited") throw new Error("rate_limited");
      throw e;
    }
  }
  notify.list = async () => {
    await readyPromise;
    const res = await api("GET", "/notify/subscriptions");
    return Array.isArray(res?.topics) ? res.topics : [];
  };
  const TAP_RESULT_EVENTS = new Set([
    "click",
    "pointerup",
    "mouseup",
    "touchend",
    "change",
    "input",
    "submit",
  ]);
  let unspentTap = false;
  window.addEventListener(
    "pointerdown",
    () => {
      unspentTap = true;
    },
    { capture: true, passive: true },
  );
  window.addEventListener(
    "keydown",
    () => {
      unspentTap = false;
    },
    { capture: true, passive: true },
  );
  function spendTapBehindThisCall() {
    const current = globalThis.event;
    const tapped =
      unspentTap &&
      current?.isTrusted === true &&
      TAP_RESULT_EVENTS.has(current.type);
    if (tapped) unspentTap = false;
    return tapped;
  }
  let topicFollows = 0;
  function topicFollowReporter(topic) {
    const id = ++topicFollows;
    return (status) =>
      port?.postMessage({ type: "maypop:topic-follow", id, topic, status });
  }
  notify.subscribe = async (topic) => {
    const tapped = spendTapBehindThisCall();
    await readyPromise;
    if (typeof topic !== "string" || !topic.trim()) {
      throw err("maypop/error", "notify.subscribe: topic is required");
    }
    const tellHost = tapped ? topicFollowReporter(topic) : () => {};
    tellHost("asked");
    try {
      await api("POST", "/notify/subscriptions", { topic });
    } catch (error) {
      tellHost(me?.isAnonymous === true ? "signed-out" : "failed");
      throw error;
    }
    tellHost("saved");
  };
  notify.unsubscribe = async (topic) => {
    await readyPromise;
    if (typeof topic !== "string" || !topic.trim()) {
      throw err("maypop/error", "notify.unsubscribe: topic is required");
    }
    await api("DELETE", `/notify/subscriptions/${encodeURIComponent(topic)}`);
  };
  Object.freeze(notify);

