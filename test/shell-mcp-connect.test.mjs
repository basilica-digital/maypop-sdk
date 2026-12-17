import assert from "node:assert/strict";
import { test } from "node:test";

import { shellConnectsMcp } from "../src/shell-mcp-connect.ts";

const port = () => {
  const sent = [];
  return { sent, postMessage: (m) => sent.push(m) };
};

test("the shell hands mcp-connect to the native view and relays its answers", () => {
  const toView = [];
  const win = { ReactNativeWebView: { postMessage: (m) => toView.push(m) } };
  const connect = shellConnectsMcp(win);
  const app = port();

  connect(app, { id: "mcp-connect-0", request: { toolkit: "gmail" } });
  assert.deepEqual(JSON.parse(toView[0]), {
    type: "mcp-connect",
    id: "mcp-connect-0",
    request: { toolkit: "gmail" },
  });
  assert.deepEqual(app.sent, []);
  win.__maypopMcpConnectAnswer({ id: "mcp-connect-0", open: true });
  win.__maypopMcpConnectAnswer({
    id: "mcp-connect-0",
    result: { status: "connected", serverId: "mine" },
  });
  assert.deepEqual(app.sent, [
    { type: "maypop:mcp-connect-open", id: "mcp-connect-0" },
    {
      type: "maypop:mcp-connect-result",
      id: "mcp-connect-0",
      result: { status: "connected", serverId: "mine" },
    },
  ]);
  win.__maypopMcpConnectAnswer({ id: "mcp-connect-0", result: {} });
  assert.equal(app.sent.length, 2, "an answer is relayed once");
});

test("outside the native view the shell answers unsupported at once", () => {
  const connect = shellConnectsMcp({});
  const app = port();
  connect(app, { id: "mcp-connect-1", request: {} });
  assert.deepEqual(app.sent, [
    {
      type: "maypop:mcp-connect-result",
      id: "mcp-connect-1",
      result: { status: "unavailable", reason: "unsupported" },
    },
  ]);
});
