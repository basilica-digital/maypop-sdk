  // ----------------------------------------------------------------- ai ---
  // Pending host-delegated port requests (maypop.apps.open,
  // maypop.group.openSettings), keyed by request id.
  let aiSeq = 0;
  const aiPending = new Map(); // id -> { resolve, reject, mode }

  // The app's gateway to the AI providers. Calls go through /app-api/ai using
  // server-side provider keys (never exposed to the app) and are gated by the
  // ai:use scope. Chat requests/responses are OpenAI-compatible shapes, except
  // `model` is a named tier ("lite" | "smart") the server resolves to a
  // provider model — the app never names a raw model. Decisions and image
  // generation take no model at all (the server pins one).
  const ai = {
    /** List the model tiers this app may call ({ data: [{ id, description }] }). */
    async models() {
      await readyPromise;
      requireAi();
      return api("GET", "/ai/models");
    },
    /**
     * Run a chat completion and resolve with the full OpenAI-shaped response.
     * `request` is { model: "lite" | "smart", messages, ...openai fields }.
     * A message's `content` may be an array mixing text and image_url parts
     * for vision input (see MaypopAiMessage in v1.d.ts) — forwarded verbatim;
     * the backend inlines/resizes the images.
     */
    async chat(request) {
      await readyPromise;
      requireAi("use AI");
      return api("POST", "/ai/chat/completions", { ...request, stream: false });
    },
    /**
     * Ask the decision model closed questions about `state` and resolve with
     * { id, model, answers: { [name]: { type, noul | choice | score, ... } },
     * usage }. `request` is { state, questions, session_id? } (see
     * MaypopAiDecisionRequest in v1.d.ts) — forwarded verbatim; no model, the
     * server pins one.
     */
    async decide(request) {
      await readyPromise;
      requireAi("use AI");
      return api("POST", "/ai/decisions", request);
    },
    /**
     * Stream a chat completion. Calls onDelta(text, event) for each token as it
     * arrives and resolves with the full concatenated text once the stream
     * ends — ideal for narration that should appear as it's generated.
     */
    async stream(request, onDelta) {
      await readyPromise;
      requireAi("use AI");
      return aiStream({ ...request, stream: true }, onDelta);
    },
    /**
     * Generate images and resolve with the provider-shaped response
     * ({ data: [{ url | b64_json }], ... }). `request` is { prompt, ...provider
     * fields } — optionally `image` (URL / base64 data URL, or an array) for
     * image-to-image editing. `tier` is "fast" (default) or "quality";
     * the server selects the provider model and promotes small sizes to 2K.
     */
    async image(request) {
      await readyPromise;
      requireAi("use AI");
      return api("POST", "/ai/images/generations", request);
    },
    /** Generate an MP4 with the fast (default) or quality video model. */
    async video(request) {
      await readyPromise;
      requireAi("use AI");
      return api("POST", "/ai/videos/generations", request);
    },
    /** Generate music, voices, sound effects, or ambience (up to 120 seconds). */
    async audio(request) {
      await readyPromise;
      requireAi("use AI");
      return api("POST", "/ai/audio/generations", request);
    },
    /**
     * Transcribe speech to text and resolve with { text, ... }. `request` is
     * { audio: Blob | base64-string, format?, language?, ... } — no model; the
     * server pins one. A Blob is base64-encoded for you (format inferred from
     * its MIME type).
     */
    async transcribe(request) {
      await readyPromise;
      requireAi("use AI");
      const body = await buildTranscriptionBody(request);
      return api("POST", "/ai/audio/transcriptions", body);
    },
  };

  // Normalize a transcribe() request into the backend's STT JSON body:
  // { input_audio: { data: <base64 raw bytes>, format }, ...rest }. Accepts a
  // Blob (encoded here) or a pre-encoded base64 string.
  async function buildTranscriptionBody(request) {
    if (!request || request.audio == null)
      throw err("maypop/error", "transcribe: `audio` is required");
    const { audio, format, ...rest } = request;
    let data = null;
    let fmt = format;
    if (typeof audio === "string") {
      if (!fmt)
        throw err(
          "maypop/error",
          "transcribe: `format` is required when `audio` is a base64 string",
        );
      data = audio;
    } else if (typeof Blob !== "undefined" && audio instanceof Blob) {
      data = await blobToBase64(audio);
      fmt = fmt || mimeToAudioFormat(audio.type);
    } else {
      throw err(
        "maypop/error",
        "transcribe: `audio` must be a Blob or a base64 string",
      );
    }
    return { ...rest, input_audio: { data, format: fmt } };
  }

  // Base64-encode a Blob's raw bytes (no data: URI prefix). Chunked so a large
  // recording doesn't blow the argument limit of String.fromCharCode.
  async function blobToBase64(blob) {
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = "";
    const CHUNK = 0x8000;
    for (let i = 0; i < bytes.length; i += CHUNK) {
      binary += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
    }
    return btoa(binary);
  }

  // "audio/webm;codecs=opus" -> "webm"; "audio/mpeg" -> "mp3". Best-effort; an
  // unrecognized subtype is passed through for the provider to accept or reject.
  function mimeToAudioFormat(mime) {
    if (!mime) return undefined;
    const sub = mime.split(";")[0].split("/")[1];
    if (!sub) return undefined;
    return sub === "mpeg" ? "mp3" : sub.replace(/^x-/, "");
  }

  // Guard shared by the ai.* methods: it refuses the viewers the server
  // withheld ai:use from (an account-less guest, most of all).
  //
  // A guest with no account is exactly the case where the refusal is worth
  // acting on rather than reporting: AI comes with the same reader cap the
  // writes do, and signing in through the same URL lifts both. So pass the
  // `action` when the app is trying to DO something — a chat box that answers
  // "please sign in" and opens the card is the whole point, where "missing
  // scope for ai:use" is a dead end. Leave it off for a call that only asks
  // what this viewer *could* run (`models()`): a login card nobody pressed for
  // is an interruption, and the honest answer to a capability question is the
  // capability.
  function requireAi(action) {
    if (can("ai:use")) return;
    if (previewing) throw noSession();
    if (action) refuseUntilSignedIn(action);
    throw err("maypop/forbidden", "missing scope for ai:use");
  }

  // Route a host->SDK reply to its pending open-app / open-group-settings
  // request. Unknown ids and message types are ignored.
  function routeHostMessage(msg) {
    if (!msg || typeof msg.type !== "string") return;
    const p = msg.id != null ? aiPending.get(msg.id) : null;
    if (!p) return;
    if (msg.type === "maypop:open-app-done") {
      aiPending.delete(msg.id);
      p.resolve();
      return;
    }
    if (msg.type === "maypop:open-app-error") {
      aiPending.delete(msg.id);
      p.reject(
        err(msg.code || "maypop/error", msg.error || "failed to open the app"),
      );
      return;
    }
    if (msg.type === "maypop:share-done") {
      const p = aiPending.get(msg.id);
      if (p) {
        aiPending.delete(msg.id);
        p.resolve();
      }
      return;
    }
    if (msg.type === "maypop:share-error") {
      const p = aiPending.get(msg.id);
      if (p) {
        aiPending.delete(msg.id);
        p.reject(err(msg.code || "maypop/error", msg.error || "share failed"));
      }
      return;
    }
    if (msg.type === "maypop:open-group-settings-done") {
      aiPending.delete(msg.id);
      p.resolve();
      return;
    }
    if (msg.type === "maypop:open-group-settings-error") {
      aiPending.delete(msg.id);
      p.reject(
        err(
          msg.code || "maypop/error",
          msg.error || "failed to open group settings",
        ),
      );
      return;
    }
  }

  // Read the SSE chat-completion stream directly (the buffered `api()` helper
  // can't expose tokens as they arrive). Mirrors `api()`'s one-shot refresh
  // retry on a 401 so a token rotating mid-session doesn't surface as an error.
  async function aiStream(body, onDelta, retried) {
    if (!token) throw noSession();
    const res = await fetch(`${context.apiBase}/app-api/ai/chat/completions`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    });
    if (res.status === 401 && !retried) {
      await freshToken();
      return aiStream(body, onDelta, true);
    }
    if (res.status === 401) throw err("maypop/revoked", "session revoked");
    if (res.status === 403)
      throw err("maypop/forbidden", "missing scope for ai:use");
    if (!res.ok) throw await apiError(res, "POST /ai/chat/completions");
    if (!res.body)
      throw err("maypop/error", "POST /ai/chat/completions -> no body");

    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let text = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      for (let nl = buf.indexOf("\n"); nl !== -1; nl = buf.indexOf("\n")) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;
        let event = null;
        try {
          event = JSON.parse(payload);
        } catch {
          continue; // keep-alive comment or partial — skip
        }
        const delta = event.choices?.[0]?.delta?.content;
        if (delta) {
          text += delta;
          onDelta?.(delta, event);
        }
      }
    }
    return text;
  }

  // ---------------------------------------------------------------- mcp ---
  // The app's gateway to integrations (MCP servers linked onto this app).
  // Calls go through /app-api/mcp using
  // server-held credentials (never exposed to the app) and are gated by
  // mcp:use. An app with nothing connected sees servers() === [] —
  // feature-detect and degrade instead of assuming.

  // Same reasoning, and the same action/no-action split, as `requireAi`: the
  // integrations scope rides with the account, so offer the account — but only
  // when the app is actually invoking a tool, not while it feature-detects.
  function requireMcp(action) {
    if (can("mcp:use")) return;
    if (previewing) throw noSession();
    if (action) refuseUntilSignedIn(action);
    throw err("maypop/forbidden", "missing scope for mcp:use");
  }

  function mcpToolsList(serverId) {
    return api("POST", "/mcp/tools/list", { serverId });
  }

  // Text blocks of an MCP tool result, concatenated.
  function mcpText(result) {
    return (result && Array.isArray(result.content) ? result.content : [])
      .filter((c) => c && c.type === "text" && typeof c.text === "string")
      .map((c) => c.text)
      .join("\n");
  }

  // What a wrapped tool (see mcp.tools) hands the agent: the structured
  // payload when the server provides one, else the text content. A tool-level
  // failure (isError) becomes a thrown error so the agent loop reports it.
  function mcpToolValue(result) {
    if (result?.isError) {
      throw err("maypop/mcp-tool-error", mcpText(result) || "tool call failed");
    }
    if (result && result.structuredContent != null)
      return result.structuredContent;
    const text = mcpText(result);
    return text !== "" ? text : result;
  }

  function mcpScopeOf(server) {
    return server?.scope === "personal" ? "personal" : "shared";
  }

  function mcpNeedOf(need) {
    if (!need) return null;
    return "toolkit" in need
      ? { toolkit: need.toolkit, name: need.name, logoUrl: need.logoUrl }
      : { host: need.host };
  }

  async function mcpDiscovery(options) {
    await readyPromise;
    requireMcp();
    const scope =
      options?.scope === "personal" || options?.scope === "all"
        ? options.scope
        : "shared";
    const r = await api(
      "GET",
      scope === "shared" ? "/mcp/servers" : `/mcp/servers?scope=${scope}`,
    );
    return {
      servers: (r?.servers || [])
        .map((server) => ({ ...server, scope: mcpScopeOf(server) }))
        .filter((server) => scope === "all" || server.scope === scope),
      unavailable: r?.unavailable || [],
    };
  }

  function mcpMatches(server, want) {
    const need = server?.need;
    const same = (a, b) =>
      typeof a === "string" &&
      typeof b === "string" &&
      a.toLowerCase() === b.toLowerCase();
    if (want.toolkit) return !!need && same(need.toolkit, want.toolkit);
    if (want.host) return !!need && same(need.host, want.host);
    return true;
  }

  const MCP_CONNECT_HOST_TIMEOUT_MS = 5_000;
  const MCP_CONNECT_REASONS = ["unsupported", "signed_out", "busy", "error"];
  const mcpConnectPending = new Map();
  let mcpConnectSeq = 0;

  function mcpUnavailable(reason) {
    return {
      status: "unavailable",
      reason: MCP_CONNECT_REASONS.includes(reason) ? reason : "error",
    };
  }

  function parseMcpConnectResult(r) {
    if (r?.status === "connected") {
      return {
        status: "connected",
        serverId: typeof r.serverId === "string" ? r.serverId : null,
      };
    }
    if (r?.status === "cancelled") return { status: "cancelled" };
    return mcpUnavailable(r?.reason);
  }

  function askMcpConnect(request) {
    return new Promise((resolve) => {
      if (!port) return resolve(mcpUnavailable("unsupported"));
      const id = `mcp-connect-${mcpConnectSeq++}`;
      const entry = {
        phase: "sent",
        timer: setTimeout(
          () => entry.settle(mcpUnavailable("unsupported")),
          MCP_CONNECT_HOST_TIMEOUT_MS,
        ),
        settle(result) {
          clearTimeout(entry.timer);
          mcpConnectPending.delete(id);
          resolve(result);
        },
      };
      mcpConnectPending.set(id, entry);
      try {
        port.postMessage({ type: "maypop:mcp-connect", id, request });
      } catch (_) {
        entry.settle(mcpUnavailable("error"));
      }
    });
  }

  function routeMcpConnectMessage(msg) {
    const entry = msg.id != null ? mcpConnectPending.get(msg.id) : null;
    if (!entry) return;
    if (msg.type === "maypop:mcp-connect-open") {
      clearTimeout(entry.timer);
      entry.phase = "open";
    } else if (msg.type === "maypop:mcp-connect-result") {
      entry.settle(parseMcpConnectResult(msg.result));
    }
  }

  function settleMcpConnectsOnReinit() {
    for (const entry of [...mcpConnectPending.values()]) {
      entry.settle(mcpUnavailable("error"));
    }
  }

  const mcp = {
    /** Discover available integrations and service kinds needing reconnection. */
    async discover(options) {
      const { servers, unavailable } = await mcpDiscovery(options);
      return {
        available: servers.map((server) => {
          const need = mcpNeedOf(server.need);
          return {
            id: server.id,
            scope: mcpScopeOf(server),
            ...(need ? { need } : {}),
          };
        }),
        unavailable: unavailable.map(({ need, reason }) => ({
          need: mcpNeedOf(need),
          reason,
        })),
      };
    },
    /**
     * The integrations available to this session:
     * [{ id, name, url, account?, need? }]. Empty when
     * none — always feature-detect on this before building
     * integration-backed UI.
     */
    async servers(options) {
      return (await mcpDiscovery(options)).servers;
    },
    /**
     * Invoke one MCP tool and resolve with the raw MCP result
     * ({ content, structuredContent?, isError? }). `args` must match the
     * tool's inputSchema (see tools()).
     */
    async call(serverId, name, args) {
      await readyPromise;
      requireMcp("use this app's integrations");
      return api("POST", "/mcp/tools/call", {
        serverId,
        name,
        arguments: args ?? {},
      });
    },
    async tools(serverIdOrOptions) {
      await readyPromise;
      requireMcp();
      const options =
        typeof serverIdOrOptions === "string"
          ? { serverId: serverIdOrOptions }
          : serverIdOrOptions || {};
      const servers = options.serverId
        ? [{ id: options.serverId }]
        : await mcp.servers({ scope: options.scope });
      const defs = [];
      for (const id of new Set(servers.map((server) => server.id))) {
        const r = await mcpToolsList(id);
        for (const t of r?.tools || []) {
          defs.push({
            name: t.name,
            description: t.description || "",
            parameters: t.inputSchema || { type: "object" },
            execute: (args) => mcp.call(id, t.name, args).then(mcpToolValue),
          });
        }
      }
      return defs;
    },
    async request(options) {
      const want = {
        toolkit:
          typeof options?.toolkit === "string" ? options.toolkit.trim() : "",
        host: typeof options?.host === "string" ? options.host.trim() : "",
      };
      await readyPromise;
      requireMcp("connect your own account");
      const fallback = options?.allowSharedFallback === true;
      const discovery = { scope: fallback ? "all" : "personal" };
      const servers = await mcp.servers(discovery);
      const existing =
        servers.find((s) => s.scope === "personal" && mcpMatches(s, want)) ??
        (fallback ? servers.find((s) => mcpMatches(s, want)) : null);
      if (existing) return { status: "connected", server: existing };
      const request = {};
      if (want.toolkit) request.toolkit = want.toolkit;
      if (want.host) request.host = want.host;
      if (typeof options?.name === "string" && options.name.trim())
        request.name = options.name.trim().slice(0, 80);
      if (typeof options?.reason === "string" && options.reason.trim())
        request.reason = options.reason.trim().slice(0, 240);
      const result = await askMcpConnect(request);
      if (result.status !== "connected") return result;
      const personal = await mcp.servers({ scope: "personal" });
      const server = personal.find((s) =>
        result.serverId ? s.id === result.serverId : mcpMatches(s, want),
      );
      return server ? { status: "connected", server } : mcpUnavailable("error");
    },
  };

