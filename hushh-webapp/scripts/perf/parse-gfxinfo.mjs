#!/usr/bin/env node
/**
 * Turn one `dumpsys gfxinfo <package> framestats` capture into a small JSON.
 *
 *   node scripts/perf/parse-gfxinfo.mjs --in <dump.txt> --name <gesture> [--out <json>]
 *
 * gfxinfo is HWUI's own account of the app's frames (the WebView draws into
 * the app's surface through HWUI, so a DOM scroll is counted here too). The
 * process-wide block after `dumpsys gfxinfo <pkg> reset` covers exactly the
 * frames rendered since the reset. Reported: total frames, janky frames and
 * their share, the 50th/90th/95th/99th percentile frame times, the missed
 * vsync / slow UI thread / deadline counters, and frames at or over 50 ms
 * summed from the histogram buckets. Nothing in the dump is personal.
 */
import { hardwareCard, parserCli } from "./hardware-card.mjs";
import path from "node:path";
import { fileURLToPath } from "node:url";

function processCounters(text) {
  // Only the process-wide block: it ends at the first per-window "Window:" line.
  const head = text.split(/\nWindow: /)[0];
  const num = (re) => {
    const m = head.match(re);
    return m ? Number(m[1]) : null;
  };
  const janky = head.match(/Janky frames: (\d+) \(([\d.]+)%\)/);
  const histogram = head.match(/^HISTOGRAM: (.*)$/m)?.[1] ?? "";
  let over50 = 0;
  let over33 = 0;
  for (const m of histogram.matchAll(/(\d+)ms=(\d+)/g)) {
    const bucket = Number(m[1]);
    const count = Number(m[2]);
    if (bucket >= 50) over50 += count;
    if (bucket >= 33) over33 += count;
  }
  return {
    total_frames: num(/Total frames rendered: (\d+)/),
    janky_frames: janky ? Number(janky[1]) : null,
    janky_pct: janky ? Number(janky[2]) : null,
    p50_ms: num(/50th percentile: (\d+)ms/),
    p90_ms: num(/90th percentile: (\d+)ms/),
    p95_ms: num(/95th percentile: (\d+)ms/),
    p99_ms: num(/99th percentile: (\d+)ms/),
    missed_vsync: num(/Number Missed Vsync: (\d+)/),
    slow_ui_thread: num(/Number Slow UI thread: (\d+)/),
    slow_draw_commands: num(/Number Slow issue draw commands: (\d+)/),
    frame_deadline_missed: num(/Number Frame deadline missed: (\d+)/),
    frames_over_33_ms: histogram ? over33 : null,
    frames_over_50_ms: histogram ? over50 : null,
    gpu_p95_ms: num(/95th gpu percentile: ([\d.]+)ms/),
    high_input_latency: num(/Number High input latency: (\d+)/),
    pipeline: head.match(/Pipeline=(.+)/)?.[1]?.trim() ?? null,
  };
}

export function activeHz(display) {
  const modes = display.split(/\r?\n/).filter(line => /mActiveSfDisplayMode=|mActiveMode=/.test(line));
  const rates = modes.map(line => Number((line.match(/\bvsyncRate=([\d.]+)/) ??
    line.match(/\b(?:refreshRate|fps)=([\d.]+)/))?.[1])).filter(hz => hz > 0);
  if (new Set(rates).size !== 1) throw new Error("Ambiguous or missing active display cadence");
  return rates[0];
}

export function statsStart(text) {
  return text.match(/Stats since:\s*(\d+)ns/)?.[1] ?? null;
}

// Overlapping polls of the 120-row ring. Only retain timing fields, never window titles.
export function gfxWindow() {
  const rows = new Map();
  const issues = new Set();
  let epoch;
  function add(text) {
    const since = statsStart(text);
    if (epoch !== undefined && since !== epoch) issues.add("counter epoch changed");
    epoch = since;
    let columns;
    let window = 0;
    for (const line of text.split(/\r?\n/)) {
      if (/^\s*Flags\s*,/.test(line)) {
        columns = line.split(",").map(s => s.trim());
        window++;
      } else if (/---PROFILEDATA---/.test(line)) {
        columns = null;
      } else if (columns && line.trim()) {
        const cells = line.trim().split(",");
        const field = key => cells[columns.indexOf(key)]?.trim();
        const ns = key => /^\d+$/.test(field(key)) ? BigInt(field(key)) : 0n;
        if (field("Flags") !== "0") {
          issues.add("flagged or malformed rows");
          continue;
        }
        const start = ns("IntendedVsync");
        const end = ns("FrameCompleted");
        const interval = ns("FrameInterval");
        if (!start || end <= start || end >= 9223372036854775807n || end - start > BigInt(Number.MAX_SAFE_INTEGER)
          || interval > BigInt(Number.MAX_SAFE_INTEGER) || (columns.includes("FrameInterval") && !interval)) {
          issues.add("invalid frame timestamps");
          continue;
        }
        if (since && start < BigInt(since)) continue;
        const key = window + ":" + start;
        const frame = { ms: Number(end - start) / 1e6, intervalMs: interval ? Number(interval) / 1e6 : null };
        if (rows.has(key) && rows.get(key).ms !== frame.ms) issues.add("conflicting frame timestamps");
        rows.set(key, frame);
      }
    }
    if (window > 1 || (text.match(/Total frames rendered:/g) ?? []).length > 1) issues.add("multiple windows or processes");
    return rows.size;
  }

  function finish(text, { refreshRateHz, name, issues: extra = [] } = {}) {
    add(text);
    const legacy = processCounters(text);
    const frames = [...rows.values()];
    const measured = frames.map(f => f.intervalMs).filter(Boolean).sort((a, b) => a - b);
    const hz = refreshRateHz ?? (measured.length ? 1000 / measured[Math.floor(measured.length / 2)] : null);
    if (legacy.total_frames == null || rows.size !== legacy.total_frames) issues.add("unverified process coverage");
    if (refreshRateHz == null && measured.length !== frames.length) issues.add("missing frame intervals");
    return {
      ...legacy,
      ...hardwareCard({
        platform: "android", name, refreshRateHz: hz, frames, coverage: "HWUI completed − intended",
        issues: [...issues, ...extra], counters: {
          missedVsyncCount: legacy.missed_vsync, slowUiThread: legacy.slow_ui_thread,
          slowDrawCommands: legacy.slow_draw_commands, gpuP95: legacy.gpu_p95_ms,
        },
      }),
      intervalRangeMs: measured.length ? [measured[0], measured.at(-1)] : null,
    };
  }
  return { add, finish };
}

export function parseGfxinfo(text, options) {
  return gfxWindow().finish(text, typeof options === "number" ? { refreshRateHz: options } : options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  parserCli(parseGfxinfo);
}
