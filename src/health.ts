/**
 * `@absolutejs/performance/health` — the health checks of performance
 * collection, for `@absolutejs/health`. Each check is described, so a status
 * page can import it. All of them are for the team.
 *
 *   const checker = createHealthChecker({ checks: createPerformanceHealthChecks() });
 *
 * Nothing to wire: route-timing collectors record their flushes and the
 * timings they had no room for, `startPerformanceRollup` records each pass,
 * and the console's database reads record each statistics view. Messages
 * name steps, views and outcome kinds only: never a route, query or value.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  performanceCounts,
  droppedTimingsSince,
  performanceHealthEvents,
  type PerformanceFailureKind,
  type PerformanceHealthEvent,
  type PerformanceHealthSeries,
} from "./healthLog";

export {
  clearPerformanceHealthLog,
  recordPerformanceFailure,
  recordPerformanceProblem,
  recordPerformanceSuccess,
  PERFORMANCE_FAILURE,
  performanceFailure,
  clearDroppedTimings,
  performanceFailureKind,
  recordDroppedTiming,
  type PerformanceFailureKind,
  type PerformanceHealthEvent,
  type PerformanceHealthSeries,
} from "./healthLog";

export type PerformanceHealthCheckName =
  "performance_routes" | "performance_rollup" | "performance_statistics";

export type PerformanceHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly PerformanceHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<
    Record<PerformanceHealthCheckName, Partial<HealthDescription>>
  >;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/performance";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly PerformanceHealthEvent["kind"][] = [
  "configuration",
  "credentials",
  "schema",
];
const REASONS: Partial<Record<PerformanceFailureKind, string>> = {
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  protocol: ": it answers in a way the app doesn't expect",
  readonly: ": it only accepts reads",
  schema: ": its tables are missing or out of date",
  rejected: ": it refuses the request",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly PerformanceHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (
  events: readonly PerformanceHealthEvent[],
  words: Partial<Record<PerformanceFailureKind, string>> = REASONS,
) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (words[first.kind] ?? REASONS[first.kind] ?? "")
    : "";
};

/* A statistics view says why it's blank in the database's terms. */
const STATISTICS_REASONS: Partial<Record<PerformanceFailureKind, string>> = {
  permission: ": the app's role can't read it",
  schema: ": it isn't there (pg_stat_statements needs its extension)",
};

const HOUR_MS = 60 * 60_000;

export const createPerformanceHealthChecks = (
  options: PerformanceHealthOptions = {},
) => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: PerformanceHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: PerformanceHealthSeries,
    words: { failed: string; working: string },
    settings: {
      keys?: (key: string) => boolean;
      quiet?: PerformanceFailureKind;
      reasons?: Partial<Record<PerformanceFailureKind, string>>;
      share?: number;
    } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = performanceHealthEvents(series).filter(
      (event) => event.at >= since && (settings.keys?.(event.key) ?? true),
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = performanceCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1), settings.reasons)}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row, settings.reasons)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures, settings.reasons)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  add(
    "performance_routes",
    {
      summary:
        "Route timings can't be written, so the console's server numbers go stale (the counters are kept and sent with the next flush), or timings are dropped because more distinct routes arrived than the collector holds, which usually means ids in paths aren't being shaped away.",
      title: "Route timings",
    },
    () => {
      const result = judge("flush", {
        failed: "Writing route timings failed",
        working: "Route timings are written",
      });
      const dropped = droppedTimingsSince(now() - HOUR_MS);
      if (result.status !== "pass" || dropped === 0) return result;
      return {
        ...result,
        message: `${dropped} route ${dropped === 1 ? "timing was" : "timings were"} dropped in the last hour: more distinct routes than the collector holds`,
        observed: { ...result.observed, droppedInLastHour: dropped },
        status: "warn" as const,
      };
    },
  );

  add(
    "performance_rollup",
    {
      summary:
        "The periodic rollup fails, so the console's vitals percentiles (and any task run with it) quietly go stale.",
      title: "Performance rollup",
    },
    () =>
      judge("rollup", {
        failed: "A performance rollup failed",
        working: "Rollups run",
      }),
  );

  add(
    "performance_statistics",
    {
      summary:
        "A database statistics view can't be read, so that part of the console is blank. pg_stat_statements needs its extension, and the pg_stat views can be restricted by role, so this only warns.",
      title: "Database statistics",
    },
    () => {
      const result = judge(
        "statistics",
        {
          failed: "A database statistics view couldn't be read",
          working: "Database statistics read",
        },
        { reasons: STATISTICS_REASONS },
      );
      return result.status === "fail"
        ? { ...result, status: "warn" as const }
        : result;
    },
  );

  return checks;
};
