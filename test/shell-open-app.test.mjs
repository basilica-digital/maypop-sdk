import assert from "node:assert/strict";
import { test } from "node:test";

import { shellOpensApps } from "../src/shell-open-app.ts";

const port = () => {
  const sent = [];
  return { sent, postMessage: (m) => sent.push(m) };
};

// Guards: `maypop.apps.open` in the native app view getting no answer from
// the shell and failing only after the SDK's timeout, so no app ever opened
// another on iOS or Android.
test("the shell hands open-app to the native view and returns its answer", () => {
  const toView = [];
  const win = { ReactNativeWebView: { postMessage: (m) => toView.push(m) } };
  const open = shellOpensApps(win);
  const app = port();

  open(app, { id: "open-0", app: "target" });
  assert.deepEqual(JSON.parse(toView[0]), {
    type: "open-app",
    id: "open-0",
    app: "target",
  });
  assert.deepEqual(app.sent, []);
  win.__maypopOpenAppAnswer({ id: "open-0" });
  assert.deepEqual(app.sent, [{ type: "maypop:open-app-done", id: "open-0" }]);

  open(app, { id: "open-1", app: "gone" });
  win.__maypopOpenAppAnswer({
    id: "open-1",
    code: "maypop/app-not-found",
    error: "no such app",
  });
  assert.equal(app.sent[1].type, "maypop:open-app-error");
  assert.equal(app.sent[1].code, "maypop/app-not-found");
});

// Outside the native view nothing can open another app: the app hears so at
// once rather than after its timeout.
test("a shell in a browser tab refuses open-app at once", () => {
  const app = port();
  shellOpensApps({})(app, { id: "open-0", app: "target" });
  assert.equal(app.sent[0].type, "maypop:open-app-error");
  assert.equal(app.sent[0].code, "maypop/unsupported");
});
