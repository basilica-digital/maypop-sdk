// INTENT(a share answered after the shell offered the app a new port still reaches the app): only the native view has the app's Maypop link and the Share card, and the shell can offer a new port before the view answers, so an answer goes to the ports of the moment it arrives; any other shell refuses at once.

interface ShareAnswer {
  id: string;
  code?: string;
  error?: string;
}

interface ShellWindow {
  ReactNativeWebView?: { postMessage(message: string): void };
  __maypopShareAnswer?: (answer: ShareAnswer) => void;
}

export function shellShares(
  win: ShellWindow,
  tellApp: (message: unknown) => void,
): (msg: {
  id?: unknown;
  path?: unknown;
  title?: unknown;
  text?: unknown;
  post?: unknown;
}) => void {
  const answer = ({ id, code, error }: ShareAnswer) =>
    tellApp(
      code
        ? { type: "maypop:share-error", id, code, error: error ?? "" }
        : { type: "maypop:share-done", id },
    );
  win.__maypopShareAnswer = answer;
  return ({ id, path, title, text, post }) => {
    if (typeof id !== "string") return;
    const view = win.ReactNativeWebView;
    if (!view) {
      answer({
        id,
        code: "maypop/unsupported",
        error: "sharing is not supported here",
      });
      return;
    }
    view.postMessage(
      JSON.stringify({ type: "share", id, path, title, text, post }),
    );
  };
}
