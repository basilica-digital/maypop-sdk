import { type DrainSession, drain } from "./drain.js";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage: (message: string) => void };
    __maypopStopDrain?: () => void;
  }
}

const { apiBase = "", mount = "" } = document.body.dataset;
const run = location.hash.slice(1);
const stopping = new AbortController();
window.__maypopStopDrain = () => stopping.abort();

async function openSession(signal: AbortSignal): Promise<DrainSession | null> {
  const res = await fetch(`${mount}/_maypop/session/access`, {
    method: "POST",
    credentials: "same-origin",
    signal,
  });
  return res.ok ? res.json() : null;
}

void drain({ apiBase, openSession, stop: stopping.signal }).then((end) =>
  window.ReactNativeWebView?.postMessage(
    JSON.stringify({ type: "kv-drain", run, end }),
  ),
);
