import { calibrateRefresh, repeatDeck, trackTransition, transitionIssues } from "./smoothness-and-craft";
import { expect, test, type Locator, type Page } from "@playwright/test";

type LayoutWindow = Window & { readPrimaryTabCLS?: (reset?: boolean) => number };

// Keep only the maximum session score. No layout-shift source nodes or application text.
function observeLayout() {
  const target = window as LayoutWindow;
  if (target.readPrimaryTabCLS || !PerformanceObserver.supportedEntryTypes.includes("layout-shift")) return;
  let start = 0;
  let last = 0;
  let total = 0;
  let maximum = 0;
  function accumulate(entries: PerformanceEntry[]) {
    for (const entry of entries) {
      const shift = entry as PerformanceEntry & { hadRecentInput: boolean; value: number };
      if (shift.hadRecentInput) continue;
      if (!total || shift.startTime - last >= 1000 || shift.startTime - start >= 5000) {
        start = shift.startTime;
        total = 0;
      }
      last = shift.startTime;
      total += shift.value;
      maximum = Math.max(maximum, total);
    }
  }
  const observer = new PerformanceObserver(list => accumulate(list.getEntries()));
  observer.observe({ type: "layout-shift", buffered: true });
  target.readPrimaryTabCLS = (reset = false) => {
    accumulate(observer.takeRecords());
    if (reset) maximum = total = 0;
    return maximum;
  };
}

export async function installLayoutProbe(page: Page) {
  await page.addInitScript(observeLayout);
  // setContent fixtures retain the current window instead of navigating.
  await page.evaluate(observeLayout);
}

// The production SegmentedPill selects the release slot, not a page-body swipe.
async function scrubNavigation(page: Page, from: Locator, to: Locator) {
  const [a, b] = await Promise.all([from.boundingBox(), to.boundingBox()]);
  if (!a || !b) throw new Error("Missing navigation gesture target");
  const x = a.x + a.width / 2;
  const dx = b.x + b.width / 2 - x;
  const y = a.y + a.height / 2;
  expect(Math.abs(dx)).toBeGreaterThan(10);
  const session = await page.context().newCDPSession(page);
  try {
    await session.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x, y }] });
    for (let i = 1; i <= 6; i++) {
      await session.send("Input.dispatchTouchEvent", {
        type: "touchMove", touchPoints: [{ x: x + dx * i / 6, y }],
      });
    }
    await session.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await session.detach();
  }
}

const primary = [
  ["One", "chat"], ["Dashboard", "dashboard"], ["Connect", "connect"], ["Feed", "feed"],
] as const;

export async function verifyLayout(page: Page) {
  const pill = page.locator(".kai-bottom-nav-pill");
  const tab = (name: string) => pill.getByRole("radio", { name: new RegExp(`^${name}(?:,|$)`) });
  const bar = page.locator("[data-app-top-bar]").getByTestId("top-app-bar-row");
  await expect(pill).toBeVisible();
  const viewport = page.viewportSize();
  if (!viewport) throw new Error("A fixed test viewport is required");
  const mobile = viewport.width <= 600;
  const origin = await page.evaluate(async () => {
    await document.fonts.ready;
    const read = (window as LayoutWindow).readPrimaryTabCLS;
    if (!read) throw new Error("Chromium layout-shift observation is required");
    read(true);
    return performance.timeOrigin;
  });
  const cadence = await calibrateRefresh(page);
  const samples = [];
  for (const [name, slot] of primary) {
    const radio = tab(name);
    await expect(radio).toBeVisible();
    const sample = await trackTransition(page, async () => {
      if (mobile && name === "Dashboard") await scrubNavigation(page, tab("One"), radio);
      else if (mobile) await radio.tap();
      else await radio.click();
    });
    samples.push({ slot, sample });
    expect.soft(transitionIssues(sample, cadence), name).toEqual([]);
    await expect(radio).toHaveAttribute("aria-checked", "true");
    await expect(pill.locator('[role="radio"][aria-checked="true"]')).toHaveCount(1);
    const pane = page.locator(`[data-retained-tab-pane="${slot}"] [data-app-scroll-root="true"]`);
    await expect(pane).toBeVisible();
    await expect(bar).toBeVisible();
    // Include delayed shifts beyond the 500 ms recent-input exclusion.
    await page.evaluate(async () => {
      await new Promise(resolve => setTimeout(resolve, 550));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    });
    await expect(radio).toHaveAttribute("aria-checked", "true");
    await expect(pane).toBeVisible();
    await expect(page.locator("select")).toHaveCount(0);
    const metrics = await bar.evaluate(row => {
      const root = document.documentElement;
      const bounds = row.getBoundingClientRect();
      const right = root.clientWidth - bounds.right;
      return {
        origin: performance.timeOrigin,
        drift: Math.abs(bounds.left - right),
        minInset: Math.min(bounds.left, right),
        overflow: Math.max(root.scrollWidth, document.body.scrollWidth) - root.clientWidth,
        cls: (window as LayoutWindow).readPrimaryTabCLS?.(),
      };
    });
    expect(metrics.origin, `${name}: retained navigation`).toBe(origin);
    expect(metrics.drift, `${name}: header symmetry`).toBeLessThanOrEqual(2);
    expect(metrics.minInset).toBeGreaterThanOrEqual(0);
    expect(metrics.overflow).toBeLessThanOrEqual(0);
    expect(await pane.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(0);
    expect(metrics.cls, `${name}: cumulative layout shift`).toBe(0);
  }
  const cycles = await repeatDeck(page, cadence, async key => {
    const entry = primary.find(([, slot]) => slot === key)!;
    const radio = tab(entry[0]);
    if (mobile) await radio.tap();
    else await radio.click();
    await expect(radio).toHaveAttribute("aria-checked", "true");
    await expect(page.locator(`[data-retained-tab-pane="${key}"] [data-app-scroll-root="true"]`)).toBeVisible();
  }, primary.map(([, slot]) => slot));
  await test.info().attach("exchange-refresh", {
    body: JSON.stringify({ cadence, samples, cycles }), contentType: "application/json",
  });
  expect(cycles.issues).toEqual([]);
}
