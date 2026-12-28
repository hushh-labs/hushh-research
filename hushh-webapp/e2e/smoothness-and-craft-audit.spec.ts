import { expect, test, type Page } from "@playwright/test";
import {
  calibrateRefresh, frameBudget, frameIssues, growthIssues, idleRate, launchOptions, offlineShell, primaryTabs,
  repeatDeck, trackTransition, transitionIssues, type PrimaryTab,
} from "./fixtures/smoothness-and-craft";

// Set PLAYWRIGHT_BASE_URL to an unlocked primary view in a system-theme browser context.
// Never replace inaccessible live routes with the offline control.
test.use({ launchOptions });
const target = process.env.PLAYWRIGHT_BASE_URL?.trim();
const bar = '[data-app-top-bar] [data-testid="top-app-bar-row"], [data-app-top-bar][data-testid="top-app-bar-row"]';
const pane = "[data-retained-tab-pane]:not([hidden]):not([inert])";
const tab = (key: PrimaryTab) => `[data-app-bottom-nav] [role="radio"][data-tour-id="${primaryTabs[key]}"]`;

function errorsOn(page: Page) {
  const errors: string[] = [];
  // Keep console content and owner data out of the artifact.
  page.on("console", msg => { if (msg.type() === "error") errors.push("console"); });
  page.on("pageerror", () => errors.push("pageerror"));
  return errors;
}

async function shape(page: Page) {
  return page.evaluate(({ bar, pane }) => {
    const violations: string[] = [];
    const visible = (el: Element) => {
      const r = el.getBoundingClientRect();
      return !!(r.width && r.height) && getComputedStyle(el).visibility === "visible" &&
        !el.closest("[inert],[hidden]");
    };
    const visibleNodes = (selector: string) => [...document.querySelectorAll(selector)].filter(visible);
    const bars = visibleNodes(bar);
    const roots = visibleNodes(pane);
    if (bars.length !== 1 || roots.length !== 1) violations.push("missing or ambiguous shell");
    const width = document.documentElement.clientWidth;
    const bounds = bars[0]?.getBoundingClientRect();
    const drift = bounds ? Math.abs(bounds.left - (width - bounds.right)) : null;
    if (drift === null || drift > 2) violations.push("asymmetry");
    if ([document.documentElement, document.body, ...bars, ...roots, ...visibleNodes('[data-app-scroll-root="true"]')]
      .some(el => el.scrollWidth > el.clientWidth)) violations.push("overflow");
    if (visibleNodes("select").length) violations.push("native select");

    const containers = '[data-ui-role="grouped-card"], [role="radiogroup"], [data-slot="card"]';
    let pairs = 0;
    for (const control of visibleNodes('button, a[href], [role="radio"], [role="button"]')) {
      const group = control.parentElement?.closest(containers);
      if (!group) continue;
      const outer = getComputedStyle(group);
      const inner = getComputedStyle(control);
      const corners = ["borderTopLeftRadius", "borderTopRightRadius", "borderBottomLeftRadius", "borderBottomRightRadius"] as const;
      if (corners.every(key => outer[key] === "0px")) continue;
      const radius = (value: string, el: Element) => {
        const rect = el.getBoundingClientRect();
        const limit = Math.min(rect.width, rect.height);
        return Math.min(limit / 2, parseFloat(value) * (value.endsWith("%") ? limit / 100 : 1));
      };
      pairs++;
      if (corners.some(key => radius(inner[key], control) > radius(outer[key], group)))
        violations.push("inner radius");
    }
    return { drift, pairs, violations };
  }, { bar, pane });
}

async function pressTab(page: Page, key: PrimaryTab) {
  const button = page.locator(tab(key));
  await expect(button).toBeVisible();
  await button.hover();
  const feedback = await button.evaluateHandle(el => {
    const sample = () => [el, ...el.querySelectorAll("span,svg")].map(node => {
      const s = getComputedStyle(node);
      return [s.backgroundColor, s.color, s.opacity, s.transform, s.scale, s.boxShadow].join("/");
    }).join("|");
    const before = sample();
    return { result: new Promise<boolean>(resolve => {
      const timeout = setTimeout(() => resolve(false), 1000);
      el.addEventListener("pointerdown", () => requestAnimationFrame(() => {
        clearTimeout(timeout);
        resolve(sample() !== before);
      }), { once: true, capture: true });
    }) };
  });
  await page.mouse.down();
  try {
    return await feedback.evaluate(obj => obj.result);
  } finally {
    await page.mouse.up();
    await feedback.dispose();
  }
}

async function switchTab(page: Page, key: PrimaryTab) {
  expect(await pressTab(page, key), "No first-frame pressed feedback").toBe(true);
  await expect(page.locator(tab(key))).toHaveAttribute("aria-checked", "true");
  await expect(page.locator(`${pane}[data-retained-tab-pane="${key}"]`)).toBeVisible();
}

for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    test(`craft ${target ? "target" : "offline control"} ${width} ${theme}`, async ({ page }, info) => {
      const errors = errorsOn(page);
      await page.setViewportSize({ width, height: 844 });
      await page.emulateMedia({ colorScheme: theme });
      let entryTiming;
      if (target) await page.goto(target, { waitUntil: "domcontentloaded" });
      else {
        await page.setContent(offlineShell());
        await page.evaluate(() => {
          const entry = document.createElement("button");
          entry.textContent = "Enter fixture";
          entry.onclick = () => entry.remove();
          document.body.prepend(entry);
        });
        // Model fixture entry separately, as in the exchange unlock. Keep its
        // raw cold frames in evidence. Do not press any tab before calibration.
        entryTiming = await trackTransition(page, () =>
          page.getByRole("button", { name: "Enter fixture" }).click());
      }
      await expect(page.locator(bar)).toBeVisible();
      await expect(page.locator(pane)).toHaveCount(1);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(theme === "dark");
      const active = await page.locator(pane).getAttribute("data-retained-tab-pane");
      const keys = Object.keys(primaryTabs) as PrimaryTab[];
      expect(keys).toContain(active);
      const cadence = await calibrateRefresh(page);
      const steps = [];
      let checked = 0;
      const order = [...keys.filter(k => k !== active), active as PrimaryTab];
      for (const key of order) {
        const metrics = await trackTransition(page, () => switchTab(page, key));
        const geometry = await shape(page);
        checked += geometry.pairs;
        steps.push({ key, metrics, geometry });
        expect.soft(geometry.violations, key).toEqual([]);
        expect.soft(transitionIssues(metrics, cadence), key).toEqual([]);
      }
      expect(checked, "No nested controls audited").toBeGreaterThan(0);
      for (const appearance of [theme === "dark" ? "light" : "dark", theme] as const) {
        const metrics = await trackTransition(page, async () => {
          const feedback = await page.evaluateHandle(() => {
            const media = matchMedia("(prefers-color-scheme: dark)");
            const previous = getComputedStyle(document.body).backgroundColor;
            return { result: new Promise<boolean>(resolve => {
              const timeout = setTimeout(() => resolve(false), 1000);
              media.addEventListener("change", () => requestAnimationFrame(() => {
                clearTimeout(timeout);
                resolve(document.documentElement.classList.contains("dark") === media.matches &&
                  getComputedStyle(document.body).backgroundColor !== previous);
              }), { once: true });
            }) };
          });
          try {
            await page.emulateMedia({ colorScheme: appearance });
            expect(await feedback.evaluate(obj => obj.result), "No first-frame theme feedback").toBe(true);
          } finally {
            await feedback.dispose();
          }
        });
        const geometry = await shape(page);
        steps.push({ appearance, metrics, geometry });
        expect.soft(geometry.violations).toEqual([]);
        expect.soft(transitionIssues(metrics, cadence)).toEqual([]);
      }
      const cycles = await repeatDeck(page, cadence, key => switchTab(page, key), order);
      await info.attach("craft-metrics", { body: JSON.stringify({ cadence, entryTiming, steps, cycles }), contentType: "application/json" });
      expect(cycles.issues).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

test("offline control rejects broken geometry, timing and browser errors", async ({ page }) => {
  const errors = errorsOn(page);
  await page.setContent(offlineShell());
  // Chromium excludes shifts for 500ms after the initial viewport resize.
  await page.evaluate(() => new Promise<void>(resolve => setTimeout(resolve, 550)));
  // A shift requires visible content and a previously painted position.
  await page.locator("main").evaluate(el => {
    const block = document.createElement("div");
    block.style.font = "32px system-ui";
    block.textContent = "Shift control ".repeat(32);
    el.prepend(block);
  });
  await page.evaluate(() => new Promise<void>(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
  const cadence = await calibrateRefresh(page);
  const metrics = await trackTransition(page, async () => {
    await page.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => {
      document.querySelector("header")!.style.transform = "translateX(5px)";
      document.querySelector("article")!.style.borderRadius = "4px";
      document.querySelector("article")!.append(document.createElement("select"));
      document.querySelector("main")!.style.paddingTop = "156px";
      console.error("Synthetic offline diagnostic");
      queueMicrotask(() => { throw new Error("Synthetic offline exception"); });
      const until = performance.now() + 60;
      while (performance.now() < until) { /* One deliberately long task in this isolated control. */ }
      resolve();
    })));
  });
  await page.evaluate(() => { document.body.style.width = "150vw"; });
  expect((await shape(page)).violations).toEqual(expect.arrayContaining(["overflow", "native select", "asymmetry", "inner radius"]));
  expect(metrics.tasks.some(ms => ms >= 50)).toBe(true);
  expect(transitionIssues(metrics, cadence)).toEqual(expect.arrayContaining(["long task", "frame hitch", "CLS"]));
  expect(errors.sort()).toEqual(["console", "pageerror"]);
});

test("offline control rejects a tab with no pressed feedback", async ({ page }) => {
  await page.setContent(offlineShell());
  await page.addStyleTag({ content: 'nav button { background: silver !important; color: black !important }' });
  expect(await pressTab(page, "feed")).toBe(false);
  // A successful navigation alone cannot satisfy the feedback check.
  await expect(page.locator(tab("feed"))).toHaveAttribute("aria-checked", "true");
});

test("refresh controls exercise clean and faulty transitions without claiming panel speed", async ({ page }) => {
  await page.setContent(offlineShell());
  const cadence = await calibrateRefresh(page);
  const { budget } = cadence;
  // Run an actual transition. Evaluate the same timing contract at exact virtual
  // cadences independently of whatever callback rate this runner delivered.
  const animate = (frames: Keyframe[]) => trackTransition(page, async () => {
    await page.locator("header").evaluate(async (el, keys) => {
      await el.animate(keys, { duration: 120 }).finished;
    }, frames);
  });
  const clean = await animate([
    { transform: "translateY(2px)", opacity: 0.8 }, { transform: "translateY(0)", opacity: 1 },
  ]);
  expect(clean.seen.sort()).toEqual(["opacity", "transform"]);
  expect(clean.properties).toEqual([]);
  expect(clean.clockChecks).toBeGreaterThan(0);
  expect(clean.clockDriftMs).toBeLessThanOrEqual(1);
  const fixedStep = await trackTransition(page, async () => {
    await page.locator("header").evaluate(async el => {
      const animation = el.animate([{ opacity: 0.9 }, { opacity: 1 }], 1000);
      await animation.ready;
      for (let i = 1; i <= 5; i++) {
        await new Promise(requestAnimationFrame);
        animation.currentTime = i; // Intentionally advance one ms per callback.
      }
      animation.cancel();
    });
  });
  expect(transitionIssues(fixedStep, cadence)).toContain("animation clock drift");
  const rates = new Set([60, 90, 120, 144, 165, 240, budget.hz]);
  for (const hz of rates) {
    const limit = frameBudget(hz);
    const frames = Array.from({ length: 60 }, () => 1000 / hz);
    const idle = [...frames];
    idle[0] = 3 * limit.period;
    expect(idleRate(idle)).toBeCloseTo(hz);
    expect(transitionIssues({ ...clean, frames }, { ...cadence, budget: limit })).toEqual([]);
    expect(frameIssues([...frames, limit.hitch + 1], limit)).toContain("frame hitch");
  }
  const mixed = [...Array<number>(60).fill(1000 / 120), 12];
  expect(frameIssues(mixed, frameBudget(60))).toEqual([]);
  const ci = frameBudget(120, false);
  const strict = frameBudget(120, true);
  expect(frameIssues(mixed, ci)).toEqual(["frame burst"]);
  expect(frameIssues(mixed, strict)).toContain("missed frame budget");
  const isolated = [...mixed.slice(0, 60), 10.3];
  expect(frameIssues(isolated, ci)).toEqual([]);
  expect(frameIssues(isolated, strict)).toEqual(["missed frame budget"]);
  expect(frameIssues([6.7, 10, 6.7, 10], ci)).toEqual([]);
  expect(frameIssues([...mixed.slice(0, 60), 10, 10], ci)).toEqual(["frame burst"]);
  const tail = [...mixed.slice(0, 48), ...Array<number[]>(4).fill([7, 11, 7]).flat()];
  expect(frameIssues(tail, ci)).toEqual(["p95 interval"]);
  expect(transitionIssues({ ...clean, forcedLayoutMs: 2 }, cadence)).toContain("forced layout in long frame");
  expect(transitionIssues({ ...clean, shifts: [0.001] }, cadence)).toContain("layout shift");
  expect(frameIssues([16.81], frameBudget(60))).toContain("mean interval");
  expect(frameIssues([8.51], frameBudget(120))).toContain("mean interval");
  expect(frameIssues([], budget)).toContain("invalid frame sample");
  expect(frameIssues([NaN], budget)).toContain("invalid frame sample");
  for (const hz of [NaN, Infinity, 0, -1]) expect(() => frameBudget(hz)).toThrow("Invalid refresh");
  const bad = await animate([
    { width: "120px", height: "44px", top: "0px", left: "0px" },
    { width: "140px", height: "48px", top: "3px", left: "2px" },
  ]);
  expect(transitionIssues(bad, cadence)).toContain("non-compositor animation");
  expect(bad.properties).toEqual(["height", "left", "top", "width"]);
  const counts = [bad.nodes];
  for (let i = 0; i < 2; i++) {
    const sample = await trackTransition(page, async () => {
      await page.evaluate(() => { document.body.append(document.createElement("template")); });
    });
    counts.push(sample.nodes);
  }
  expect(growthIssues(counts)).toEqual(["retained DOM growth"]);
});
