// INTENT(the shell hands mcp-connect to the native view and relays its answers): only the native view has a connect sheet; any other shell refuses at once.

interface ShellPort {
  postMessage(message: unknown): void;
}

interface McpConnectAnswer {
  id: string;
  open?: boolean;
  result?: unknown;
}

interface ShellWindow {
  ReactNativeWebView?: { postMessage(message: string): void };
  __maypopMcpConnectAnswer?: (answer: McpConnectAnswer) => void;
}

function post(port: ShellPort, message: unknown): void {
  try {
    port.postMessage(message);
  } catch {
    return;
  }
}

export function shellConnectsMcp(
  win: ShellWindow,
): (port: ShellPort, msg: { id?: unknown; request?: unknown }) => void {
  const pending = new Map<string, ShellPort>();
  win.__maypopMcpConnectAnswer = (answer) => {
    const port = pending.get(answer?.id);
    if (!port) return;
    if (answer.open) {
      post(port, { type: "maypop:mcp-connect-open", id: answer.id });
      return;
    }
    pending.delete(answer.id);
    post(port, {
      type: "maypop:mcp-connect-result",
      id: answer.id,
      result: answer.result,
    });
  };
  return (port, msg) => {
    if (typeof msg.id !== "string") return;
    const view = win.ReactNativeWebView;
    if (!view) {
      post(port, {
        type: "maypop:mcp-connect-result",
        id: msg.id,
        result: { status: "unavailable", reason: "unsupported" },
      });
      return;
    }
    pending.set(msg.id, port);
    view.postMessage(
      JSON.stringify({ type: "mcp-connect", id: msg.id, request: msg.request }),
    );
  };
}
