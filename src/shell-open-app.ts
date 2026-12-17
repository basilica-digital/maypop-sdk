/**
 * `maypop.apps.open()` through the shell.
 *
 * Inside the native app view the view decides: it knows what the viewer can
 * reach and moves its screen to the target. The shell hands it the request
 * and gives the app the view's answer, which the view injects by calling
 * `window.__maypopOpenAppAnswer`. Anywhere else the shell runs (a browser
 * tab on the app's address) nothing can open another app, so it refuses at
 * once rather than leave the app to wait out its timeout.
 */

interface ShellPort {
  postMessage(message: unknown): void;
}

interface ShellWindow {
  ReactNativeWebView?: { postMessage(message: string): void };
  __maypopOpenAppAnswer?: (answer: OpenAppAnswer) => void;
}

/** The view's answer to one request: no `code` means it opened. */
interface OpenAppAnswer {
  id: string;
  code?: string;
  error?: string;
}

function reply(port: ShellPort, answer: OpenAppAnswer): void {
  try {
    port.postMessage(
      answer.code
        ? {
            type: "maypop:open-app-error",
            id: answer.id,
            code: answer.code,
            error: answer.error ?? "",
          }
        : { type: "maypop:open-app-done", id: answer.id },
    );
  } catch {
    // The app's port closed: it reloaded or went away.
  }
}

/** Serves `maypop:open-app` messages from the app's port. */
export function shellOpensApps(
  win: ShellWindow,
): (port: ShellPort, msg: { id?: unknown; app?: unknown }) => void {
  const pending = new Map<string, ShellPort>();
  win.__maypopOpenAppAnswer = (answer) => {
    const port = pending.get(answer?.id);
    if (!port) return;
    pending.delete(answer.id);
    reply(port, answer);
  };
  return (port, msg) => {
    const id = typeof msg.id === "string" ? msg.id : "";
    const view = win.ReactNativeWebView;
    if (!view) {
      reply(port, {
        id,
        code: "maypop/unsupported",
        error: "opening apps is not supported here",
      });
      return;
    }
    pending.set(id, port);
    const app = typeof msg.app === "string" ? msg.app : "";
    view.postMessage(JSON.stringify({ type: "open-app", id, app }));
  };
}
