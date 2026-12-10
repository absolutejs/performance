import { describe, expect, test } from "bun:test";
import { getTableName } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import {
  perfIssues,
  performanceDrizzleSchema,
  resourcePerformance,
  routeLatencyWindows,
  webVitalDaily,
  webVitals,
} from "../src/drizzle";

/*
 * The assignments below are the real test: they run under `tsc --noEmit`.
 * Tables declared against one drizzle-orm release stop being assignable to
 * another release's `PgTable` when its table config changes shape (rc.5 added
 * `isAlias`), and every consumer then fails to typecheck.
 */
const tables: PgTable[] = [
  perfIssues,
  resourcePerformance,
  routeLatencyWindows,
  webVitalDaily,
  webVitals,
];
const schemaTables: PgTable[] = Object.values(performanceDrizzleSchema);

describe("drizzle tables", () => {
  test("every exported table is a PgTable of the installed drizzle-orm", () => {
    expect(tables.map((table) => getTableName(table))).toEqual([
      "perf_issues",
      "resource_performance",
      "route_latency_windows",
      "web_vital_daily",
      "web_vitals",
    ]);
    expect(schemaTables).toHaveLength(tables.length);
  });
});
