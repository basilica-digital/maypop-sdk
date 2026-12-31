import { Buffer } from "node:buffer";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { join, resolve } from "node:path";
import type {
  MaypopExecution,
  MaypopExecutionRecord,
  MaypopFunctionQuotaLimited,
} from "../index.js";
import {
  type LocalFunctionDefinition,
  loadManifestFunctions,
  permitsCaller,
  requireCaller,
  toListedFunction,
  validateFunctionInput,
} from "./function-config.js";
import { callerPersona, createFunctionHost } from "./function-host.js";
import { createFunctionUsageTracker } from "./function-usage.js";
import { executeFunction, GuestTimeout } from "./function-worker.js";
import { HttpError, readJsonBody, sendJson } from "./http.js";
import { jsonContainsNul } from "./notify-routes.js";
import type { SandboxState } from "./state.js";
import { JsonStore, readJson } from "./store.js";

const MAX_RETURN_BYTES = 1 << 20;
const MAX_ERROR_MESSAGE_BYTES = 1024;
const PER_APP_CONCURRENCY = 4;

type PersistedExecution = Exclude<MaypopExecution, MaypopFunctionQuotaLimited>;

function truncateUtf8(raw: string, maxBytes: number): string {
  if (Buffer.byteLength(raw) <= maxBytes) return raw;
  let end = raw.length;
  while (end > 0 && Buffer.byteLength(raw.slice(0, end)) > maxBytes) {
    end -= 1;
  }
  return raw.slice(0, end);
}

function sanitizeView(
  view: PersistedExecution,
  includeLogs: boolean,
): PersistedExecution {
  return includeLogs ? view : { ...view, logs: [] };
}

function classifyOutput(
  raw: string,
  base: MaypopExecutionRecord,
  logs: unknown[],
): PersistedExecution {
  const fail = (error: string, cleanLogs = logs): PersistedExecution => ({
    ...base,
    logs: cleanLogs,
    status: "error",
    decision: null,
    data: null,
    rejection: null,
    error,
  });
  if (Buffer.byteLength(raw) > MAX_RETURN_BYTES) {
    return fail("return payload exceeded 1 MiB limit");
  }
  const parsed = JSON.parse(raw) as Record<string, unknown> | null;
  if (
    parsed &&
    typeof parsed === "object" &&
    typeof parsed.__maypop_error === "string"
  ) {
    return fail(truncateUtf8(parsed.__maypop_error, MAX_ERROR_MESSAGE_BYTES));
  }
  if (parsed && parsed.decision === "accept") {
    const data = parsed.data ?? null;
    if (jsonContainsNul(data) || logs.some(jsonContainsNul)) {
      return fail(
        "function output or logs contained unsupported NUL characters",
        logs.filter((entry) => !jsonContainsNul(entry)),
      );
    }
    return {
      ...base,
      status: "accepted",
      decision: "accept",
      data,
      rejection: null,
      error: null,
    };
  }
  if (
    parsed &&
    parsed.decision === "reject" &&
    parsed.rejection &&
    typeof parsed.rejection === "object" &&
    typeof (parsed.rejection as Record<string, unknown>).reason === "string"
  ) {
    const rawRejection = parsed.rejection as Record<string, unknown>;
    const rejection = {
      reason: rawRejection.reason as string,
      ...(typeof rawRejection.code === "string"
        ? { code: rawRejection.code }
        : {}),
      ...(rawRejection.details !== undefined
        ? { details: rawRejection.details }
        : {}),
    };
    if (jsonContainsNul(rejection) || logs.some(jsonContainsNul)) {
      return fail(
        "function output or logs contained unsupported NUL characters",
        logs.filter((entry) => !jsonContainsNul(entry)),
      );
    }
    return {
      ...base,
      status: "rejected",
      decision: "reject",
      data: null,
      rejection,
      error: null,
    };
  }
  return fail("function returned invalid decision payload");
}

export function localFunctions(root: string, state: SandboxState) {
  const dir = resolve(root, ".maypop/functions");
  const historyPath = join(state.dataDirectory, "local", "executions.json");
  let loadingHistory: Promise<JsonStore<PersistedExecution[]>> | undefined;
  const records = () =>
    (loadingHistory ??= readJson<PersistedExecution[]>(historyPath, []).then(
      (rows) =>
        new JsonStore(
          historyPath,
          rows.map((row) =>
            row.status === "running" || row.status === "queued"
              ? {
                  ...row,
                  status: "error" as const,
                  decision: null,
                  data: null,
                  rejection: null,
                  error: "Dev server restarted",
                }
              : row,
          ),
        ),
    ));

  const controller = new AbortController();
  const usage = createFunctionUsageTracker(state.identity.appId);
  let inFlight = 0;

  async function hasFunctions(): Promise<boolean> {
    const all = await loadManifestFunctions(dir);
    return all.length > 0;
  }

  async function invoke(
    fn: LocalFunctionDefinition,
    input: unknown,
    functions: readonly LocalFunctionDefinition[],
  ): Promise<{
    statusCode: number;
    retryAfter?: number;
    body: MaypopExecution | { code: "invalid_input"; message: string };
  }> {
    const who = callerPersona(state);
    requireCaller(fn, who);
    const validationError = validateFunctionInput(fn, input);
    if (validationError) {
      return {
        statusCode: 422,
        body: { code: "invalid_input", message: validationError },
      };
    }

    const callerMemberId = who.userId ?? state.localViewerId();
    const executionId = randomUUID();
    const store = await records();
    const baseRecord = (): MaypopExecutionRecord => ({
      executionId,
      name: fn.name,
      revision: fn.revision,
      userId: callerMemberId,
      triggerSource: "http",
      logs: [],
      durationMs: null,
      fuelUsed: null,
      startedAt: null,
      finishedAt: null,
    });

    async function save(result: PersistedExecution) {
      await store.update((rows) => {
        const index = rows.findIndex(
          (row) => row.executionId === result.executionId,
        );
        if (index < 0) rows.unshift(result);
        else rows[index] = result;
      });
      return result;
    }

    if (inFlight >= PER_APP_CONCURRENCY) {
      const throttled: PersistedExecution = {
        ...baseRecord(),
        status: "rate_limited",
        decision: null,
        data: null,
        rejection: null,
        error: "concurrency limit exceeded",
        finishedAt: new Date().toISOString(),
      };
      await save(throttled);
      usage.record(fn.name, callerMemberId, "rate_limited", 0, 0);
      return {
        statusCode: 429,
        retryAfter: 1,
        body: sanitizeView(throttled, who.isEditor),
      };
    }

    inFlight += 1;
    try {
      const subject =
        fn.quotaScope === "app" ? state.identity.appId : callerMemberId;
      const admission = usage.reserve(
        fn.quotaScope,
        subject,
        fn.cost,
        Date.now(),
      );
      if (!admission.admitted) {
        usage.record(fn.name, callerMemberId, "rate_limited", 0, 0);
        const retryAfterSeconds = Math.max(
          1,
          admission.snapshot.retryAfterSeconds,
        );
        return {
          statusCode: 429,
          retryAfter: retryAfterSeconds,
          body: {
            status: "rate_limited",
            name: fn.name,
            retryAfterSeconds,
            quota: admission.snapshot,
          },
        };
      }

      const startedAt = new Date().toISOString();
      const wallStart = Date.now();
      await save({
        ...baseRecord(),
        status: "running",
        decision: null,
        data: null,
        rejection: null,
        error: null,
        startedAt,
      });

      const logs: unknown[] = [];
      const host = createFunctionHost(state, fn, who, logs, functions);
      const finalizeBase = (): MaypopExecutionRecord => ({
        ...baseRecord(),
        logs,
        durationMs: Date.now() - wallStart,
        fuelUsed: 0,
        startedAt,
        finishedAt: new Date().toISOString(),
      });

      let outcome: PersistedExecution;
      try {
        const raw = await executeFunction(
          dir,
          fn.revision,
          fn.name,
          input,
          fn.timeoutMs,
          host,
          controller.signal,
        );
        outcome = classifyOutput(raw, finalizeBase(), logs);
      } catch (error) {
        if (error instanceof GuestTimeout) {
          outcome = {
            ...finalizeBase(),
            status: "timed_out",
            decision: null,
            data: null,
            rejection: null,
            error: "execution timed out",
          };
        } else {
          outcome = {
            ...finalizeBase(),
            status: "error",
            decision: null,
            data: null,
            rejection: null,
            error: truncateUtf8(
              error instanceof Error ? error.message : String(error),
              MAX_ERROR_MESSAGE_BYTES,
            ),
          };
        }
      }

      await save(outcome);
      usage.record(
        fn.name,
        callerMemberId,
        outcome.status,
        outcome.durationMs ?? 0,
        outcome.fuelUsed ?? 0,
      );
      return {
        statusCode: 200,
        body: sanitizeView(outcome, who.isEditor),
      };
    } finally {
      inFlight -= 1;
    }
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
    url: URL,
  ): Promise<void> {
    const method = request.method ?? "GET";
    const path = url.pathname;

    if (method === "GET" && path === "/app-api/functions") {
      const who = callerPersona(state);
      const functions = await loadManifestFunctions(dir);
      sendJson(
        response,
        functions.filter((fn) => permitsCaller(fn, who)).map(toListedFunction),
      );
      return;
    }

    if (method === "GET" && path === "/app-api/functions/stats") {
      const who = callerPersona(state);
      if (!who.isEditor) {
        throw new HttpError(403, "function stats require editor or admin role");
      }
      sendJson(response, usage.stats(url));
      return;
    }

    if (method === "GET" && path.startsWith("/app-api/functions/executions/")) {
      const executionId = decodeURIComponent(
        path.slice("/app-api/functions/executions/".length),
      );
      const who = callerPersona(state);
      const callerMemberId = who.userId ?? state.localViewerId();
      const rows = (await records()).value;
      const record = rows.find(
        (candidate) =>
          candidate.executionId === executionId &&
          (who.isEditor || candidate.userId === callerMemberId),
      );
      if (!record) throw new HttpError(404, "Unknown execution");
      sendJson(response, sanitizeView(record, who.isEditor));
      return;
    }

    const invokeMatch = /^\/app-api\/functions\/([^/]+)\/invoke$/.exec(path);
    if (invokeMatch) {
      if (method !== "POST") throw new HttpError(405, "Method not allowed");
      const name = decodeURIComponent(invokeMatch[1]);
      const functions = await loadManifestFunctions(dir);
      const fn = functions.find((candidate) => candidate.name === name);
      if (!fn) {
        throw new HttpError(
          404,
          "Unknown function. Run maypop functions build",
        );
      }
      const input = await readJsonBody<unknown>(request);
      const result = await invoke(fn, input, functions);
      if (result.retryAfter !== undefined) {
        response.setHeader("Retry-After", String(result.retryAfter));
      }
      sendJson(response, result.body, result.statusCode);
      return;
    }

    throw new HttpError(404, "not found");
  }

  return {
    handle,
    hasFunctions,
    close() {
      controller.abort();
    },
  };
}
