// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  { from: "@absolutejs/performance", name: "createRouteTimingCollector" },
  { from: "@absolutejs/performance", name: "startPerformanceRollup" },
  { from: "@absolutejs/performance/client", name: "startResourceTiming" },
];
function inspect(input, { absent, unknown }) {
  function performance({
    api,
    get,
    endpoint,
    optionalText,
    object,
    call,
    errors,
    pending,
    secondary,
  }) {
    if (api === "startPerformanceRollup") {
      secondary("intervalMs", 1);
      secondary("warmupMs", 0);
      if (
        call.argumentLiteral?.(1) !== absent &&
        call.argumentLiteral?.(1) !== unknown
      )
        errors.add("Supply rollup options as an object");
      pending.add("rollup database");
      const tasks = call.argumentMembers?.(1, "alsoRun", "list");
      const supplied = call.argumentLiteral?.(1, "alsoRun");
      if (!tasks && supplied !== absent) {
        if (supplied === unknown) pending.add("rollup callbacks");
        else errors.add("Pass a list of rollup callbacks");
      }
      for (const task of tasks ?? []) {
        const cb = task.callback("$self");
        if (cb === unknown) pending.add("rollup callback");
        else if (cb !== true) errors.add("Use functions in alsoRun");
      }
    } else if (api === "startResourceTiming") {
      endpoint("endpoint", true);
      optionalText("release");
      optionalText("environment");
      const paths = call.stringList?.("ignorePaths");
      if (paths === false)
        errors.add("Supply a list of path strings for ignorePaths");
      if (paths === unknown) pending.add("ignorePaths");
    } else if (get("shape") !== absent && object("shape")) {
      optionalText("shape.placeholder");
      if (get("shape.idPatterns") !== absent) {
        if (
          call.isArray?.("shape.idPatterns") ||
          get("shape.idPatterns") === unknown
        )
          pending.add("route ID regular expressions");
        else
          errors.add(
            "Use an array of regular expressions for shape.idPatterns",
          );
      }
    }
  }
  performance(input);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "performance diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
