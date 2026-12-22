import { PGlite } from "@electric-sql/pglite";
import { beforeEach, describe, expect, test } from "bun:test";
import { drizzle } from "drizzle-orm/pglite";
import {
  clearDroppedTimings,
  clearPerformanceHealthLog,
  createPerformanceHealthChecks,
  type PerformanceHealthCheckName,
} from "../src/health";
import {
  createRouteTimingCollector,
  databaseHealth,
  routeLatency,
  startPerformanceRollup,
} from "../src/index";

const SCHEMA = `
  CREATE TABLE web_vitals (
    id bigserial PRIMARY KEY, at bigint NOT NULL, attribution jsonb,
    environment varchar(40), metric_id varchar(64), name varchar(8) NOT NULL,
    navigation_type varchar(32), path varchar(512) NOT NULL,
    rating varchar(20) NOT NULL, release varchar(160),
    value double precision NOT NULL
  );
  CREATE TABLE web_vital_daily (
    id bigserial PRIMARY KEY, day timestamp NOT NULL, name varchar(8) NOT NULL,
    p50 double precision NOT NULL, p75 double precision NOT NULL,
    p95 double precision NOT NULL, path varchar(512) NOT NULL,
    poor_rate double precision NOT NULL, samples integer NOT NULL
  );
  CREATE UNIQUE INDEX web_vital_daily_path_name_day_idx
    ON web_vital_daily (path, name, day);
  CREATE TABLE resource_performance (
    id bigserial PRIMARY KEY, at bigint NOT NULL,
    cache_hit boolean NOT NULL DEFAULT false,
    duration_ms double precision NOT NULL, environment varchar(40),
    initiator_type varchar(40) NOT NULL, page varchar(512) NOT NULL,
    protocol varchar(20), release varchar(160), target varchar(512) NOT NULL,
    transfer_size bigint NOT NULL DEFAULT 0
  );
  CREATE TABLE route_latency_windows (
    id bigserial PRIMARY KEY, count integer NOT NULL DEFAULT 0,
    error_count integer NOT NULL DEFAULT 0,
    latency_buckets integer[] NOT NULL DEFAULT '{}'::integer[],
    max_ms double precision NOT NULL DEFAULT 0, method varchar(10) NOT NULL,
    release varchar(160), route varchar(256) NOT NULL,
    sum_ms double precision NOT NULL DEFAULT 0, window_start timestamp NOT NULL
  );
  CREATE UNIQUE INDEX route_latency_route_method_window_idx
    ON route_latency_windows (route, method, window_start);
  CREATE TABLE perf_issues (
    fingerprint varchar(128) PRIMARY KEY, acknowledged_at timestamp,
    acknowledged_by varchar(255), fixed_at timestamp, fixed_by varchar(255),
    kind varchar(40) NOT NULL, note text, subject varchar(512) NOT NULL,
    updated_at timestamp NOT NULL DEFAULT now()
  );
`;

const run = async (name: PerformanceHealthCheckName) => {
  const check = createPerformanceHealthChecks({ graceMs: 0 }).find(
    (candidate) => candidate.name === name,
  );
  if (!check) throw new Error(`no ${name}`);
  return check.check();
};

let client: PGlite;
let db: ReturnType<typeof drizzle>;

beforeEach(async () => {
  clearPerformanceHealthLog();
  clearDroppedTimings();
  client = new PGlite();
  await client.exec(SCHEMA);
  db = drizzle({ client });
});

const timing = (pathname: string) => ({
  durationMs: 12,
  method: "GET",
  pathname,
  status: 200,
});

describe("performance_routes", () => {
  test("a failed write keeps its counters and the next flush sends them", async () => {
    const collector = createRouteTimingCollector();
    await client.exec("ALTER TABLE route_latency_windows RENAME TO away");
    for (let index = 0; index < 3; index += 1)
      collector.record(timing("/orders/1"));
    await expect(collector.flush(db)).rejects.toThrow();
    expect(collector.pending()).toBe(1);
    // A missing table is lasting: it fails at once.
    expect(await run("performance_routes")).toMatchObject({
      message:
        "Writing route timings failed: its tables are missing or out of date",
      status: "fail",
    });
    await client.exec("ALTER TABLE away RENAME TO route_latency_windows");
    collector.record(timing("/orders/2"));
    expect(await collector.flush(db)).toEqual({ flushed: 1 });
    const [row] = await routeLatency(db, 1);
    expect(row?.calls).toBe(4);
  });

  test("timings with no room are counted, not silently lost", async () => {
    const collector = createRouteTimingCollector({ maxTrackedRoutes: 1 });
    collector.record(timing("/a"));
    collector.record(timing("/b"));
    collector.record(timing("/c"));
    await collector.flush(db);
    expect(await run("performance_routes")).toMatchObject({
      message:
        "2 route timings were dropped in the last hour: more distinct routes than the collector holds",
      status: "warn",
    });
  });
});

describe("performance_rollup", () => {
  test("a rollup that can't run is reported, by task", async () => {
    const empty = drizzle({ client: new PGlite() });
    const ok = async function ledger() {};
    const stop = startPerformanceRollup(empty, { alsoRun: [ok], warmupMs: 0 });
    await Bun.sleep(100);
    stop();
    expect(await run("performance_rollup")).toMatchObject({
      message:
        "A performance rollup failed: its tables are missing or out of date",
      observed: { failing: ["web vitals"], successes: 1 },
      status: "fail",
    });
  });
});

describe("performance_statistics", () => {
  test("a view that isn't there blanks only itself, and only warns", async () => {
    const health = await databaseHealth(db);
    expect(health.slowQueries).toEqual([]);
    expect(await run("performance_statistics")).toMatchObject({
      message:
        "A database statistics view couldn't be read: it isn't there (pg_stat_statements needs its extension)",
      observed: { failing: ["pg_stat_statements"] },
      status: "warn",
    });
  });
});
