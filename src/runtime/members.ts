  // The app's roster, shared by maypop.members(), the deprecated
  // maypop.group.members(), and the multiplayer name lookup. The app's
  // audience: its author, the members of groups it is shared with, and people
  // it is shared with directly.
  async function fetchMembers() {
    await readyPromise;
    return api("GET", "/members");
  }

  // DEPRECATED, and inert: maypop.group.info() does not describe a real
  // group. A group is launch context, not something an app is "in", so leaking
  // its name and image into every app was giving apps an identity that isn't
  // theirs. Kept callable (published bundles still call it) but answered
  // locally with a neutral placeholder — no round-trip, nothing group-derived.
  // Removed from v1.d.ts so new apps never learn it.
  async function fetchGroupInfo() {
    await readyPromise;
    return { name: "Group", description: null, avatarUrl: null };
  }

  // maypop.group.openSettings(tab?) — HOST action: open the manage-group
  // modal on an optional tab. Same port/timeout pattern as apps.open().
  const OPEN_GROUP_SETTINGS_TIMEOUT_MS = 10_000;
  const GROUP_SETTINGS_TABS = {
    details: true,
    members: true,
    settings: true,
    analytics: true,
    advanced: true,
  };

  async function openGroupSettings(tab) {
    await readyPromise;
    let section = "details";
    if (tab != null && tab !== "") {
      if (typeof tab !== "string" || !GROUP_SETTINGS_TABS[tab]) {
        throw err(
          "maypop/invalid-tab",
          'openSettings tab must be "details", "members", "settings", "analytics", or "advanced"',
        );
      }
      section = tab;
    }
    if (!port && standalone.status === "active") {
      throw err(
        "maypop/unsupported",
        "opening group settings is not supported",
      );
    }
    return new Promise((resolve, reject) => {
      if (!port)
        return reject(
          previewing ? noSession() : err("maypop/error", "no host channel"),
        );
      const reqId = `settings-${aiSeq++}`;
      const timer = setTimeout(() => {
        aiPending.delete(reqId);
        reject(
          err(
            "maypop/unsupported",
            "the host did not respond — opening group settings is not supported here",
          ),
        );
      }, OPEN_GROUP_SETTINGS_TIMEOUT_MS);
      aiPending.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        mode: "open-group-settings",
      });
      try {
        port.postMessage({
          type: "maypop:open-group-settings",
          id: reqId,
          tab: section,
        });
      } catch (e) {
        clearTimeout(timer);
        aiPending.delete(reqId);
        reject(err("maypop/error", `failed to reach host: ${e?.message || e}`));
      }
    });
  }

  // The host's rule for a deep path (`isValidLaunchPath` in the Maypop
  // frontend, `valid_app_path` in the backend): site-relative, not readable as
  // a scheme, host or protocol-relative URL, no control characters, at most
  // 512 code points. Checked here too so `link.to()` never hands out a link
  // the host would open at the app's first screen.
  function isLaunchPath(p) {
    if (typeof p !== "string" || !p.startsWith("/")) return false;
    const chars = [...p];
    if (chars.length < 2 || chars.length > 512) return false;
    if (chars[1] === "/" || p.includes("\\")) return false;
    return !chars.some((c) => {
      const n = c.codePointAt(0);
      return n <= 0x1f || (n >= 0x7f && n <= 0x9f);
    });
  }

  // INTENT(a share carries its title and text to the host): the host builds the link and opens its Share card.
  const SHARE_TIMEOUT_MS = 10_000;

  function sharePostText(raw, field, maxChars) {
    if (raw === undefined || raw === null) return undefined;
    if (typeof raw !== "string")
      throw err("maypop/invalid-post", `share: post.${field} must be a string`);
    const text = raw.trim();
    if (text.includes("\0"))
      throw err(
        "maypop/invalid-post",
        `share: post.${field} cannot hold a NUL character`,
      );
    if ([...text].length > maxChars)
      throw err(
        "maypop/invalid-post",
        `share: post.${field} is at most ${maxChars} characters`,
      );
    return text || undefined;
  }

  function sharePost(raw) {
    if (raw === undefined) return undefined;
    if (raw === null || typeof raw !== "object" || Array.isArray(raw))
      throw err(
        "maypop/invalid-post",
        "share: post must be an object like { title, caption, blocks }",
      );
    const { title: rawTitle, caption: rawCaption, blocks, ...rest } = raw;
    const [unknown] = Object.keys(rest);
    if (unknown !== undefined)
      throw err(
        "maypop/invalid-post",
        `share: post has an unknown field "${unknown}"`,
      );
    const title = sharePostText(rawTitle, "title", 120);
    if (!title) throw err("maypop/invalid-post", "share: post needs a title");
    const caption = sharePostText(rawCaption, "caption", 500);
    return {
      title,
      ...(caption && { caption }),
      ...(blocks !== undefined && { blocks }),
    };
  }

  async function share(opts = {}) {
    await readyPromise;
    const path = opts?.path === undefined ? "/" : opts.path;
    if (
      opts === null ||
      typeof opts !== "object" ||
      (path !== "/" && !isLaunchPath(path))
    ) {
      throw err(
        "maypop/invalid-path",
        'share: path must be a site-relative string like "/item/42", or omitted for the main screen',
      );
    }
    const title =
      typeof opts.title === "string" && opts.title.trim()
        ? opts.title.trim()
        : undefined;
    const text =
      typeof opts.text === "string" && opts.text.trim()
        ? opts.text.trim()
        : undefined;
    const post = sharePost(opts.post);
    if (!port && standalone.status === "active") {
      const url = surfaceUrl(
        `${hasWebOrigin() ? location.origin : ""}${appMount()}/${path === "/" ? "" : `#${path}`}`,
      );
      const shareData = {
        ...(title && { title }),
        ...(text && { text }),
        url,
      };
      if (
        typeof navigator !== "undefined" &&
        typeof navigator?.share === "function"
      ) {
        try {
          await navigator.share(shareData);
          return;
        } catch (e) {
          if (e?.name === "AbortError") return;
        }
      }
      if (typeof navigator?.clipboard?.writeText === "function") {
        try {
          await navigator.clipboard.writeText(url);
          return;
        } catch (e) {
          throw err("maypop/error", e?.message || "could not copy share link");
        }
      }
      throw err("maypop/unsupported", "sharing is not supported here");
    }
    return new Promise((resolve, reject) => {
      if (!port)
        return reject(
          previewing ? noSession() : err("maypop/error", "no host channel"),
        );
      const reqId = `share-${aiSeq++}`;
      const timer = setTimeout(() => {
        aiPending.delete(reqId);
        reject(
          err(
            "maypop/unsupported",
            "the host did not respond — sharing is not supported here",
          ),
        );
      }, SHARE_TIMEOUT_MS);
      aiPending.set(reqId, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
        mode: "share",
      });
      try {
        port.postMessage({
          type: "maypop:share",
          id: reqId,
          path,
          title,
          text,
          post,
        });
      } catch (e) {
        clearTimeout(timer);
        aiPending.delete(reqId);
        reject(err("maypop/error", `failed to reach host: ${e?.message || e}`));
      }
    });
  }

