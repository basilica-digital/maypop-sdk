    // ------------------------------------------------------------ p2p (iroh)
    // Real-time peer-to-peer transport for what kv rooms can't do: high-rate
    // packets (action games, live cursors, streams). Peers connect DIRECTLY
    // to each other over iroh (QUIC — relayed via WebSocket in browsers, but
    // end-to-end encrypted); the backend never sees a packet. Its only role
    // is rendezvous: peers announce "I'm available" with their dialable
    // address and poll who else is online (/app-api/multiplayer/*). The
    // ~2.5MB wasm transport loads lazily on the first connect().
    const P2P_ANNOUNCE_INTERVAL = 20_000; // server-side listing TTL is 45s
    const P2P_DISCOVER_INTERVAL = 10_000;

    let irohLoad = null;
    function loadIroh() {
      irohLoad ??= (async () => {
        const mod = await import(`${context.apiBase}/sdk/iroh-v1.js`);
        await mod.default({
          module_or_path: `${context.apiBase}/sdk/iroh-v1_bg.wasm`,
        });
        return mod;
      })();
      return irohLoad;
    }

    async function connect(roomId = "main", opts = {}) {
      await readyPromise;
      // "mesh" (default): one direct connection per peer pair — lowest
      // latency, authentic sender identity, true 1:1 sends; right for a
      // handful of players. "swarm": an iroh-gossip topic — each tab keeps
      // ~5 connections however big the room is and broadcasts are relayed
      // by the swarm; right for whole-group sessions.
      //
      // UNDOCUMENTED for now: swarm mode works end-to-end but the iroh wasm
      // api layer (irpc) currently quantizes both sends and deliveries to
      // ~1/s (wakers don't fire; progress rides a housekeeping tick — the
      // same upstream issue that paces docs content fetches). Do not
      // advertise it in v1.d.ts or the studio guide until that is fixed.
      const topology = opts.topology === "swarm" ? "swarm" : "mesh";
      // Length-capped to match the rendezvous server's validation, so a bad
      // id fails loudly here instead of silently 400ing on every announce.
      const maxLen = topology === "swarm" ? 61 : 64; // "sw-" prefix fits 64
      if (
        typeof roomId !== "string" ||
        !new RegExp(`^[\\w.-]{1,${maxLen}}$`).test(roomId)
      )
        throw err(
          "maypop/bad-room",
          `room ids must match [A-Za-z0-9_.-]{1,${maxLen}}`,
        );

      const subs = new Set(); // peers-change subscribers
      const msgSubs = new Set(); // message subscribers
      let left = false;

      if (previewing) throw noSession();
      if (!can("mp:list"))
        throw err("maypop/forbidden", "missing scope for mp:list");
      // Guests (mp:list only) can dial announced peers but aren't listed
      // themselves.
      const announces = can("mp:join");

      // Swarm and mesh sessions in the "same" room are separate worlds —
      // distinct rendezvous namespaces keep their peer lists from mixing.
      const rvRoom = topology === "swarm" ? `sw-${roomId}` : roomId;
      const iroh = await loadIroh();
      const node =
        topology === "swarm"
          ? await iroh.SwarmNode.spawn()
          : await iroh.MpNode.spawn();
      const myId = node.endpointId();
      let myAddr = null;
      let swarmJoined = false;
      const known = new Set(); // endpointIds already fed to the swarm

      const roster = new Map(); // endpointId -> { memberId, addr } from rendezvous
      const connected = new Set(); // mesh: live connections; swarm: gossip neighbors
      const names = new Map(); // memberId -> roster row (username, avatarUrl)
      let namesCooldown = 0;

      function notify() {
        for (const cb of subs) cb(session);
      }

      // Same best-effort display-name sugar as kv rooms: resolve member ids
      // through the group roster when group:read is granted.
      async function refreshNames() {
        if (Date.now() < namesCooldown) return;
        namesCooldown = Date.now() + 10_000;
        try {
          const { members } = await fetchMembers();
          for (const m of members) names.set(m.id, m);
          notify();
        } catch {
          // no group:read — peers render with username: null
        }
      }

      function computePeers() {
        const peers = [
          {
            id: me.id,
            endpointId: myId,
            username: me.username,
            avatarUrl: me.avatarUrl,
            self: true,
            connected: true,
          },
        ];
        let unknown = false;
        for (const [endpointId, r] of roster) {
          const n = names.get(r.memberId);
          if (!n) unknown = true;
          peers.push({
            id: r.memberId,
            endpointId,
            username: n?.username ?? null,
            avatarUrl: n?.avatarUrl ?? null,
            self: false,
            // Mesh: a live direct connection to that peer. Swarm: reachable
            // through the topic (any neighbor at all means the swarm relays
            // for us — gossip has no per-peer link to report).
            connected:
              topology === "swarm"
                ? connected.size > 0
                : connected.has(endpointId),
          });
        }
        // Mesh only: live connections whose announce expired (peer stopped
        // heartbeating but the pipe is still up) stay visible.
        if (topology === "mesh") {
          for (const endpointId of connected) {
            if (!roster.has(endpointId)) {
              peers.push({
                id: null,
                endpointId,
                username: null,
                avatarUrl: null,
                self: false,
                connected: true,
              });
            }
          }
        }
        peers.sort((a, b) => (a.endpointId < b.endpointId ? -1 : 1));
        if (unknown) refreshNames();
        return peers;
      }

      // Pump the node's single event stream into JS callbacks. The reader is
      // cancelled by leave() — without that, the pending read() would keep
      // the node and the whole session closure alive forever.
      function pumpEvent(value) {
        if (value.type === "peerConnected" || value.type === "neighborUp") {
          connected.add(value.peer);
          notify();
        } else if (
          value.type === "peerDisconnected" ||
          value.type === "neighborDown"
        ) {
          connected.delete(value.peer);
          notify();
        } else if (value.type === "message") {
          let payload = null;
          try {
            payload = JSON.parse(value.payload);
          } catch {
            return; // not from this SDK — ignore
          }
          if (topology === "swarm") {
            // Swarm messages are relayed, so the wire carries an envelope:
            // f = origin endpoint id (sender-claimed — gossip can't attest
            // the author the way a direct connection does), to = optional
            // addressee for send().
            if (!payload || typeof payload !== "object") return;
            if (payload.to && payload.to !== myId) return;
            for (const cb of msgSubs)
              cb({ from: String(payload.f ?? ""), payload: payload.p });
          } else {
            for (const cb of msgSubs) cb({ from: value.from, payload });
          }
        }
        // swarm "lagged" (receiver overran its buffer) needs no handling —
        // messages are best-effort by contract.
      }

      async function announce() {
        if (!announces) return;
        // Re-resolve the address on every heartbeat — the relay path can
        // change mid-session and late joiners dial what we last published.
        try {
          myAddr = await node.dialableAddr();
        } catch {
          // keep publishing the last known address
        }
        await api("POST", "/multiplayer/announce", {
          room: rvRoom,
          endpointId: myId,
          addr: myAddr,
        });
      }

      async function discover() {
        const { peers: found } = await api(
          "GET",
          `/multiplayer/peers?room=${encodeURIComponent(rvRoom)}`,
        );
        const next = new Map();
        for (const p of found) {
          if (p.endpointId === myId) continue;
          next.set(p.endpointId, { memberId: p.memberId, addr: p.addr });
        }
        const changed =
          next.size !== roster.size ||
          [...next.keys()].some((k) => !roster.has(k));
        roster.clear();
        for (const [k, v] of next) roster.set(k, v);
        if (topology === "swarm") {
          // Feed newly-seen peers into the swarm's membership; gossip picks
          // its own ~5 active neighbors from there.
          const fresh = [];
          for (const [endpointId, r] of roster) {
            if (known.has(endpointId)) continue;
            known.add(endpointId);
            try {
              fresh.push(JSON.parse(r.addr));
            } catch {
              // unparsable announce — skip
            }
          }
          if (swarmJoined && fresh.length) {
            node.joinPeers(JSON.stringify(fresh)).catch(() => {});
          }
        } else {
          // Deterministic dialer: the lexicographically smaller endpoint id
          // initiates, so exactly one side dials. Retried every tick until
          // the connection lands (the node dedupes if both dial at once).
          // Non-announcing peers (guests) are invisible to everyone else, so
          // they must always be the dialer regardless of id order.
          for (const [endpointId, r] of roster) {
            if (
              !connected.has(endpointId) &&
              (!announces || myId < endpointId)
            ) {
              node.connect(r.addr).catch(() => {});
            }
          }
        }
        if (changed) notify();
      }

      // Everything between spawn and a working session can throw; shut the
      // node down on the way out or its endpoint would live on for the rest
      // of the page.
      let eventReader = null;
      try {
        myAddr = await node.dialableAddr();
        await announce();
        await discover().catch(() => {});
        if (topology === "swarm") {
          // The topic id is derivable by anyone in this app instance — the
          // swarm's admission control is the rendezvous (scopes), the same
          // as the mesh's.
          const digest = await crypto.subtle.digest(
            "SHA-256",
            new TextEncoder().encode(
              `maypop-mp/${context.appId ?? ""}/${roomId}`,
            ),
          );
          const topicHex = [...new Uint8Array(digest)]
            .map((b) => b.toString(16).padStart(2, "0"))
            .join("");
          const bootstrap = [];
          for (const [endpointId, r] of roster) {
            known.add(endpointId);
            try {
              bootstrap.push(JSON.parse(r.addr));
            } catch {
              // unparsable announce — skip
            }
          }
          await node.join(topicHex, JSON.stringify(bootstrap));
          swarmJoined = true;
        }
        eventReader = node.events().getReader();
      } catch (e) {
        node.close().catch(() => {});
        throw e;
      }
      (async () => {
        try {
          for (;;) {
            const { value, done } = await eventReader.read();
            if (done) break;
            pumpEvent(value);
          }
        } catch {
          // node closed underneath the reader — session is over
        }
      })();
      const announceTimer = setInterval(() => {
        if (!left) announce().catch(() => {});
      }, P2P_ANNOUNCE_INTERVAL);
      const discoverTimer = setInterval(() => {
        if (!left) discover().catch(() => {});
      }, P2P_DISCOVER_INTERVAL);

      function requireLive() {
        if (left) throw err("maypop/left", "this session handle has left");
      }

      async function leave() {
        if (left) return;
        left = true;
        clearInterval(announceTimer);
        clearInterval(discoverTimer);
        removeEventListener("pagehide", onHide);
        subs.clear();
        msgSubs.clear();
        if (announces) {
          await api(
            "DELETE",
            `/multiplayer/announce?room=${encodeURIComponent(rvRoom)}`,
          ).catch(() => {});
        }
        await node.close().catch(() => {});
        // Release the event pump so nothing keeps the wasm node alive.
        eventReader.cancel().catch(() => {});
      }
      // Best-effort goodbye on tab close; the announce TTL is the guarantee
      // when this doesn't get to run.
      const onHide = () => {
        leave().catch(() => {});
      };
      addEventListener("pagehide", onHide);

      const session = {
        id: roomId,
        get me() {
          return myId;
        },
        get peers() {
          return computePeers();
        },
        async send(endpointId, payload) {
          requireLive();
          // Spectators (mp:list without mp:join) may receive live packets but
          // not emit them — else a guest's stream reaches writer peers who
          // persist it, "saving" their edits through the back door.
          requireWrite("mp:join", "play with others");
          if (topology === "swarm") {
            // Gossip has no 1:1 channel: an addressed broadcast rides the
            // topic and everyone else drops it. Fine for turn-taking; not
            // private beyond the room (nothing in a session is).
            if (connected.size === 0)
              throw err("maypop/not-connected", "no connection to that peer");
            await node.broadcast(
              JSON.stringify({ f: myId, to: endpointId, p: payload ?? null }),
            );
            return;
          }
          if (!connected.has(endpointId))
            throw err("maypop/not-connected", "no connection to that peer");
          await node.send(endpointId, JSON.stringify(payload ?? null));
        },
        async broadcast(payload) {
          requireLive();
          // Same spectator gate as send().
          requireWrite("mp:join", "play with others");
          if (topology === "swarm") {
            await node.broadcast(
              JSON.stringify({ f: myId, p: payload ?? null }),
            );
            // Gossip gives no delivery count; report reachable-through-swarm.
            return connected.size > 0 ? roster.size : 0;
          }
          return await node.broadcast(JSON.stringify(payload ?? null));
        },
        onMessage(cb) {
          msgSubs.add(cb);
          return () => msgSubs.delete(cb);
        },
        subscribe(cb) {
          subs.add(cb);
          cb(session);
          return () => subs.delete(cb);
        },
        leave,
      };
      return session;
    }

    return { join, connect };
  })();

