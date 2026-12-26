import fs from "node:fs";
import { parseArgs } from "node:util";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

export function xmlData(mode, xml) {
  try {
    return JSON.parse(execFileSync("python3", ["-I", fileURLToPath(new URL("./hardware-xml.py", import.meta.url)), mode],
      { input: xml, encoding: "utf8", maxBuffer: 16 << 20, stdio: ["pipe", "pipe", "pipe"] }));
  } catch {
    throw new Error("Cannot parse " + mode + " XML. Check schema, references, selection and Python 3.");
  }
}

export function budget(hz) {
  if (!Number.isFinite(hz) || hz <= 0 || !Number.isFinite(1000 / hz)) throw new Error("Expected positive Hz");
  return 1000 / hz;
}

function quantile(sorted, q) {
  return sorted[Math.ceil(q * sorted.length) - 1] ?? null;
}

// Compare raw values. Keep vendor counters separate from budget misses.
export function hardwareCard({ platform, name, refreshRateHz, frames, coverage, sampleKind = "frame",
  issues = [], hitchTimeRatioMsPerSec = null, counters = {}, simulator = false }) {
  const tVsyncMs = refreshRateHz == null ? null : budget(refreshRateHz);
  const times = frames.map(f => f.ms).sort((a, b) => a - b);
  const limits = frames.map(f => f.intervalMs ?? tVsyncMs);
  const graded = sampleKind === "frame" && frames.length > 0 && limits.every(ms => Number.isFinite(ms) && ms > 0);
  const ratios = graded ? frames.map((f, i) => f.ms / limits[i]).sort((a, b) => a - b) : [];
  const overBudgetCount = graded ? ratios.filter(r => r > 1).length : null;
  const jankPct = graded ? 100 * overBudgetCount / frames.length : null;
  const p95 = quantile(times, .95);
  if (!times.length) issues.push("no frame samples");
  if (tVsyncMs == null || (frames.length && sampleKind === "frame" && !graded)) issues.push("missing cadence or ungraded sample");
  if (simulator) issues.push("simulator only");
  const eligible = graded && issues.length === 0;
  return {
    schema: "hardware-card/v1", platform, simulator, ...(name && { name }), sampleKind, coverage, issues,
    refreshRateHz, tVsyncMs, frameCount: times.length, overBudgetCount, jankPct,
    p50: quantile(times, .5), p95, p99: quantile(times, .99), maxMs: times.at(-1) ?? null,
    p95BudgetRatio: quantile(ratios, .95), hitchTimeRatioMsPerSec,
    missedVsyncCount: null, slowUiThread: null, slowDrawCommands: null, gpuP95: null, ...counters,
    eligible, pass: eligible && jankPct < 2 && p95 <= tVsyncMs && quantile(ratios, .95) <= 1,
  };
}

const fmt = n => n == null ? "-" : Number(n.toFixed(4));
const cell = s => String(s).replace(/[|\r\n<>]/g, " ");
export function markdown(cards) {
  return [
    "# Hardware frame samples", "",
    "Times in ms. Android percentiles describe HWUI frames. iOS percentiles describe filtered display lifetimes only. Hitch time uses the trace window.",
    "", "| Phase | Platform | Hz | Budget | Samples | p50 | p95 | p99 | Jank % | Missed vsync | Slow UI | Slow draw | GPU p95 | Hitch ms/s | Gate | Coverage |",
    "|---|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---|",
    ...cards.map(c => {
      const metrics = [c.refreshRateHz, c.tVsyncMs, c.frameCount, c.p50, c.p95, c.p99, c.jankPct,
        c.missedVsyncCount, c.slowUiThread, c.slowDrawCommands, c.gpuP95, c.hitchTimeRatioMsPerSec];
      return "| " + [cell(c.name), c.platform + (c.simulator ? " (sim)" : ""), ...metrics.map(fmt),
        !c.eligible ? "UNVERIFIED" : c.pass ? "PASS" : "FAIL",
        cell([c.coverage, ...c.issues].join(", "))].join(" | ") + " |";
    }), "",
  ].join("\n");
}

export function report(data, jsonPath, mdPath) {
  const json = JSON.stringify(data, null, 2) + "\n";
  const md = markdown(data.cards ?? [data]);
  if (jsonPath) fs.writeFileSync(jsonPath, json, { mode: 0o600 });
  else process.stdout.write(json);
  if (mdPath) fs.writeFileSync(mdPath, md, { mode: 0o600 });
  else process.stderr.write(md);
}

export function parserCli(parse) {
  const options = Object.fromEntries(["in", "out", "md", "name", "hz", "duration-ms"]
    .map(key => [key, { type: "string" }]));
  const { values: v } = parseArgs({ options: { ...options, simulator: { type: "boolean" } } });
  if (!v.in) throw new Error("Expected --in <file> [--hz Hz] [--name phase] [--out JSON] [--md MD]");
  report(parse(fs.readFileSync(v.in, "utf8"), {
    name: v.name ?? "gesture", refreshRateHz: v.hz == null ? null : Number(v.hz),
    durationMs: v["duration-ms"] == null ? null : Number(v["duration-ms"]), simulator: v.simulator,
  }), v.out, v.md);
}
