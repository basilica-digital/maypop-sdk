// @ts-nocheck -- Part of the shell host script (host.ts), compiled as an isolated browser script.
/** The shell's soft install nudge for the app as a PWA. */
export function offerInstall({ installEl, installBtn, installDismiss }) {
  let deferredInstall = null;
  window.addEventListener("beforeinstallprompt", (e) => {
    e.preventDefault();
    deferredInstall = e;
    if (installEl) installEl.hidden = false;
  });

  if (installBtn) {
    installBtn.addEventListener("click", async () => {
      if (deferredInstall) {
        deferredInstall.prompt();
        await deferredInstall.userChoice.catch(() => {});
        deferredInstall = null;
        if (installEl) installEl.hidden = true;
        return;
      }
      const isIos = /iPhone|iPad|iPod/i.test(navigator.userAgent);
      if (isIos && installEl) {
        installEl.querySelector("[data-ios]")?.removeAttribute("hidden");
      }
    });
  }
  if (installDismiss) {
    installDismiss.addEventListener("click", () => {
      if (installEl) installEl.hidden = true;
    });
  }

  const standalone =
    window.matchMedia("(display-mode: standalone)").matches ||
    window.navigator.standalone === true;
  if (standalone && installEl) installEl.hidden = true;

  return { deferred: () => deferredInstall, standalone };
}
