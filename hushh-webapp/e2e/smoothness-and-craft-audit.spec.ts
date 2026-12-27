import { expect, test, type Page } from "@playwright/test";
import { offlineShell, primaryTabs, type PrimaryTab } from "./fixtures/smoothness-and-craft";

// Set PLAYWRIGHT_BASE_URL to an unlocked primary view in a system-theme browser context.
// Never replace inaccessible live routes with the offline control.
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

// Browser-owned timing. Long tasks and shifts are sampled only after the shell is ready.
function observe() {
  const required = ["layout-shift", "longtask"];
  if (!required.every(type => PerformanceObserver.supportedEntryTypes.includes(type)))
    throw new Error("This audit needs Chromium layout-shift and longtask entries");
  const shifts: number[] = [];
  const tasks: number[] = [];
  const frames: number[] = [];
  let previous = 0;
  let frame = 0;
  let cls = 0;
  let start = 0;
  let last = 0;
  let score = 0;
  const record = (entries: PerformanceEntry[]) => {
    for (const entry of entries) {
      if (entry.entryType === "longtask") { tasks.push(entry.duration); continue; }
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
  const observer = new PerformanceObserver(list => record(list.getEntries()));
  observer.observe({ entryTypes: required });
  const tick = (now: number) => {
    if (previous) frames.push(now - previous);
    previous = now;
    frame = requestAnimationFrame(tick);
  };
  frame = requestAnimationFrame(tick);
  return { result: new Promise<Metrics>(resolve => {
    const stop = () => {
      cancelAnimationFrame(frame);
      document.removeEventListener("craft-stop", stop);
      record(observer.takeRecords());
      observer.disconnect();
      resolve({ cls, tasks, shifts, frames });
    };
    document.addEventListener("craft-stop", stop);
  }) };
}

type Metrics = { cls: number; tasks: number[]; shifts: number[]; frames: number[] };

async function measure(page: Page, change: () => Promise<void>) {
  // A handle preserves the active observer without storing state on the application.
  const probe = await page.evaluateHandle(observe);
  try {
    await change();
    await page.evaluate(() => new Promise<void>(resolve => {
      requestAnimationFrame(() => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }));
    return await probe.evaluate(async obj => {
      document.dispatchEvent(new Event("craft-stop"));
      return obj.result;
    });
  } finally {
    await probe.dispose();
  }
}

function performanceViolations(metrics: Metrics) {
  const issues = [];
  if (!metrics.frames.length) issues.push("missing frames");
  if (metrics.frames.some(ms => ms > 50)) issues.push("frame stall");
  // Allow quantization of rAF timestamps around the 16.67 ms budget.
  if (metrics.frames.reduce((sum, ms) => sum + ms, 0) > 16.8 * metrics.frames.length)
    issues.push("below 60 Hz cadence");
  if (metrics.tasks.length) issues.push("long task");
  if (metrics.cls > 0.01) issues.push("CLS");
  return issues;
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
      if (target) await page.goto(target, { waitUntil: "domcontentloaded" });
      else await page.setContent(offlineShell());
      await expect(page.locator(bar)).toBeVisible();
      await expect(page.locator(pane)).toHaveCount(1);
      await page.evaluate(() => document.fonts.ready.then(() => undefined));
      await expect.poll(() => page.evaluate(() => document.documentElement.classList.contains("dark")))
        .toBe(theme === "dark");
      const active = await page.locator(pane).getAttribute("data-retained-tab-pane");
      const keys = Object.keys(primaryTabs) as PrimaryTab[];
      expect(keys).toContain(active);
      const steps = [];
      let checked = 0;
      for (const key of [...keys.filter(k => k !== active), active as PrimaryTab]) {
        const metrics = await measure(page, () => switchTab(page, key));
        const geometry = await shape(page);
        checked += geometry.pairs;
        steps.push({ key, metrics, geometry });
        expect.soft(geometry.violations, key).toEqual([]);
        expect.soft(performanceViolations(metrics), key).toEqual([]);
      }
      expect(checked, "No nested controls audited").toBeGreaterThan(0);
      for (const appearance of [theme === "dark" ? "light" : "dark", theme] as const) {
        const metrics = await measure(page, async () => {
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
        expect.soft(performanceViolations(metrics)).toEqual([]);
      }
      await info.attach("craft-metrics", { body: JSON.stringify(steps), contentType: "application/json" });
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
  const metrics = await measure(page, async () => {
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
  expect(performanceViolations(metrics)).toEqual(expect.arrayContaining(["long task", "CLS"]));
  expect(errors.sort()).toEqual(["console", "pageerror"]);
});

test("offline control rejects a tab with no pressed feedback", async ({ page }) => {
  await page.setContent(offlineShell());
  await page.addStyleTag({ content: 'nav button { background: silver !important; color: black !important }' });
  expect(await pressTab(page, "feed")).toBe(false);
  // A successful navigation alone cannot satisfy the feedback check.
  await expect(page.locator(tab("feed"))).toHaveAttribute("aria-checked", "true");
});
