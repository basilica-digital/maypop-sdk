type AppWrites =
  | { status: "no-sdk" }
  | { status: "unreported"; openedOffline: boolean }
  | { status: "pending" }
  | { status: "synced" };

// INTENT(a new version waits until the app's writes are uploaded): moving the app to a new version replaces its document.
export function updateGate(isOffline: () => boolean) {
  let writes: AppWrites = { status: "no-sdk" };
  const waiting = new Set<() => void>();

  function held(): boolean {
    switch (writes.status) {
      case "no-sdk":
        return false;
      case "unreported":
        return writes.openedOffline;
      case "pending":
        return true;
      case "synced":
        return isOffline();
    }
  }

  function release() {
    for (const apply of waiting) {
      if (held()) return;
      waiting.delete(apply);
      apply();
    }
  }

  function documentOpened() {
    writes = { status: "unreported", openedOffline: isOffline() };
    release();
  }

  return {
    release,
    documentOpened,
    sdkReady() {
      if (writes.status === "no-sdk") documentOpened();
    },
    reported(status: unknown) {
      switch (status) {
        case "pending":
        case "syncing":
          writes = { status: "pending" };
          break;
        case "synced":
        case "refused":
        case "denied":
          writes = { status: "synced" };
          break;
        default:
          return;
      }
      release();
    },
    whenSaved(apply: () => void) {
      waiting.add(apply);
      release();
    },
  };
}
