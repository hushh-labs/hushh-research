import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { execFile, execFileSync } from "node:child_process";
import { promisify, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { createInterface } from "node:readline/promises";
import { budget, report, xmlData } from "./hardware-card.mjs";
import { activeHz, gfxWindow, parseGfxinfo, statsStart } from "./parse-gfxinfo.mjs";
import { parseXctraceHitches } from "./parse-xctrace-hitches.mjs";

const androidId = "com.hussh.app";
const iosId = "com.hushh.app";
const cadenceMs = 1500;
export const phases = [
  { name: "resume-cold", prepare: "Cold process, real timeout, owner unlock to Chat", taps: ["Feed", "Chat"] },
  { name: "tabs", prepare: "Chat, keyboard hidden", taps:
    ["Dashboard", "Connect", "Feed", "Chat", "Feed", "Connect", "Dashboard", "Chat", "Feed", "Chat"] },
  { name: "feed", prepare: "Chat, keyboard hidden", taps: ["Feed"] },
  { name: "resume-warm", prepare: "Visit all tabs, return to Chat, let timeout expire, owner unlock to Chat", taps: ["Feed", "Chat"] },
];

function run(file, ...args) {
  try {
    return execFileSync(file, args.map(String), {
      encoding: "utf8", timeout: 30000, maxBuffer: 32 << 20, stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new Error(path.basename(file) + " failed. Check target, permissions and tool versions.");
  }
}

function requireValue(ok, reason) {
  if (!ok) throw new Error(reason);
}

export async function androidPhase(phase, shell, build, wait = delay) {
  const gfx = (...args) => shell("dumpsys", "gfxinfo", androidId, ...args);
  const focus = () => {
    const windows = shell("dumpsys", "window");
    const line = windows.split("\n").find(s => s.includes("mCurrentFocus="));
    requireValue(!/mRotation=ROTATION_(90|180|270)\b/.test(windows), "Return to portrait");
    requireValue(line?.includes(" " + androidId + "/"), "One must be foreground with no overlay");
  };
  const nav = () => xmlData("nav", shell("uiautomator", "dump", "/dev/tty"));
  const hz = () => activeHz(shell("dumpsys", "display"));
  const clock = () => {
    const time = Number(shell("cat", "/proc/uptime").split(/\s+/)[0]) * 1000;
    requireValue(Number.isFinite(time) && time > 0, "Device clock unavailable");
    return time;
  };
  const installed = shell("dumpsys", "package", androidId).match(/\bversionCode=(\d+)/)?.[1];
  requireValue(installed === build, "Unexpected installed Android versionCode");
  const size = [...shell("wm", "size").matchAll(/size:\s*(\d+)x(\d+)/g)].at(-1);
  requireValue(size && Number(size[1]) < Number(size[2]), "Expected portrait display");
  focus();
  const { points, selected } = nav();
  requireValue(selected === "Chat" && Object.values(points).every(([x, y]) =>
    x > 0 && x < Number(size[1]) && y > Number(size[2]) * .65 && y < Number(size[2])), "Check bottom bar and Chat selection");
  const initial = hz();
  const before = gfx();
  const oldStart = statsStart(before);
  const baseline = parseGfxinfo(before);
  requireValue(oldStart && baseline.total_frames != null, "Missing pre-reset counters");
  gfx("reset");
  const window = gfxWindow();
  const reset = gfx("framestats");
  requireValue(statsStart(reset) && BigInt(statsStart(reset)) > BigInt(oldStart), "gfxinfo reset unconfirmed");
  let count = window.add(reset);
  const starts = [];
  const issues = [];
  const rates = [initial];

  for (const target of phase.taps) {
    const scheduled = starts[0] == null ? null : starts[0] + starts.length * cadenceMs;
    if (scheduled != null) await wait(Math.max(0, scheduled - clock() - 150));
    focus();
    if (scheduled != null) await wait(Math.max(0, scheduled - clock()));
    const start = clock();
    requireValue(scheduled == null || Math.abs(start - scheduled) <= 150, "Driver missed tap cadence");
    starts.push(start);
    shell("input", "tap", ...points[target]);
    await wait(650);
    const current = window.add(gfx("framestats"));
    if (current <= count) issues.push("no new frames at tap " + starts.length);
    count = current;
    rates.push(hz());
  }
  await wait(Math.max(0, starts.at(-1) + cadenceMs - clock()));
  const final = gfx("framestats");
  focus();
  requireValue(nav().selected === phase.taps.at(-1), "Unexpected final tab");
  if (new Set(rates).size !== 1) issues.push("active mode changed, repeat at stable cadence");
  return {
    ...window.finish(final, { name: phase.name, refreshRateHz: initial, issues }),
    build, starts, rates, driver: "adb, operator observes intermediate tabs",
    beforeReset: { total: baseline.total_frames, janky: baseline.janky_frames },
  };
}

function iosPid(device, simulator, build) {
  if (simulator) {
    const dir = run("xcrun", "simctl", "get_app_container", device, iosId, "app");
    requireValue(run("plutil", "-extract", "CFBundleVersion", "raw", path.join(dir, "Info.plist")) === build,
      "Unexpected simulator build");
    const lines = run("xcrun", "simctl", "spawn", device, "launchctl", "list").split("\n")
      .filter(line => line.includes("UIKitApplication:" + iosId + "["));
    requireValue(lines.length === 1, "Expected one active simulator process");
    return Number(lines[0].split(/\s+/)[0]);
  }
  const info = (what, ...args) => JSON.parse(run("xcrun", "devicectl", "device", "info", what,
    "--device", device, ...args, "--json-output", "-", "--quiet")).result;
  const apps = info("apps", "--bundle-id", iosId).apps.filter(a => a.bundleIdentifier === iosId);
  requireValue(apps.length === 1 && apps[0].version === build && apps[0].url, "Unexpected installed iOS build");
  const dir = new URL(apps[0].url).pathname.replace(/\/?$/, "/");
  const matches = info("processes").runningProcesses.filter(p =>
    p.executable && path.dirname(new URL(p.executable).pathname) + "/" === dir);
  requireValue(matches.length === 1, "Expected one active One app process");
  return matches[0].processIdentifier;
}

async function iosPhase(phase, device, opts) {
  const { simulator, build, template } = opts;
  const pid = iosPid(device, simulator, build);
  requireValue(Number.isSafeInteger(pid) && pid > 0, "Invalid PID");
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "one-perf-"));
  const file = path.join(tmp, "phase.trace");
  const key = "one.perf." + randomUUID();
  const seconds = Math.ceil(phase.taps.length * cadenceMs / 1000) + 4;
  const children = [];
  const task = (tool, args) => {
    const op = promisify(execFile)(tool, args, { timeout: (seconds + 90) * 1000 });
    children.push(op);
    return op;
  };
  try {
    const ready = task("notifyutil", ["-1", key]);
    const recording = task("xcrun", ["xctrace", "record", "--template", template,
      "--device", device, "--attach", String(pid), "--time-limit", seconds + "s",
      "--output", file, "--no-prompt", "--notify-tracing-started", key]);
    await Promise.race([ready, recording.then(() => { throw new Error("No trace start"); })]);
    const start = performance.now() + 1000;
    for (const [i, label] of phase.taps.entries()) {
      await delay(Math.max(0, start + i * cadenceMs - performance.now()));
      requireValue(Math.abs(performance.now() - start - i * cadenceMs) <= 150, "Cue deadline missed");
      console.error("Tap now: " + label);
    }
    await recording;
    requireValue(iosPid(device, simulator, build) === pid, "App process changed");
    const extract = (...args) => run("xcrun", "xctrace", "export", "--input", file, ...args);
    const { table, durationMs } = xmlData("toc", extract("--toc"));
    requireValue(durationMs >= phase.taps.length * cadenceMs + 1000, "Trace ended early");
    const query = '/trace-toc/run[@number="1"]/data/table[@schema="' + table + '"]';
    const card = parseXctraceHitches(extract("--xpath", query), {
      name: phase.name, refreshRateHz: Number(opts.hz), durationMs, simulator,
    });
    return { ...card, build, template, driver: "owner-cued" };
  } catch {
    throw new Error("iOS capture failed. Check trace start, PID, duration and supported lifetime table.");
  } finally {
    for (const op of children) if (op.child.exitCode == null) op.child.kill();
    await Promise.allSettled(children);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function main([platform, ...args]) {
  const { values: v } = parseArgs({ args, options: {
    hardware: { type: "boolean" }, execute: { type: "boolean" }, "dry-run": { type: "boolean" },
    simulator: { type: "boolean", default: false }, hz: { type: "string" }, build: { type: "string" },
    out: { type: "string" }, phase: { type: "string" }, template: { type: "string", default: "Animation Hitches" },
  } });
  requireValue(["ios", "android"].includes(platform) && (v.hardware || process.env.PERF_SECTION === "hardware"),
    "Use --hardware [--dry-run] or --hardware --execute --build NUMBER");
  const selected = phases.filter(p => !v.phase || p.name === v.phase);
  requireValue(selected.length && !(v.execute && v["dry-run"]), "Invalid phase or conflicting execution modes");
  requireValue(platform === "ios" || (!v.simulator && !v.hz), "Android requires physical mode and detected Hz");
  if (!v.execute) {
    console.log(JSON.stringify({ platform, dryRun: true, simulator: v.simulator, cadenceMs, phases: selected }, null, 2));
    return;
  }
  requireValue(process.stdin.isTTY && /^[0-9]+(?:\.[0-9]+)*$/.test(v.build ?? ""), "Interactive terminal and --build required");
  const device = platform === "android" ? process.env.ANDROID_SERIAL :
    v.simulator ? process.env.IOS_SIMULATOR_ID : process.env.IOS_DEVICE_ID;
  requireValue(device && !device.startsWith("-") && device !== "booted", "Pin an explicit serial or UDID");
  if (platform === "ios") {
    budget(Number(v.hz));
    requireValue(["Animation Hitches", "Core Animation"].includes(v.template) &&
      run("xcrun", "xctrace", "list", "templates").split(/\r?\n/).some(t => t.trim() === v.template),
      "Template unavailable. Check xcrun xctrace list templates.");
  }
  const sdkAdb = path.join(os.homedir(), "Library/Android/sdk/platform-tools/adb");
  const adb = process.env.ADB ?? (fs.existsSync(sdkAdb) ? sdkAdb : "adb");
  const shell = (...argv) => run(adb, "-s", device, argv[0] === "uiautomator" ? "exec-out" : "shell", ...argv);
  if (platform === "android") {
    requireValue(run(adb, "-s", device, "get-state") === "device" &&
      shell("getprop", "ro.kernel.qemu") !== "1" && !device.startsWith("emulator-"), "Physical Android required");
  }
  const runId = randomUUID();
  const dir = v.out ?? process.env.PERF_OUT_DIR ?? path.join("tmp/perf", platform + "-" + runId);
  fs.mkdirSync(path.dirname(dir), { recursive: true, mode: 0o700 });
  fs.mkdirSync(dir, { mode: 0o700 });
  const ui = createInterface({ input: process.stdin, output: process.stderr });
  const cards = [];
  try {
    for (const phase of selected) {
      console.error(phase.name, phase.prepare, "→", phase.taps.join(" → "));
      const action = platform === "android" ? "reset app gfxinfo and tap tabs" : "attach Instruments and follow tap cues";
      const ready = await ui.question("Verify release build, mode, portrait and preparation. Type RUN to " + action + " > ");
      requireValue(ready === "RUN", "Stopped before phase");
      const card = platform === "android" ? await androidPhase(phase, shell, v.build) : await iosPhase(phase, device, v);
      const ok = await ui.question("All transitions visible and correct, no overlays or collisions? Type YES > ");
      card.operatorConfirmed = ok === "YES";
      if (!card.operatorConfirmed) {
        card.issues.push("operator could not confirm transitions");
        card.pass = card.eligible = false;
      }
      cards.push({ ...card, runId, cadenceMs, taps: phase.taps });
      report({ cards }, path.join(dir, "hardware.json"), path.join(dir, "hardware.md"));
      console.error(dir, phase.name, card.eligible ? card.pass ? "PASS" : "FAIL" : "UNVERIFIED");
      requireValue(ok === "YES", "Stopped after unconfirmed transitions");
    }
  } finally {
    ui.close();
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  main(process.argv.slice(2)).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
