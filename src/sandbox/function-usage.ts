import type {
  MaypopExecution,
  MaypopFunctionCallerUsage,
  MaypopFunctionQuota,
  MaypopFunctionStats,
  MaypopFunctionUsage,
  MaypopFunctionUsageCounters,
} from "../index.js";
import type { QuotaScope } from "./function-config.js";

const USER_CALLS_PER_MINUTE = 120;
const APP_CALLS_PER_MINUTE = 1_200;
const DEFAULT_STATS_DAYS = 30;
const MAX_STATS_DAYS = 90;
const MAX_CALLER_ROWS = 50;
const REFILL_WINDOW_MS = 60_000;

type QuotaBucket = {
  calls: number;
  refilledAt: number;
};

type UsageRow = {
  day: string;
  name: string;
  userId: string;
  counters: MaypopFunctionUsageCounters;
};

function emptyCounters(): MaypopFunctionUsageCounters {
  return {
    calls: 0,
    accepted: 0,
    rejected: 0,
    errored: 0,
    timedOut: 0,
    fuelExhausted: 0,
    rateLimited: 0,
    durationMs: 0,
    fuelUsed: 0,
  };
}

function addCounters(
  target: MaypopFunctionUsageCounters,
  delta: MaypopFunctionUsageCounters,
) {
  target.calls += delta.calls;
  target.accepted += delta.accepted;
  target.rejected += delta.rejected;
  target.errored += delta.errored;
  target.timedOut += delta.timedOut;
  target.fuelExhausted += delta.fuelExhausted;
  target.rateLimited += delta.rateLimited;
  target.durationMs += delta.durationMs;
  target.fuelUsed += delta.fuelUsed;
}

function utcDay(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export function createFunctionUsageTracker(appId: string) {
  const quotaBuckets = new Map<string, QuotaBucket>();
  const usageRows: UsageRow[] = [];

  function capacity(scope: QuotaScope): number {
    return scope === "app" ? APP_CALLS_PER_MINUTE : USER_CALLS_PER_MINUTE;
  }

  function refill(
    scope: QuotaScope,
    subject: string,
    nowMs: number,
  ): QuotaBucket {
    const cap = capacity(scope);
    const key = `${scope}:${subject}`;
    const existing = quotaBuckets.get(key);
    if (!existing) {
      const fresh: QuotaBucket = { calls: cap, refilledAt: nowMs };
      quotaBuckets.set(key, fresh);
      return fresh;
    }
    const elapsedMs = Math.max(0, nowMs - existing.refilledAt);
    existing.calls = Math.min(
      cap,
      existing.calls + (cap * elapsedMs) / REFILL_WINDOW_MS,
    );
    existing.refilledAt = Math.max(existing.refilledAt, nowMs);
    return existing;
  }

  function snapshot(
    scope: QuotaScope,
    subject: string,
    nowMs: number,
    cost = 0,
  ): { admitted: boolean; snapshot: MaypopFunctionQuota } {
    const cap = capacity(scope);
    const bucket = refill(scope, subject, nowMs);
    const deficit = cost - bucket.calls;
    const retryAfterSeconds =
      deficit <= 0 ? 0 : Math.ceil((deficit * 60) / cap);
    const admitted = retryAfterSeconds === 0;
    const callsLeft = admitted ? bucket.calls - cost : bucket.calls;
    const remaining = Math.floor(Math.max(0, callsLeft));
    const resetDeficit = Math.max(0, cap - callsLeft);
    const resetSeconds =
      resetDeficit <= 0 ? 0 : Math.ceil((resetDeficit * 60) / cap);
    return {
      admitted,
      snapshot: {
        scope,
        resource: "calls",
        limit: cap,
        used: cap - remaining,
        remaining,
        resetsAt: new Date(nowMs + resetSeconds * 1000).toISOString(),
        retryAfterSeconds,
      },
    };
  }

  function reserve(
    scope: QuotaScope,
    subject: string,
    cost: number,
    nowMs: number,
  ): { admitted: boolean; snapshot: MaypopFunctionQuota } {
    const result = snapshot(scope, subject, nowMs, cost);
    if (result.admitted) {
      const bucket = quotaBuckets.get(`${scope}:${subject}`);
      if (bucket) bucket.calls -= cost;
    }
    return result;
  }

  function record(
    name: string,
    userId: string,
    status: MaypopExecution["status"],
    durationMs: number,
    fuelUsed: number,
  ) {
    const day = utcDay(new Date());
    let row = usageRows.find(
      (candidate) =>
        candidate.day === day &&
        candidate.name === name &&
        candidate.userId === userId,
    );
    if (!row) {
      row = { day, name, userId, counters: emptyCounters() };
      usageRows.push(row);
    }
    const c = row.counters;
    c.calls += 1;
    c.durationMs += Math.max(0, durationMs);
    c.fuelUsed += Math.max(0, fuelUsed);
    switch (status) {
      case "accepted":
        c.accepted += 1;
        break;
      case "rejected":
        c.rejected += 1;
        break;
      case "error":
        c.errored += 1;
        break;
      case "timed_out":
        c.timedOut += 1;
        break;
      case "fuel_exhausted":
        c.fuelExhausted += 1;
        break;
      case "rate_limited":
        c.rateLimited += 1;
        break;
      case "queued":
      case "running":
        break;
    }
  }

  function stats(url: URL): MaypopFunctionStats {
    const functionFilter = url.searchParams.get("function") || undefined;
    const userFilter = url.searchParams.get("user") || undefined;
    const rawDays = url.searchParams.get("days");
    const parsedDays = rawDays
      ? Number.parseInt(rawDays, 10)
      : DEFAULT_STATS_DAYS;
    const days = Math.max(
      1,
      Math.min(
        MAX_STATS_DAYS,
        Number.isFinite(parsedDays) ? parsedDays : DEFAULT_STATS_DAYS,
      ),
    );
    const now = new Date();
    const sinceDate = new Date(
      Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate() - (days - 1),
      ),
    );
    const since = utcDay(sinceDate);

    const matching = usageRows.filter(
      (row) =>
        row.day >= since &&
        (!functionFilter || row.name === functionFilter) &&
        (!userFilter || row.userId === userFilter),
    );

    const totals = emptyCounters();
    const byFunction = new Map<string, MaypopFunctionUsageCounters>();
    const byUser = new Map<string, MaypopFunctionUsageCounters>();

    for (const row of matching) {
      addCounters(totals, row.counters);
      const fnCounters = byFunction.get(row.name) ?? emptyCounters();
      addCounters(fnCounters, row.counters);
      byFunction.set(row.name, fnCounters);

      const userCounters = byUser.get(row.userId) ?? emptyCounters();
      addCounters(userCounters, row.counters);
      byUser.set(row.userId, userCounters);
    }

    const functions: MaypopFunctionUsage[] = [...byFunction.entries()]
      .map(([name, counters]) => ({ name, ...counters }))
      .sort(
        (left, right) =>
          right.calls - left.calls ||
          (left.name < right.name ? -1 : left.name > right.name ? 1 : 0),
      );

    const users: MaypopFunctionCallerUsage[] = [...byUser.entries()]
      .map(([userId, counters]) => ({ userId, ...counters }))
      .sort(
        (left, right) =>
          right.calls - left.calls ||
          (left.userId < right.userId
            ? -1
            : left.userId > right.userId
              ? 1
              : 0),
      )
      .slice(0, MAX_CALLER_ROWS);

    const nowMs = Date.now();
    const appQuota = snapshot("app", appId, nowMs).snapshot;
    const userQuota = userFilter
      ? snapshot("user", userFilter, nowMs).snapshot
      : undefined;

    return {
      since,
      totals,
      functions,
      users,
      quota: {
        app: appQuota,
        ...(userQuota ? { user: userQuota } : {}),
      },
    };
  }

  return { reserve, record, stats };
}
