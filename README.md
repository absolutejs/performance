# @absolutejs/performance

Core Web Vitals, server route latency, static asset timing and Postgres health
— the four measurements behind a performance console, Drizzle-native.

Four measurements of one question: **is this fast enough to use?** Vitals are
what a person's browser felt, resources are what the page had to download,
routes are what the server took, and the database numbers are where server time
usually goes. They stay separate because the fix for each is different.

## Install

```bash
bun add @absolutejs/performance
```

Peer: `drizzle-orm` >= 1.0.0-rc.4. Postgres.

## Schema

Five tables, exported as Drizzle definitions — register them in your own schema
so your migrations own them:

```ts
export {
  webVitals,
  webVitalDaily,
  resourcePerformance,
  routeLatencyWindows,
  perfIssues,
} from "@absolutejs/performance";
```

The database section additionally reads `pg_stat_activity`,
`pg_stat_user_tables`, `pg_stat_user_indexes`, and — if the extension is
installed — `pg_stat_statements`. Each read is guarded independently, so a
managed provider without the extension loses the slow-query list and keeps the
rest.

## Server route latency

Every response is timed and folded into a per-route counter. A row per request
would put a database write in the path of every request — making the thing being
measured slower — and leave millions of rows to scan; a counter per route per
minute costs one upsert per flush and answers the same questions.

```ts
const timings = createRouteTimingCollector();
timings.start(db, releaseSha); // periodic flush + drain on SIGTERM/SIGINT

app.request(({ request }) => start.set(request, performance.now()));
app.afterResponse(({ request, response }) => {
  timings.record({
    durationMs: performance.now() - start.get(request)!,
    method: request.method,
    pathname: new URL(request.url).pathname,
    status: response.status,
  });
});
```

`routeShape` collapses ids so `/orders/1042` and `/orders/1043` are one route
rather than two — UUIDs, long hex, numeric segments and prefixed object ids
(`cs_test_…`) out of the box, plus any `idPatterns` you pass.

`start` installs the interval and a `beforeExit` flush, and **deliberately does
not touch `SIGTERM`/`SIGINT`.** Registering a signal listener replaces the
runtime's default terminate behaviour: unless the handler itself exits, the
process survives the signal. A library that quietly does that to its host turns
every `kill`, every orchestrator stop, and every build step that starts the app
and signals it afterwards into a hang. If you want a true shutdown drain, you
own your shutdown — call `flush()` from your own handler and then exit or
re-raise the signal.

## Web Vitals

```ts
await recordWebVital(db, { name: "LCP", path: "/", value: 2100 });
await rollUpWebVitals(db); // daily p50/p75/p95, idempotent
await webVitalMatrix(db, 7); // every page × metric, scored
await webVitalTrend(db, "LCP", "/"); // the series behind one cell
```

Budgets are Google's published thresholds — the numbers search ranking is scored
against, so they are not yours to invent. `ratingFor` scores a value the same
way the browser does, which is what makes a backfilled or synthetic sample
comparable with a real one.

p75 is the headline because that is what Core Web Vitals is judged on; p50 and
p95 sit either side so a page whose median is fine but whose tail is bad is
visible as what it is.

## Static assets

```ts
// browser
startResourceTiming({ endpoint: "/ingest/resources", ignorePaths: ["/sync"] });
// server
await recordResourceTimings(db, body.resources);
await resourceTimings(db, 7);
```

Everything is sampled, not only what crossed a threshold: a threshold can say a
file was slow, but never that a fast file loaded on every page is the one worth
caching. `cacheRate` is that answer.

## The console

```ts
await performanceOverview(db, 7); // the headline numbers
await performanceProblems(db, 7); // everything over budget, one list
await setPerfDecision(db, {
  fingerprint,
  kind,
  subject,
  state: "acknowledged",
  by,
});
startPerformanceRollup(db); // keeps the daily table current
```

Findings are derived live rather than stored, so nothing on the list can be
stale — a page that got fixed stops appearing because it got fixed. The only
stored half is the human decision, joined on, so a known and accepted slow page
stops shouting without disappearing. `state: "open"` deletes the decision
outright rather than leaving a tombstone that would keep the finding looking
handled.

Thresholds are the caller's: `slowRouteMeanMs`, `slowResourceMs`,
`slowQueryMeanMs`, `errorRateLimit`, `poorRateLimit`, `minRouteCalls`,
`minVitalSamples`.

`startPerformanceRollup` exists because a console that is only correct when a
host crontab exists is a console that quietly goes stale — the one failure a
health dashboard cannot afford. The rollup is idempotent, so an endpoint your
scheduler also calls costs a duplicate scan and nothing else.

## Database health

```ts
const { connections, slowQueries, tableScans, unusedIndexes } =
  await databaseHealth(db);
```

Read from Postgres' own statistics: no query wrapping, nothing on the hot path,
zero cost until the page is opened. Slow queries are ordered by mean time, but
`mean × calls` is reported too — that column is what exposes an N+1, where a 2ms
query called forty thousand times is the actual problem and no single call looks
slow.

## License

BSL-1.1 with a named carveout against hosted APM/RUM services (Datadog APM, New
Relic, Dynatrace, Vercel Speed Insights, Sentry Performance, SpeedCurve,
pganalyze, and similar). Using it to measure your own applications — including
commercial ones — is expressly permitted. Converts to Apache 2.0 on
August 31, 2030. See `LICENSE`.

## Custom resource transport

`startResourceTiming` in `@absolutejs/performance/client` now accepts `transport`
and `onTransportError`. Existing callers retain the sendBeacon path. The custom
transport receives `{ environment, release, resources }` and may return a promise.
Use it to feed an application-owned acknowledged outbox such as
`@absolutejs/beacon/outbox`, adding session/release correlation at the host boundary.
Rejected promises and synchronous throws reach `onTransportError`; this resource
collector itself does not retry. Persist inside the transport before resolving if
durability is required. Do not assume sendBeacon acceptance is a server receipt.

Large resource bursts now drain over subsequent bounded batches instead of
stranding the remainder until another observer notification. Explicit flushes
cancel their previous scheduled timer. Resource query-string stripping and
telemetry-path exclusions are preserved. `tests/client.test.ts` verifies burst
draining, custom transport failure reporting, URL sanitization and exclusion.
This is an unpublished local extension exercised by Hello World's playtest queue.

## Health

`@absolutejs/performance/health` has checks for `@absolutejs/health`. Nothing
to wire: route-timing collectors record their flushes and the timings they had
no room for, `startPerformanceRollup` records each pass, and the console's
database reads record each statistics view.

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createPerformanceHealthChecks } from "@absolutejs/performance/health";

const checker = createHealthChecker({
  checks: createPerformanceHealthChecks(),
});
```

| Check                    | Watches                                                                   | Fails                                                          |
| ------------------------ | ------------------------------------------------------------------------- | -------------------------------------------------------------- |
| `performance_routes`     | writing route timings; warns when timings were dropped for want of room   | 3 in a row, half of at least 5, or at once for a missing table |
| `performance_rollup`     | each rollup pass, by task (`web vitals`, then each `alsoRun` by its name) | 3 in a row, half of at least 5, or at once for a missing table |
| `performance_statistics` | each `pg_stat_*` view the console reads                                   | never: a missing extension or a restricted role only warns     |

A flush whose write fails keeps its counters, summed into the same windows,
and the next flush sends them. Messages name steps, views and outcome kinds
only: never a route, query or value.
