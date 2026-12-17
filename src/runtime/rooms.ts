  // ----------------------------------------------------------- multiplayer
  // Ephemeral shared "rooms" — live session state that exists ONLY in the
  // participants' browsers. A room is an iroh-docs replica (in memory)
  // synced peer-to-peer over an iroh-gossip swarm: writes reach live peers
  // at p2p latency (tens of ms), late joiners pull the current state from
  // whoever is already there, and when the last participant closes their
  // tab the room's state ceases to exist ANYWHERE. The backend's only jobs
  // are rendezvous (who is dialable right now) and handing out the room's
  // namespace key — it never sees session state. Anything worth keeping
  // after the party must be written to maypop.kv.
  //
  // Presence is the rendezvous roster (server-side 45s announce TTL), so it
  // never depends on peers' clocks; state values ride the doc. Read-only
  // viewers (mp:list without mp:join) spectate: they sync the doc read-only,
  // aren't listed in peers, and their writes throw maypop/read-only.
  const multiplayer = (() => {
    const PRESENCE_TIMEOUT = 45_000; // matches the rendezvous announce TTL
    // Coalesce rapid setState/setMyState writes. Deliberately coarse: every
    // doc write is a distinct blob whose CONTENT peers fetch individually
    // (~1/s sustained under load, measured), so a fast stream of writes
    // queues up far beyond the presented state and takes ages to converge.
    // An isolated write still sends immediately (trailing-edge throttle);
    // this only caps bursts. Continuous streams (cursors, drags) belong on
    // multiplayer.connect(), not room state.
    const WRITE_THROTTLE = 250;

    // Trailing-edge throttle: the LATEST value always lands, at most one
    // write per `ms` — rapid calls (drags, sliders) cost one doc write.
    function throttled(ms, write) {
      let timer = null;
      let last = 0;
      let queued = null;
      const fn = (value) => {
        queued = value;
        if (timer) return;
        const wait = Math.max(0, last + ms - Date.now());
        timer = setTimeout(() => {
          timer = null;
          last = Date.now();
          write(queued);
        }, wait);
      };
      fn.cancel = () => clearTimeout(timer);
      return fn;
    }

    async function join(roomId = "main", opts = {}) {
      await readyPromise;
      if (typeof roomId !== "string" || !/^[\w.-]{1,60}$/.test(roomId))
        throw err(
          "maypop/bad-room",
          "room ids must match [A-Za-z0-9_.-]{1,60}",
        );
      const presenceTimeout = Math.min(
        opts.presenceTimeoutMs ?? PRESENCE_TIMEOUT,
        PRESENCE_TIMEOUT,
      );

      const subs = new Set();
      const names = new Map(); // peer id -> roster row (username, avatarUrl)
      let namesCooldown = 0;
      let left = false;
      let myValue = null; // my published per-peer state (always shown for self)
      let sharedLocal = null; // local echo of setState until the doc write lands
      let sharedLocalSet = false;

      if (previewing) throw noSession();
      if (!can("mp:list"))
        throw err("maypop/forbidden", "missing scope for mp:list");
      const writable = () => can("mp:join");

      // Rooms and connect() sessions share the rendezvous but must not mix
      // peers, so doc rooms announce under a distinct name.
      const rvRoom = `doc-${roomId}`;
      const STATE_KEY = "state";
      const myKey = `peer/${me.id}`;

      // Fetch the namespace key BEFORE announcing: the server rotates the
      // key of a room that has been empty past its TTL, so the first joiner
      // of a fresh party starts a fresh namespace.
      const key = await api(
        "GET",
        `/multiplayer/room-key?room=${encodeURIComponent(rvRoom)}`,
      );
      const iroh = await loadIroh();
      const node = await iroh.RoomNode.spawn();
      const myEndpointId = node.endpointId();
      let myAddr = null;

      let roster = new Map(); // endpointId -> rendezvous row (memberId, addr, updatedAt)
      const known = new Set(); // endpointIds already handed to the doc engine
      let doc = new Map(); // doc key -> { raw, value } (latest per key)
      let sharedStamp = 0; // when setState last ran (bounds the local echo)

      function notify() {
        for (const cb of subs) cb(room);
      }

      // Display names are best-effort sugar: resolve peer ids through the
      // group roster when group:read is granted. Anonymous guests have no
      // roster row and stay nameless.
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

      async function announce() {
        if (!writable()) return;
        // Re-resolve the address on every heartbeat — the relay path can
        // change mid-session and late joiners dial what we last published.
        try {
          myAddr = await node.dialableAddr();
        } catch {
          // keep publishing the last known address
        }
        await api("POST", "/multiplayer/announce", {
          room: rvRoom,
          endpointId: myEndpointId,
          addr: myAddr,
        });
      }

      async function discover() {
        const { peers: found } = await api(
          "GET",
          `/multiplayer/peers?room=${encodeURIComponent(rvRoom)}`,
        );
        const next = new Map();
        const freshAddrs = [];
        for (const p of found) {
          if (p.endpointId === myEndpointId) continue;
          if (Date.now() - Date.parse(p.updatedAt) > presenceTimeout) continue;
          next.set(p.endpointId, p);
          if (!known.has(p.endpointId)) {
            known.add(p.endpointId);
            try {
              freshAddrs.push(JSON.parse(p.addr));
            } catch {
              // unparsable announce — skip
            }
          }
        }
        const changed =
          next.size !== roster.size ||
          [...next.keys()].some((k) => !roster.has(k));
        roster = next;
        if (freshAddrs.length)
          node.addPeers(JSON.stringify(freshAddrs)).catch(() => {});
        if (changed) notify();
      }

      // Everything between spawn and a working session can throw (offline,
      // revoked token, relay trouble); shut the node down on the way out or
      // its endpoint/router tasks would live for the rest of the page.
      let eventReader = null;
      try {
        myAddr = await node.dialableAddr();
        await announce();
        await discover().catch(() => {});
        const bootstrap = JSON.stringify(
          [...roster.values()].flatMap((p) => {
            try {
              return [JSON.parse(p.addr)];
            } catch {
              return [];
            }
          }),
        );
        if (writable() && key.namespaceSecret) {
          await node.joinWrite(key.namespaceSecret, bootstrap);
        } else {
          await node.joinRead(key.namespaceId, bootstrap);
        }
        eventReader = (await node.events()).getReader();
      } catch (e) {
        node.close().catch(() => {});
        throw e;
      }

      // Re-read the doc on any engine event, coalesced — rooms are a
      // handful of keys, so a full re-read is cheaper than tracking deltas.
      let refreshQueued = false;
      function refreshEntries() {
        if (refreshQueued || left) return;
        refreshQueued = true;
        setTimeout(async () => {
          refreshQueued = false;
          if (left) return;
          try {
            const list = JSON.parse(await node.entries());
            doc = new Map(
              list.map((e) => {
                let value = null;
                try {
                  value = JSON.parse(e.value);
                } catch {
                  // not from this SDK — surface as null
                }
                return [e.key, { raw: e.value, value }];
              }),
            );
            // Our optimistic setState echo lifts once the doc holds the
            // CURRENT local value (comparing against the latest sharedLocal
            // avoids reverting to an older write while a rapid follow-up is
            // still queued in the throttle), or after a grace period when
            // the write never echoed (failed, or superseded remotely).
            if (sharedLocalSet) {
              const entry = doc.get(STATE_KEY);
              const echoed =
                entry && entry.raw === JSON.stringify(sharedLocal ?? null);
              if (echoed || Date.now() - sharedStamp > 3_000)
                sharedLocalSet = false;
            }
            notify();
          } catch {
            // node closed mid-read — the session is over
          }
        }, 30);
      }

      (async () => {
        try {
          for (;;) {
            const { value, done } = await eventReader.read();
            if (done) break;
            // A new gossip neighbor often means a peer we haven't seen in
            // the rendezvous yet — refresh the roster promptly.
            if (value.type === "neighborUp") discover().catch(() => {});
            refreshEntries();
          }
        } catch {
          // node closed underneath the reader — session is over
        }
      })();
      refreshEntries();

      const announceTimer = setInterval(() => {
        if (!left) announce().catch(() => {});
      }, P2P_ANNOUNCE_INTERVAL);
      const discoverTimer = setInterval(() => {
        if (!left) discover().catch(() => {});
      }, P2P_DISCOVER_INTERVAL);

      const writeShared = throttled(WRITE_THROTTLE, (v) => {
        node.set(STATE_KEY, JSON.stringify(v ?? null)).catch(() => {});
      });
      const writeMine = throttled(WRITE_THROTTLE, (v) => {
        node.set(myKey, JSON.stringify(v ?? null)).catch(() => {});
      });

      function requireLiveWriter() {
        if (left) throw err("maypop/left", "this room handle has left");
        requireWrite("mp:join", "play with others");
      }

      function computePeers() {
        const byId = new Map();
        if (writable()) {
          byId.set(me.id, {
            id: me.id,
            username: me.username,
            avatarUrl: me.avatarUrl,
            state: myValue,
            updatedAt: new Date().toISOString(),
            self: true,
          });
        }
        let unknown = false;
        for (const p of roster.values()) {
          // Two tabs of the same person are one peer, matching the doc's
          // one peer/{id} key per person.
          if (byId.has(p.memberId)) continue;
          const n = names.get(p.memberId);
          if (!n) unknown = true;
          byId.set(p.memberId, {
            id: p.memberId,
            username: n?.username ?? null,
            avatarUrl: n?.avatarUrl ?? null,
            state: doc.get(`peer/${p.memberId}`)?.value ?? null,
            updatedAt: p.updatedAt,
            self: false,
          });
        }
        const peers = [...byId.values()];
        peers.sort((a, b) => (a.id < b.id ? -1 : 1));
        if (unknown) refreshNames();
        return peers;
      }

      async function leave() {
        if (left) return;
        left = true;
        clearInterval(announceTimer);
        clearInterval(discoverTimer);
        writeShared.cancel();
        writeMine.cancel();
        removeEventListener("pagehide", onHide);
        subs.clear();
        if (writable()) {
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

      const room = {
        id: roomId,
        get me() {
          return me.id;
        },
        get peers() {
          return computePeers();
        },
        get state() {
          if (sharedLocalSet) return sharedLocal;
          return doc.get(STATE_KEY)?.value ?? null;
        },
        setState(value) {
          requireLiveWriter();
          sharedLocal = value;
          sharedLocalSet = true;
          sharedStamp = Date.now();
          notify();
          writeShared(value);
        },
        setMyState(value) {
          requireLiveWriter();
          myValue = value;
          notify();
          writeMine(value);
        },
        subscribe(cb) {
          subs.add(cb);
          cb(room);
          return () => subs.delete(cb);
        },
        leave,
      };
      return room;
    }

