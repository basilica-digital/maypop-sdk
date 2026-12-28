/** Posts to the kv endpoints, whose bodies are already Replicache's, retrying once through a token refresh on a 401. */

import type { Puller, PullerResultV1, PullRequestV1 } from "replicache";
import type { PushReply } from "./push-queue.js";

export const CLOSED: PushReply = {
  status: 0,
  ok: false,
  json: null,
  text: "closed",
};

interface KvSession {
  apiBase: string;
  getToken: () => string | null;
  refreshToken: () => Promise<void>;
  signal?: AbortSignal;
}

export function kvTransport(host: KvSession) {
  async function request(
    path: string,
    body: unknown,
    retried = false,
  ): Promise<PushReply> {
    const token = host.getToken();
    if (!token) return { status: 401, ok: false, json: null, text: "no token" };
    const res = await fetch(`${host.apiBase}/app-api${path}`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
      ...(host.signal ? { signal: host.signal } : {}),
    });
    if (res.status === 401 && !retried) {
      await host.refreshToken().catch(() => {});
      return request(path, body, true);
    }
    let json: unknown = null;
    let text = "";
    if (res.ok) {
      if (res.status !== 204) {
        try {
          const body = await res.text();
          json = body ? JSON.parse(body) : null;
        } catch {
          return { status: 0, ok: false, json, text: "unreadable response" };
        }
      }
    } else {
      try {
        text = await res.text();
      } catch {
        text = "";
      }
    }
    return { status: res.status, ok: res.ok, json, text };
  }

  const puller: Puller = async (requestBody): Promise<PullerResultV1> => {
    const req = requestBody as PullRequestV1;
    const { status, ok, json, text } = await request("/kv/pull", {
      clientGroupID: req.clientGroupID,
      cookie: req.cookie ?? null,
    });
    const httpRequestInfo = {
      httpStatusCode: status,
      errorMessage: ok ? "" : text,
    };
    if (!ok) return { httpRequestInfo };
    return { response: json as PullerResultV1["response"], httpRequestInfo };
  };

  return { request, puller };
}
