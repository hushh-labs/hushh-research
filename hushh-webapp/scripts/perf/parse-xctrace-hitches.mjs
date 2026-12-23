import { pathToFileURL } from "node:url";
import { hardwareCard, parserCli, xmlData } from "./hardware-card.mjs";

// Lifetime includes pipeline latency. Xcode's Hitches model selects stalls and
// Core Animation can filter short lifetimes. Neither is an app frame denominator.
export function parseXctraceHitches(xml, { name, refreshRateHz, durationMs, simulator } = {}) {
  const { table, rows } = xmlData("trace", xml);
  if (durationMs != null && !(Number.isFinite(durationMs) && durationMs > 0)) {
    throw new Error("Expected positive trace duration in ms");
  }
  const issues = ["filtered display lifetimes, no app frame denominator"];
  const frames = rows.map(row => {
    if (!row.duration || row["hitch-duration"] > row.duration) throw new Error("Invalid trace lifetime");
    return { ms: row.duration / 1e6, intervalMs: row["refresh-interval"] / 1e6 || null };
  });
  const periods = [...new Set(frames.map(f => f.intervalMs).filter(Boolean))];
  const hz = refreshRateHz ?? (periods.length === 1 ? 1000 / periods[0] : null);
  const unknownHitches = rows.some(row => row["hitch-duration"] == null);
  if (unknownHitches) issues.push("unresolved hitch duration");
  const hitchMs = unknownHitches ? null : rows.reduce((sum, row) => sum + row["hitch-duration"] / 1e6, 0);
  if (durationMs == null) issues.push("missing trace duration");
  return {
    ...hardwareCard({
      platform: "ios", sampleKind: "display-lifetime", name, refreshRateHz: hz, frames, simulator, issues, coverage: table,
      hitchTimeRatioMsPerSec: durationMs == null || hitchMs == null ? null : 1000 * hitchMs / durationMs,
    }),
    traceDurationMs: durationMs ?? null, hitchMs, observedIntervalsMs: periods,
  };
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  parserCli(parseXctraceHitches);
}
