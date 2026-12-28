import type { Page } from "@playwright/test";

// Strict timing is opt-in. Neither the flag nor the measured rate proves hardware acceleration.
export const strictSingleFrame = process.env.STRICT_SINGLE_FRAME === "1";
export const launchOptions = strictSingleFrame ? {} : { args: ["--disable-gpu"] };

// A calibrated callback cadence describes this browser session. It cannot infer
// panel capability when the OS or browser caps delivery below native refresh.
export function frameBudget(hz: number, strict = strictSingleFrame) {
  if (!Number.isFinite(hz) || hz <= 0 || !Number.isFinite(2000 / hz)) throw new Error("Invalid refresh rate");
  const period = 1000 / hz;
  return {
    hz, period, strict,
    // Idle software Chromium varied by ~2 ms at 120 Hz. Bound that allowance
    // by a quarter period, never scale it up with the observed workload.
    p95: period + 0.2 + Math.min(2, period / 4),
    single: period + 0.2 + Math.min(1, period / 8),
    mean: hz === 60 ? 16.8 : hz === 120 ? 8.5 : period + 0.2,
    hitch: hz === 60 ? 33.4 : hz === 120 ? 16.8 : 2 * period,
  };
}

// A single delayed idle tick or noisy short span must not set the target.
// Three independent 20-interval windows bound timestamp error at each end.
export function idleRate(samples: number[]) {
  if (samples.length !== 60 || samples.some(ms => !Number.isFinite(ms) || ms <= 0))
    throw new Error("Invalid calibration");
  const windows = [0, 20, 40].map(start =>
    samples.slice(start, start + 20).reduce((sum, ms) => sum + ms, 0) / 20);
  return 1000 / windows.sort((a, b) => a - b)[1]!;
}

export async function calibrateRefresh(page: Page, override = process.env.E2E_TARGET_REFRESH_HZ) {
  const samples = await page.evaluate(async () => {
    if (document.visibilityState !== "visible") throw new Error("Refresh calibration requires a visible page");
    const tick = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
    await document.fonts.ready;
    const samples = [];
    await tick();
    let last = await tick();
    for (let i = 0; i < 60; i++) {
      const now = await tick();
      samples.push(now - last);
      last = now;
    }
    return samples;
  });
  const measuredHz = idleRate(samples);
  const detected = Math.round(measuredHz);
  const budget = frameBudget(override === undefined ? detected : Number(override));
  return { budget, measuredHz, idleFrames: samples, source: override === undefined ? "idle-rAF" : "override" };
}

export type Cadence = Awaited<ReturnType<typeof calibrateRefresh>>;

export function frameIssues(frames: number[], budget: ReturnType<typeof frameBudget>) {
  if (!frames.length || frames.some(ms => !Number.isFinite(ms) || ms <= 0)) return ["invalid frame sample"];
  const issues = [];
  if (frames.reduce((sum, ms) => sum + ms, 0) / frames.length - budget.mean > 1e-6) issues.push("mean interval");
  if (frames.some(ms => ms - budget.hitch > 1e-6)) issues.push("frame hitch");
  // Nearest-rank p95 in linear time. Use every interval, including outliers.
  const late = frames.filter(ms => ms - budget.p95 > 1e-6).length;
  if (late > Math.floor(frames.length / 20)) issues.push("p95 interval");
  // A delayed callback can borrow time from its neighbour, but two late
  // intervals must never hide in the mean or below the p95 cutoff.
  if (frames.some((ms, i) => i > 0 && frames[i - 1]! + ms - 2 * budget.single > 1e-6))
    issues.push("frame burst");
  if (budget.strict && frames.some(ms => ms - budget.single > 1e-6)) issues.push("missed frame budget");
  return issues;
}

function startCraftProbe() {
  const required = ["layout-shift", "longtask", "long-animation-frame"];
  if (!required.every(type => PerformanceObserver.supportedEntryTypes.includes(type)))
    throw new Error("Missing Chromium layout, task or long animation frame telemetry");
  const shifts: number[] = [];
  const tasks: number[] = [];
  let forcedLayoutMs = 0;
  let cls = 0;
  let start = 0;
  let last = 0;
  let score = 0;
  const recordEntries = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      if (entry.entryType === "longtask") { tasks.push(entry.duration); continue; }
      if (entry.entryType === "long-animation-frame") {
        // Only script-attributed sync work in long frames is observable here.
        const { scripts } = entry as PerformanceEntry & { scripts: { forcedStyleAndLayoutDuration: number }[] };
        forcedLayoutMs += scripts.reduce((sum, script) => sum + script.forcedStyleAndLayoutDuration, 0);
        continue;
      }
      const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
      shifts.push(shift.value);
      if (shift.hadRecentInput) continue;
      if (!score || entry.startTime - last >= 1000 || entry.startTime - start >= 5000) {
        score = 0;
        start = entry.startTime;
      }
      score += shift.value;
      cls = Math.max(cls, score);
      last = entry.startTime;
    }
  };
  const perf = new PerformanceObserver(list => recordEntries(list.getEntries()));
  perf.observe({ entryTypes: required });

  const frames: number[] = [];
  let previous: number | undefined;
  let preInputMs: number | undefined;
  let prime!: () => void;
  const ready = new Promise<void>(resolve => { prime = resolve; });
  const properties = new Set<string>();
  const allowed = new Set(["transform", "translate", "rotate", "scale", "opacity"]);
  const metadata = new Set(["offset", "computedOffset", "easing", "composite"]);
  const seen = new Set<string>();
  const record = (property: string) => {
    if (allowed.has(property)) seen.add(property);
    if (!allowed.has(property)) properties.add(property.startsWith("--") ? "custom-property" : property);
  };
  const inspected = new WeakSet<KeyframeEffect>();
  const inspect = (animation: Animation) => {
    if (!(animation.effect instanceof KeyframeEffect) || inspected.has(animation.effect)) return;
    inspected.add(animation.effect);
    for (const frame of animation.effect.getKeyframes()) {
      for (const key of Object.keys(frame)) {
        if (!metadata.has(key)) record(key.replace(/[A-Z]/g, letter => "-" + letter.toLowerCase()));
      }
    }
  };
  const transition = (event: TransitionEvent) => record(event.propertyName);
  const animations = () => document.getAnimations().forEach(inspect);
  // Compare document-timeline motion with elapsed time, independent of easing
  // and the number of callbacks. Exclude scroll timelines and paused effects.
  const clocks = new WeakMap<Animation, { now: number; time: number; rate: number }>();
  let clockChecks = 0;
  let clockDriftMs = 0;
  const sampleAnimation = (animation: Animation, now: number) => {
    inspect(animation);
    const time = animation.currentTime;
    if (animation.timeline !== document.timeline || animation.pending ||
        animation.playState !== "running" || typeof time !== "number") {
      clocks.delete(animation);
      return;
    }
    const rate = animation.playbackRate;
    const last = clocks.get(animation);
    if (last && last.rate === rate) {
      clockChecks++;
      clockDriftMs = Math.max(clockDriftMs, Math.abs(time - last.time - (now - last.now) * rate));
    }
    clocks.set(animation, { now, time, rate });
  };
  document.addEventListener("transitionrun", transition, true);
  document.addEventListener("animationstart", animations, true);

  // Count live elements at mutation checkpoints. Never read frame geometry.
  const elements = document.getElementsByTagName("*");
  let peak = elements.length;
  const sample = () => { peak = Math.max(peak, elements.length); };
  const observer = new MutationObserver(sample);
  observer.observe(document, { childList: true, subtree: true });
  let frame = 0;
  const tick = (now: number) => {
    // After a quiet pane the first delivered timestamp can be from an
    // earlier vsync. Observe a full idle interval before releasing the driver.
    // Record it separately. All intervals from readiness onward are gated.
    if (previous !== undefined) {
      if (preInputMs === undefined) {
        preInputMs = now - previous;
        prime();
      } else frames.push(now - previous);
    }
    previous = now;
    for (const animation of document.getAnimations()) sampleAnimation(animation, now);
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  const stop = () => {
    cancelAnimationFrame(frame);
    observer.disconnect();
    recordEntries(perf.takeRecords());
    perf.disconnect();
    document.removeEventListener("transitionrun", transition, true);
    document.removeEventListener("animationstart", animations, true);
    animations();
    sample();
    return { cls, shifts, tasks, forcedLayoutMs, clockChecks, clockDriftMs,
      frames, preInputMs, seen: [...seen], properties: [...properties].sort(), peak, nodes: elements.length };
  };
  return { ready, stop };
}

export async function trackTransition(page: Page, change: () => Promise<void>) {
  const probe = await page.evaluateHandle(startCraftProbe);
  let stopped = false;
  try {
    // Prime the first timestamp before any interaction, including touchStart.
    await probe.evaluate(state => state.ready);
    await change();
    await page.evaluate(async () => {
      const next = () => new Promise<number>(resolve => requestAnimationFrame(resolve));
      const start = await next();
      for (let i = 0; ; i++) {
        const elapsed = (await next()) - start;
        if (i < 2 || elapsed < 100) continue;
        if (!document.getAnimations().some(a => a.playState === "running" &&
          Number.isFinite(a.effect?.getComputedTiming().endTime))) break;
        if (elapsed > 1000) throw new Error("Transition did not settle within one second");
      }
    });
    const sample = await probe.evaluate(state => state.stop());
    stopped = true;
    return sample;
  } finally {
    if (!stopped) await probe.evaluate(state => state.stop()).catch(() => undefined);
    await probe.dispose();
  }
}

type Transition = Awaited<ReturnType<typeof trackTransition>>;
export function transitionIssues(sample: Transition, cadence: Cadence) {
  const issues = frameIssues(sample.frames, cadence.budget);
  if (sample.tasks.length) issues.push("long task");
  if (sample.cls > 0) issues.push("CLS");
  if (sample.shifts.some(value => value > 0)) issues.push("layout shift");
  if (sample.forcedLayoutMs > 0) issues.push("forced layout in long frame");
  if (sample.clockDriftMs > 1) issues.push("animation clock drift");
  if (sample.properties.length) issues.push("non-compositor animation");
  return issues;
}

// Compare the same route and theme after a warm lap. Include retained panes
// and portals, but never infer heap usage from the attached element count.
export function growthIssues(endpoints: number[]) {
  if (endpoints.length < 3) return ["missing DOM checkpoints"];
  return endpoints.some(n => n > endpoints[0]!) ? ["retained DOM growth"] : [];
}

export async function repeatDeck(page: Page, cadence: Cadence, visit: (key: PrimaryTab) => Promise<void>,
  order: PrimaryTab[]) {
  const initial = await page.evaluate(() => ({
    dark: matchMedia("(prefers-color-scheme: dark)").matches,
    color: getComputedStyle(document.body).backgroundColor, origin: performance.timeOrigin,
  }));
  const endpoints = [await page.evaluate(() => document.getElementsByTagName("*").length)];
  const laps = [];
  for (let lap = 0; lap < 2; lap++) {
    const sample = await trackTransition(page, async () => {
      for (const key of order) await visit(key);
      for (const dark of [!initial.dark, initial.dark]) {
        await page.emulateMedia({ colorScheme: dark ? "dark" : "light" });
        await page.waitForFunction(({ initial, dark }) => {
          const same = getComputedStyle(document.body).backgroundColor === initial.color;
          return performance.timeOrigin === initial.origin && same === (dark === initial.dark) &&
            matchMedia("(prefers-color-scheme: dark)").matches === dark;
        }, { initial, dark }, { timeout: 1500 });
      }
    });
    endpoints.push(sample.nodes);
    laps.push(sample);
  }
  return { endpoints, laps, issues: [...growthIssues(endpoints), ...laps.flatMap(s => transitionIssues(s, cadence))] };
}

/** Mirrors the primary deck's public DOM contracts. No imports, identity or network. */
export const primaryTabs = {
  chat: "nav-chat",
  dashboard: "nav-one-dashboard",
  connect: "nav-connect",
  feed: "nav-one-feed",
} as const;
export type PrimaryTab = keyof typeof primaryTabs;

export function offlineShell() {
  const tabs = Object.entries(primaryTabs);
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width">
    <style>
      * { box-sizing:border-box }
      body { margin:0; background:#f6f7fa; color:#172033; font:16px system-ui }
      .dark body { background:#14151a; color:#fff }
      header, main, nav { max-width:780px; margin:auto; padding:16px }
      header, nav { display:flex; justify-content:space-between }
      button { padding:10px; min-height:44px; background:#e8e9ee; border:0; border-radius:10px }
      [aria-checked=true],button:active { background:#1356af; color:white }
      article { border-radius:22px; background:#8882; padding:12px }
    </style></head><body>
    <header data-app-top-bar data-testid="top-app-bar-row">
      <button>Menu</button><span>One</span><button>Account</button>
    </header>
    <main>${tabs.map(([id], i) => `<section data-retained-tab-pane="${id}" ${i ? "hidden" : ""}>
      <article data-ui-role="grouped-card"><h1>${id}</h1><button>Details</button></article>
    </section>`).join("")}</main>
    <nav data-app-bottom-nav role="radiogroup">${tabs.map(([id, key], i) =>
      `<button role="radio" aria-checked="${!i}" data-tour-id="${key}">${id}</button>`).join("")}</nav>
    <script>
      const media = matchMedia("(prefers-color-scheme: dark)");
      function paint() { document.documentElement.classList.toggle("dark", media.matches); }
      media.addEventListener("change", paint);
      paint();
      const radios = [...document.querySelectorAll('[role="radio"]')];
      const panes = document.querySelectorAll('[data-retained-tab-pane]');
      radios.forEach((button, index) => button.addEventListener("click", () => {
        radios.forEach(node => node.setAttribute("aria-checked", String(node === button)));
        panes.forEach((node,i) => node.hidden = i !== index);
      }));
    </script></body></html>`;
}
