// @ts-nocheck -- Part of the shell host script (host.ts), compiled as an isolated browser script.
/**
 * The shell's "new version available" banner: polls the app's revision and
 * offers a reload when the published content changes.
 */
export function watchForAppUpdates({
  appPath,
  frame,
  iframeSrcForRevision,
  whenSaved,
}) {
  // Mirrors the group app viewer's "new version available" toast, without
  // Replicache: poll /_maypop/revision for the publication's contentCid and
  // prompt the user to reload when it moves. Same schedule shape as the main
  // SPA's version-check (interval + focus/visibility, snooze on dismiss).

  const UPDATE_CHECK_INTERVAL_MS = 60_000;
  const UPDATE_WAKE_CHECK_GAP_MS = 30_000;

  const updateEl = document.getElementById("update");
  const updateBtn = document.getElementById("update-btn");
  const updateDismiss = document.getElementById("update-dismiss");

  let updateCheckInFlight = false;
  let lastUpdateCheckAt = 0;
  // contentCid the shell is currently serving (first successful poll).
  let committedContentCid = null;
  // Newest contentCid seen that differs from committed; null until a mismatch.
  let latestContentCid = null;
  // contentCid the user dismissed — don't re-prompt for the same one.
  let snoozedContentCid = null;

  function showUpdateBanner() {
    if (latestContentCid !== null && latestContentCid === snoozedContentCid) {
      return;
    }
    if (updateEl) updateEl.hidden = false;
  }

  function dismissUpdateBanner() {
    snoozedContentCid = latestContentCid ?? "unknown";
    if (updateEl) updateEl.hidden = true;
  }

  async function checkForAppUpdate() {
    if (updateCheckInFlight) return;
    updateCheckInFlight = true;
    lastUpdateCheckAt = Date.now();
    try {
      const res = await fetch(appPath("/_maypop/revision"), {
        cache: "no-store",
      });
      if (!res.ok || !res.headers.get("content-type")?.includes("json")) {
        return;
      }
      const data = await res.json();
      const contentCid =
        typeof data.contentCid === "string" ? data.contentCid : null;
      if (!contentCid) return;
      // First successful read establishes the baseline — no prompt.
      if (committedContentCid === null) {
        committedContentCid = contentCid;
        return;
      }
      if (contentCid === committedContentCid) {
        latestContentCid = null;
        if (updateEl) updateEl.hidden = true;
        return;
      }
      latestContentCid = contentCid;
      showUpdateBanner();
    } catch {
      // Offline / fetch failure is never an update signal.
    } finally {
      updateCheckInFlight = false;
    }
  }

  function checkForAppUpdateOnWake() {
    if (Date.now() - lastUpdateCheckAt < UPDATE_WAKE_CHECK_GAP_MS) return;
    void checkForAppUpdate();
  }

  function startUpdateCheck() {
    window.setInterval(
      () => void checkForAppUpdate(),
      UPDATE_CHECK_INTERVAL_MS,
    );
    window.addEventListener("focus", checkForAppUpdateOnWake);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") checkForAppUpdateOnWake();
    });
    // Baseline shortly after boot so a long-lived PWA that resumes mid-session
    // still catches a deploy that landed while it was backgrounded.
    window.setTimeout(() => void checkForAppUpdate(), 5_000);
  }

  function applyUpdate() {
    const cid = latestContentCid;
    if (cid && frame) {
      committedContentCid = cid;
      latestContentCid = null;
      if (updateEl) updateEl.hidden = true;
      frame.src = iframeSrcForRevision(cid);
      return;
    }
    window.location.reload();
  }

  if (updateBtn) {
    updateBtn.addEventListener("click", () => whenSaved(applyUpdate));
  }
  if (updateDismiss) {
    updateDismiss.addEventListener("click", dismissUpdateBanner);
  }

  /** The revision the shell loaded at boot: the baseline the first poll compares with. */
  function loadedRevision(cid) {
    committedContentCid = cid;
  }

  return { startUpdateCheck, loadedRevision, checkForAppUpdate };
}
