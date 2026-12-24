import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { parseGfxinfo, activeHz, gfxWindow } from "../parse-gfxinfo.mjs";
import { parseXctraceHitches } from "../parse-xctrace-hitches.mjs";
import { xmlData } from "../hardware-card.mjs";
import { androidPhase, phases } from "../hardware-sweep.mjs";

const dir = fileURLToPath(new URL("../", import.meta.url));
const dump = (ns, total = ns.length, epoch = 2, first = 1, interval = null) => [
  "Stats since: " + epoch + "ns", "Total frames rendered: " + total, "Janky frames: 1 (12.50%)",
  "Number Missed Vsync: 2", "Number Slow UI thread: 3", "Number Slow issue draw commands: 4",
  "95th gpu percentile: 5ms", "95th percentile: 19ms", "HISTOGRAM: 6ms=1 33ms=2 50ms=1",
  "---PROFILEDATA---", "Flags,FrameCompleted, IntendedVsync," + (interval ? "FrameInterval," : ""),
  ...ns.map((n, i) => {
    const start = (first + i) * 100000000;
    return [0, start + n, start, interval ?? ""].join(",");
  }), "---PROFILEDATA---",
].join("\n");

const trace = hz => '<trace-query-result><node><schema name="hitches-lifetime-interval">' +
  ["start", "duration", "hitch-duration", "refresh-interval"].map(k =>
    "<col><mnemonic>" + k + "</mnemonic></col>").join("") + "</schema>" +
  '<row><start-time>0</start-time><duration id="1" fmt="32 ms">32000000</duration>' +
  '<duration id="2">4000000</duration><uint32 id="3">' + Math.round(1e9 / hz) + "</uint32></row>" +
  '<row><start-time>50000000</start-time><duration ref="1"/><duration ref="2"/><uint32 ref="3"/></row>' +
  "</node></trace-query-result>";

for (const hz of [60, 80, 90, 120, 144, 165, 240]) {
  test(hz + "Hz: classify below and above the real nanosecond boundary", () => {
    const ns = Math.floor(1e9 / hz);
    const card = parseGfxinfo(dump([ns, ns + 1]), hz);
    assert.equal(card.tVsyncMs, 1000 / hz);
    assert.equal(card.jankPct, 50);
    assert.equal(card.p50, ns / 1e6);
    assert.equal(card.p99, (ns + 1) / 1e6);
    assert.equal(card.pass, false);
    assert.equal(parseGfxinfo(dump([ns]), hz).pass, true);
    assert.equal(parseGfxinfo(dump([ns, ns + 1], 2, 2, 1, ns)).jankPct, 50);
  });

  test(hz + "Hz: Xcode mnemonic mapping, repeated duration types and references", () => {
    const card = parseXctraceHitches(trace(hz), { refreshRateHz: hz, durationMs: 2000 });
    assert.equal(card.hitchTimeRatioMsPerSec, 4);
    assert.equal(card.jankPct, null);
    assert.equal(card.p95BudgetRatio, null);
    assert.equal(card.tVsyncMs, 1000 / hz);
    assert.equal(card.p95, 32);
    assert.equal(card.frameCount, 2);
    assert.equal(card.eligible, false);
    assert.equal(card.pass, false);
    assert.equal(card.gpuP95, null);
  });
}

test("strict 2% cutoff, nearest ranks, and independent process counters", () => {
  const samples = [...Array(49).fill(7000000), 18000000];
  const card = parseGfxinfo(dump(samples), 120);
  assert.equal(card.jankPct, 2);
  assert.equal(card.pass, false);
  assert.equal(card.p95, 7);
  assert.equal(card.p95_ms, 19);
  assert.equal(card.janky_pct, 12.5);
  assert.equal(card.frames_over_33_ms, 3);
  assert.equal(card.frames_over_50_ms, 1);
  assert.deepEqual([card.missedVsyncCount, card.slowUiThread, card.slowDrawCommands, card.gpuP95], [2, 3, 4, 5]);
  assert.equal(parseGfxinfo(dump([...samples, 7000000]), 120).pass, true);
  assert.equal(({ name: "feed", ...parseGfxinfo(dump(samples)) }).name, "feed");
});

test("rolling buffer reconciles only overlapping rows from one reset epoch", () => {
  const w = gfxWindow();
  w.add(dump([1, 2], 2));
  const last = dump([2, 3], 3, 2, 2);
  assert.equal(parseGfxinfo(last, 120).eligible, false);
  const card = w.finish(last, { refreshRateHz: 120 });
  assert.equal(card.frameCount, 3);
  assert.equal(card.pass, true);
  assert.equal(w.finish(dump([2, 3], 3, 3, 2), { refreshRateHz: 120 }).eligible, false);
});

test("missing Hz, unknown counter coverage, flags, sentinels and empty frames never pass", () => {
  assert.equal(parseGfxinfo(dump([1])).pass, false);
  assert.throws(() => parseGfxinfo(dump([1]), 0));
  for (const raw of ["", "Total frames rendered: 1", dump([]), dump([1]).replace("0,100000001", "1,100000001"),
    dump([1]).replace("100000001", "9223372036854775807"), dump([0])]) {
    assert.equal(parseGfxinfo(raw, 120).pass, false);
  }
  assert.equal(parseGfxinfo("").frames_over_50_ms, null);
});

test("active Samsung vsync wins over peak, adaptive frame intervals take precedence", () => {
  assert.equal(activeHz("mActiveSfDisplayMode=DisplayMode{id=0, peakRefreshRate=120.00001, vsyncRate=90}"), 90);
  assert.throws(() => activeHz("peakRefreshRate=120"));
  assert.throws(() => activeHz("mActiveMode=fps=60\nmActiveMode=fps=90"));
  const raw = dump([10000000, 10000000], 2, 2, 1, 8333333).replace("100000000,8333333", "100000000,16666667");
  assert.equal(parseGfxinfo(raw, 60).jankPct, 50);
});

test("fail closed on unsupported tables, missing refs, missing rows and simulators", () => {
  const xml = trace(60);
  assert.throws(() => parseXctraceHitches(xml.replace('ref="2"', 'ref="8"')));
  assert.throws(() => parseXctraceHitches(xml.replace("hitches-lifetime-interval", "hitches-summary")));
  const empty = parseXctraceHitches(xml.replace(/<row>.*<\/row>/, ""), { durationMs: 2000, refreshRateHz: 60 });
  assert.equal(empty.p95, null);
  assert.equal(empty.pass, false);
  const sim = parseXctraceHitches(xml.replace("hitches-lifetime", "coreanimation-lifetime"), { simulator: true });
  assert.equal(sim.hitchTimeRatioMsPerSec, null);
  assert.equal(sim.simulator, true);
  assert.equal(sim.pass, false);
  const toc = '<trace-toc><run number="1"><info><summary><duration>1.25</duration></summary></info>' +
    '<data><table schema="hitches-lifetime-interval"/></data></run></trace-toc>';
  assert.deepEqual(xmlData("toc", toc), { table: "hitches-lifetime-interval", durationMs: 1250 });
});

function androidFixture({ reset = true, foreground = true } = {}) {
  const taps = [];
  let now = 5000;
  let resets = 0;
  const nav = ["Chat", "Dashboard", "Connect", "Feed"];
  function shell(...args) {
    const cmd = args.join(" ");
    if (cmd.startsWith("dumpsys package")) return "versionCode=81";
    if (cmd.startsWith("dumpsys window")) return "mCurrentFocus=Window{abc u0 " + (foreground ? "com.hussh.app/" : "other/");
    if (cmd === "wm size") return "Physical size: 1080x2400";
    if (cmd.startsWith("uiautomator")) return "<hierarchy>" + nav.map((n, i) =>
      '<node package="com.hussh.app" text="' + n + '" clickable="true" enabled="true" selected="' +
      (n === (taps.at(-1) ?? "Chat")) + '" bounds="[' + (i * 100) + ',2000][' + (i * 100 + 100) + ',2100]"/>'
    ).join("") + "</hierarchy>";
    if (cmd === "cat /proc/uptime") return String(now / 1000);
    if (cmd === "dumpsys display") return "mActiveSfDisplayMode=DisplayMode{id=0, vsyncRate=120}";
    if (cmd.endsWith(" reset")) { resets++; return ""; }
    if (cmd.startsWith("dumpsys gfxinfo")) return dump(Array(taps.length).fill(6000000), taps.length, reset ? resets + 1 : 1);
    if (cmd.startsWith("input tap")) { taps.push(nav[(args[2] - 50) / 100]); return ""; }
    throw new Error("Unexpected command");
  }
  return { taps, resets: () => resets, shell, wait: ms => { now += ms; } };
}

test("all phases reset and capture separately, ten device-clock switches in order", async () => {
  for (const phase of phases) {
    const f = androidFixture();
    const card = await androidPhase(phase, f.shell, "81", f.wait);
    assert.deepEqual(f.taps, phase.taps);
    assert.equal(f.resets(), 1);
    assert.equal(card.pass, true);
    assert.deepEqual(card.starts, phase.taps.map((_, i) => 5000 + i * 1500));
  }
  assert.equal(phases.find(p => p.name === "tabs").taps.length, 10);
});

test("stop before input on failed reset or wrong foreground", async () => {
  for (const config of [{ reset: false }, { foreground: false }]) {
    const f = androidFixture(config);
    await assert.rejects(androidPhase(phases[0], f.shell, "81", f.wait), /reset|foreground/);
    assert.deepEqual(f.taps, []);
  }
});

test("hardware wrappers are inert without --execute and fail closed on typos", () => {
  for (const platform of ["android", "ios"]) {
    const wrapper = path.join(dir, platform + "-perf-card.sh");
    const opts = { encoding: "utf8", env: { PATH: process.env.PATH, ADB: "/nonexistent" } };
    assert.equal(JSON.parse(execFileSync("zsh", [wrapper, "--hardware", "--dry-run"], opts)).dryRun, true);
    assert.notEqual(spawnSync("zsh", [wrapper, "--hardwar"], opts).status, 0);
  }
});

test("parser CLIs and comparison preserve both sources without leaking raw rows", t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "card-test-"));
  t.after(() => fs.rmSync(tmp, { force: true, recursive: true }));
  for (const [script, raw] of [["parse-gfxinfo", dump([7000000])], ["parse-xctrace-hitches", trace(120)]]) {
    fs.writeFileSync(path.join(tmp, "input"), raw);
    execFileSync(process.execPath, [path.join(dir, script + ".mjs"), "--in", "input", "--name", "feed",
      "--hz", "120", "--out", script, "--md", script + ".md"], { cwd: tmp });
  }
  const data = JSON.parse(execFileSync(process.execPath, [path.join(dir, "summarize-probe-runs.mjs"),
    "--hardware", "parse-gfxinfo", "--hardware", "parse-xctrace-hitches", "--md", "result.md"], { cwd: tmp }));
  assert.deepEqual(data.cards.map(c => c.pass), [true, false]);
  const md = fs.readFileSync(path.join(tmp, "result.md"), "utf8");
  assert.match(md, /feed \| android.*PASS/);
  assert.match(md, /feed \| ios.*UNVERIFIED/);
  assert.doesNotMatch(md, /PROFILEDATA|trace-query-result/);
});

test("off-row targets and overlapping controls cannot substitute for navigation", () => {
  const xml = androidFixture().shell("uiautomator");
  assert.throws(() => xmlData("nav", xml.replace("[0,2000][100,2100]", "[0,1200][100,1300]")));
  assert.throws(() => xmlData("nav", xml.replace("[0,2000][100,2100]", "[0,2000][120,2100]")));
});

test("pre-reset rows and pre-tap animation cannot validate an ignored first tap", async () => {
  const stale = dump([1000], 1, 100000001);
  assert.equal(parseGfxinfo(stale, 120).frameCount, 0);
  const f = androidFixture();
  const shell = (...args) => args.at(-1) === "framestats" ? dump([1000]) : f.shell(...args);
  const card = await androidPhase(phases[0], shell, "81", f.wait);
  assert.equal(card.pass, false);
  assert.ok(card.issues.includes("no new frames at tap 1"));
});

test("unset Core Animation hitch duration stays unknown and never becomes zero", () => {
  const xml = trace(120).replace("hitches-lifetime", "coreanimation-lifetime").replace(">4000000<", "><");
  const card = parseXctraceHitches(xml, { durationMs: 1000 });
  assert.equal(card.hitchTimeRatioMsPerSec, null);
  assert.equal(card.p95, 32);
  assert.equal(card.eligible, false);
});
