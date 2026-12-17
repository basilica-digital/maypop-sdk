// #region capability:members

/**
 * Someone who can reach this app, as the app is allowed to see them — same
 * PSEUDONYMOUS identity rules as {@link MaypopUser}. Their `id` matches what
 * `maypop.user.id` returns for that person in THIS app, so you can correlate
 * people with KV entry authors; it is never their real Maypop id and differs
 * across apps.
 */
interface MaypopMember {
  /** Pseudonymous, app-scoped id. Matches `maypop.user.id` for that person. */
  id: string;
  /** Display name. */
  username: string;
  /**
   * What they may do with the app: `"admin"`, `"editor"`, `"writer"`, or
   * `"reader"`. The app's author is always `"admin"`; anyone else has the
   * strongest role their groups or a direct share grant them (only a direct
   * share can grant `"admin"`). Treat it as a
   * hint for labels and optional UI, never as your own permission check — the
   * server decides what a caller may actually do.
   */
  role: string;
  /** Avatar URL, or null if none. */
  avatarUrl: string | null;
  /**
   * Whether they have a live session for this app right now (their token
   * refreshed within the last few minutes). Use it for presence/online
   * indicators; it is a recent-activity heuristic, not a realtime socket.
   */
  connected: boolean;
}

/** The result of {@link Maypop.members}. */
interface MaypopMemberList {
  /**
   * Everyone who can reach this app, including the current viewer. Ordered by
   * username, so rendering it directly is stable across calls.
   */
  members: MaypopMember[];
  /**
   * Count of *other* live anonymous share-link viewers. They have no account,
   * so they never appear in `members` — render them as "+3 viewing" rather
   * than as people. A signed-out viewer sees themselves in `members` as
   * `role: "reader"` and is not counted here.
   */
  guestCount: number;
}

// #endregion capability:members

// #region capability:apps

/**
 * Switch the viewer to another app.
 *
 * This does not enumerate anything: there is no roster of "apps near you", and
 * nothing here tells you which apps exist. You supply an app id you already
 * know — one you shipped with, one a person pasted in, or one taken from a
 * public app's share URL — and the host decides whether it can honour it.
 *
 * Opening is a HOST action: it navigates the page around your iframe, so it
 * only works where the host renders a surface it can switch within. Trigger it
 * from an explicit user action; the host is free to refuse anything else.
 */
interface MaypopApps {
  /**
   * Ask the host to switch to the app with this id. Resolves once the host has
   * accepted; rejects with `maypop/app-not-found` when it can't reach that app
   * from here, or `maypop/unsupported` when it can't switch apps at all (a
   * share-link page, for instance, shows one app and nothing else). Always
   * catch and degrade — treat a working switch as a bonus, never a given.
   *
   * ```js
   * try {
   *   await maypop.apps.open(pastedAppId);
   * } catch {
   *   showLinkInstead(pastedAppId);
   * }
   * ```
   */
  open(id: string): Promise<void>;
}

// #endregion capability:apps

// #region capability:multiplayer

/**
 * One person currently in a multiplayer room, as seen via {@link MaypopRoom.peers}.
 */
interface MaypopRoomPeer {
  /**
   * Pseudonymous, app-scoped viewer id — matches `maypop.user.id` for that
   * person and the `author` of their kv writes.
   */
  id: string;
  /**
   * Display name from the app's roster, or null when it can't be resolved
   * (anonymous share-link guests, or no `group:read` scope).
   */
  username: string | null;
  /** Avatar URL from the roster, or null. */
  avatarUrl: string | null;
  /** This peer's own state — the last value they passed to `setMyState`, or null. */
  state: unknown;
  /**
   * ISO-8601 time of their last presence heartbeat (server clock). On the
   * current viewer's own row this is simply the time of the read.
   */
  updatedAt: string;
  /** True on the current viewer's own row. */
  self: boolean;
}

/**
 * A live multiplayer room, returned by {@link MaypopMultiplayer.join}.
 *
 * Two kinds of state, with different conflict rules:
 * - **Shared state** (`state` / `setState`) — ONE value for the whole room,
 *   replaced wholesale, last-write-wins. Concurrent writers clobber each
 *   other, so keep one natural writer at a time (e.g. whoever's turn it is),
 *   or store per-person data in per-peer state instead.
 * - **Per-peer state** (`setMyState`, read from `peers[i].state`) — each peer
 *   owns their own value, so there are NO write conflicts. Ideal for ready
 *   flags, selections, answers, hands, scores, coarse cursors.
 *
 * Both apply locally at once and sync peer-to-peer: a DISCRETE state change
 * (a move, a vote, a claim) reaches live peers in well under a second.
 * Rapid writes are coalesced (the latest value wins, intermediate values
 * may be skipped), and sustained rewriting of the same key delivers to
 * peers at a much lower rate than it is written — rooms are for state that
 * changes at human cadence, NOT for continuous streams. A cursor position,
 * drag, slider, or anything updated many times per second belongs on
 * {@link MaypopMultiplayer.connect} instead. Values must be
 * JSON-serializable and small — this is shared session state, not a data
 * store.
 */
interface MaypopRoom {
  /** The room id passed to `join`. */
  readonly id: string;
  /** The current viewer's peer id (=== `maypop.user.id`). */
  readonly me: string;
  /**
   * Everyone currently present (heartbeat within the presence timeout),
   * including the current viewer, sorted by id. Read-only spectators are
   * never listed.
   */
  readonly peers: MaypopRoomPeer[];
  /** The room's shared state, or null until someone calls `setState`. */
  readonly state: unknown;
  /**
   * Replace the room's shared state. Applies locally at once; throws
   * `maypop/read-only` for a read-only viewer and `maypop/left` after
   * `leave()`.
   */
  setState(value: unknown): void;
  /** Publish the current viewer's per-peer state. Same rules as `setState`. */
  setMyState(value: unknown): void;
  /**
   * Subscribe to every room change — peers joining/leaving/timing out, shared
   * or per-peer state. Fires immediately with the current snapshot, then on
   * each change. Returns an unsubscribe function.
   *
   * ```js
   * const off = room.subscribe((r) => render(r.peers, r.state));
   * ```
   */
  subscribe(cb: (room: MaypopRoom) => void): () => void;
  /**
   * Leave the room: stop heartbeating, disappear from `peers`, and drop
   * this browser's replica of the state. When the last participant leaves,
   * the room's state is gone everywhere. Call this when the session UI
   * closes; a closed tab that never gets to call it is covered by the
   * presence timeout instead.
   */
  leave(): Promise<void>;
}

/**
 * Ephemeral multiplayer rooms — live session state that exists only in the
 * participants' browsers. A room syncs peer-to-peer (end-to-end encrypted;
 * the backend only introduces peers), so writes reach everyone at p2p
 * latency — tens of milliseconds — and a late joiner pulls the current
 * state from whoever is already there.
 *
 * Good for: presence ("who's here"), lobbies, games (turn-based and
 * fast-moving), polls and votes, shared boards. For raw per-frame packet
 * streams (action-game inputs, live cursors), use `connect()` instead —
 * rooms sync STATE, sessions stream MESSAGES.
 *
 * FIRST CHECK whether the feature needs a room at all: `maypop.kv` is
 * already live-synced — every member's `kv.subscribe` callbacks fire when
 * anyone writes, and the data persists. A shared list, board, scoreboard,
 * or settings that "updates for everyone" is plain `kv`, not multiplayer.
 * Reach for a room only for what kv alone can't express: who is present
 * RIGHT NOW, per-player session state, and session lifecycle.
 *
 * Lifecycle: presence is heartbeat-based — a peer that closes the tab or
 * crashes drops out of `peers` after `presenceTimeoutMs` (default and
 * maximum 45s). Rooms are EPHEMERAL in the strongest sense: state lives
 * only in the open tabs of the people in the room, and when the last one
 * leaves the party is over — the state is gone everywhere. Anything worth
 * keeping after the session must also be written to plain `maypop.kv`.
 *
 * Read-only viewers join as spectators: they see `state` and `peers` but
 * don't appear in `peers`, and their `setState`/`setMyState` throws
 * `maypop/read-only`.
 *
 * In the studio the room is real like everything else — you are simply the
 * only person in it until someone else opens the app. The p2p engine (~1MB
 * compressed wasm) loads lazily on the first join.
 *
 * Design for solo play: keep game SEATS in the shared state and let peers
 * claim them, rather than equating `peers` with the player list. One person
 * can then claim several seats to test alone (there is exactly one peer while
 * they are the only person in the app), an empty seat can be filled by a bot, and the game survives a
 * peer disconnecting. Bots should be scripted logic by default; an AI
 * opponent (`maypop.ai`) spends the user's metered AI allowance, so only add
 * one when gameplay truly needs language/creativity, behind an explicit
 * user action — never as an automatic per-turn call.
 */
interface MaypopMultiplayer {
  /**
   * Join (or implicitly create) a room. With no `roomId` everyone in the
   * group lands in the same single default session ("main") — the right
   * shape for most apps, no lobby or room-code UI needed. Pass explicit ids
   * (`[A-Za-z0-9_.-]+`) only when the app needs parallel sessions, e.g.
   * several matches running at once.
   *
   * ```js
   * await maypop.ready();
   * const room = await maypop.multiplayer.join();
   * room.subscribe((r) => render(r.peers, r.state));
   * room.setMyState({ ready: true });
   * ```
   */
  join(
    roomId?: string,
    opts?: {
      /**
       * Silent peers drop out of `peers` after this. Default 45_000, which
       * is also the maximum (the rendezvous prunes announces at 45s).
       */
      presenceTimeoutMs?: number;
    },
  ): Promise<MaypopRoom>;
  /**
   * Open a peer-to-peer session (iroh transport). Unlike `join` — whose
   * state syncs through the backend — packets here travel DIRECTLY between
   * peers over an end-to-end-encrypted QUIC connection; the backend is only
   * the rendezvous where peers find each other. Reach for this for what
   * rooms can't do: high-rate, low-latency packets (action games, live
   * cursors, streams of ephemeral events).
   *
   * There is no shared state and nothing persists: messages reach the peers
   * connected at that moment, and a peer that reloads reappears with a NEW
   * `endpointId`. Keep durable data in `maypop.kv`; pair with `join()` when
   * the app also wants synced session state.
   *
   * The transport (~2.5MB of wasm) loads lazily on the first call. Peers
   * discover each other within ~10s of connecting.
   *
   * ```js
   * await maypop.ready();
   * const session = await maypop.multiplayer.connect();
   * session.subscribe((s) => renderPeers(s.peers));
   * session.onMessage(({ from, payload }) => apply(payload));
   * session.broadcast({ kind: "cursor", x, y });
   * ```
   */
  connect(roomId?: string): Promise<MaypopP2pSession>;
}

/**
 * One peer in a p2p session, as seen via {@link MaypopP2pSession.peers}.
 */
interface MaypopP2pPeer {
  /**
   * Pseudonymous, app-scoped viewer id — matches `maypop.user.id` for that
   * person. Null for a connected peer whose rendezvous listing has lapsed.
   * NOT unique across tabs: the same person in two tabs is two peers with
   * the same `id` and different `endpointId`s.
   */
  id: string | null;
  /** Transport address — the identity messages come `from` and `send` targets. */
  endpointId: string;
  /** Display name from the app's roster, or null when it can't be resolved. */
  username: string | null;
  /** Avatar URL from the roster, or null. */
  avatarUrl: string | null;
  /** True on the current viewer's own row. */
  self: boolean;
  /** Whether a live p2p connection to this peer is up (always true for self). */
  connected: boolean;
}

/**
 * A live p2p session, returned by {@link MaypopMultiplayer.connect}.
 *
 * Message payloads must be JSON-serializable and at most ~1MB. Messages
 * arrive whole or not at all, but are best-effort: ordering between
 * messages is not guaranteed (sequence-number payloads if it matters), and
 * they only reach peers whose `connected` is true at that moment — there is
 * no queueing for absent peers and no history for late joiners.
 */
interface MaypopP2pSession {
  /** The room id passed to `connect`. */
  readonly id: string;
  /** The current viewer's own `endpointId`. */
  readonly me: string;
  /**
   * Everyone announced in the room right now (including the current viewer),
   * sorted by `endpointId`. Presence lags reality by up to ~10s in each
   * direction (rendezvous poll / announce TTL); `connected` flips as actual
   * p2p connections come and go.
   */
  readonly peers: MaypopP2pPeer[];
  /**
   * Send one message to one peer. Throws `maypop/not-connected` when no live
   * connection to that `endpointId` exists.
   */
  send(endpointId: string, payload: unknown): Promise<void>;
  /**
   * Send one message to every connected peer; resolves to how many peers it
   * was written to (best-effort — not confirmation they received it).
   */
  broadcast(payload: unknown): Promise<number>;
  /**
   * Subscribe to incoming messages. `from` is the sender's `endpointId`.
   * Returns an unsubscribe function.
   */
  onMessage(cb: (msg: { from: string; payload: unknown }) => void): () => void;
  /**
   * Subscribe to peer-list changes (announces, connects, disconnects). Fires
   * immediately with the current snapshot. Returns an unsubscribe function.
   */
  subscribe(cb: (session: MaypopP2pSession) => void): () => void;
  /**
   * Withdraw from the rendezvous and close every connection. Call when the
   * session UI closes; a closed tab that never gets to call it drops off
   * peers' lists when its announce expires (~45s).
   */
  leave(): Promise<void>;
}

// #endregion capability:multiplayer

