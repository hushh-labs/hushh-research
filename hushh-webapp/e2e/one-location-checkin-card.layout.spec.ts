import { expect, test, type Page } from "./helpers/test";
import { buildOnboardingFixture, openFixture } from "./fixtures/render-location-onboarding";

test.beforeAll(buildOnboardingFixture);
const VIEWPORTS = [
  { width: 320, height: 568 }, { width: 375, height: 667 },
  { width: 390, height: 844 }, { width: 430, height: 932 },
  { width: 768, height: 1024 }, { width: 1280, height: 800 }, { width: 1440, height: 900 },
];

// Keep the map and save controls usable across onboarding viewport heights.
test("the artwork is not positioned from the viewport", async ({ page }) => {
  let firstPinOffset: number | undefined;
  for (const height of [667, 812, 844, 932]) {
    await page.setViewportSize({ width: 390, height });
    await openFixture(page);
    await page.getByRole("button", { name: "Use my location", exact: true }).click();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save & continue" })).toBeEnabled();
    const map = page.locator("[data-location-picker-surface]");
    const measured = await map.evaluate(node => {
      const box = node.getBoundingClientRect();
      const visual = node.querySelector("[role=status] svg")!.getBoundingClientRect();
      const copy = node.querySelector("[role=status] p")!.getBoundingClientRect();
      return {
        pinOffset: visual.top + visual.height / 2 - (box.top + box.height / 2),
        visualFits: visual.top >= box.top && visual.bottom <= copy.top,
        copyFits: copy.bottom <= box.bottom && copy.left >= box.left && copy.right <= box.right,
        scrolls: document.documentElement.scrollWidth > innerWidth + 1,
      };
    });
    firstPinOffset ??= measured.pinOffset;
    expect(Math.abs(measured.pinOffset - firstPinOffset)).toBeLessThanOrEqual(1);
    expect(measured.visualFits).toBe(true);
    expect(measured.copyFits).toBe(true);
    expect(measured.scrolls).toBe(false);
    const mapBox = (await map.boundingBox())!;
    const address = (await page.getByRole("button", { name: "Edit address details" }).boundingBox())!;
    expect(mapBox.y + mapBox.height).toBeLessThanOrEqual(address.y);
    await expect(page.getByRole("button", { name: "Save & continue" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Set up later" })).toBeInViewport({ ratio: 1 });
  }
});

for (const viewport of VIEWPORTS) {
  test(`fits the place and atomic save at ${viewport.width}x${viewport.height}`, async ({ page }, testInfo) => {
    await page.setViewportSize(viewport);
    await openFixture(page, { dark: viewport.width === 430 });
    await expect(page.getByRole("heading", { level: 1, name: "Save your first place" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByText("Save places like home and work. Then you can share your location and check in with one tap.", { exact: true })).toHaveCount(0);
    await expect(page.getByText("Share live · Check in · SMS (Save My Soul)")).toHaveCount(0);
    const placeHeadingSize = await page.getByRole("heading", { level: 1, name: "Save your first place" }).evaluate(node => parseFloat(getComputedStyle(node).fontSize));
    expect(placeHeadingSize).toBeCloseTo(16, 0);
    await page.getByRole("button", { name: "Use my location", exact: true }).click();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await expect(page.getByRole("button", { name: "Save & continue" })).toBeEnabled();
    await expect(page.getByRole("button", { name: "Save & continue" })).toBeInViewport({ ratio: 1 });
    await expect(page.getByRole("button", { name: "Set up later" })).toBeInViewport({ ratio: 1 });
    expect(await page.getByTestId("one-location-onboarding-place-screen").evaluate(node => ({
      x: node.scrollWidth > node.clientWidth + 1, y: node.scrollHeight > node.clientHeight + 1,
    }))).toEqual({ x: false, y: false });
    const map = await page.locator("[data-location-picker-surface]").boundingBox();
    expect(map!.height).toBeGreaterThanOrEqual(104);
    const mapFrame = (await page.getByTestId("onboarding-place-map").boundingBox())!;
    const controls = (await page.getByTestId("onboarding-place-controls").boundingBox())!;
    expect(mapFrame.y + mapFrame.height).toBeLessThan(controls.y);
    const saveButton = page.getByRole("button", { name: "Save & continue" });
    const saveRadius = await saveButton.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
    expect(saveRadius).toBeGreaterThanOrEqual(20);
    const controlsInset = await page.getByTestId("onboarding-place-controls").evaluate(node => {
      const style = getComputedStyle(node);
      return (
        parseFloat(style.paddingLeft) +
        parseFloat(style.paddingRight) +
        parseFloat(style.borderLeftWidth) +
        parseFloat(style.borderRightWidth)
      );
    });
    if (viewport.width >= 640) {
      expect(mapFrame.x).toBeCloseTo(controls.x, 0);
      expect(mapFrame.width).toBeCloseTo(controls.width, 0);
    } else {
      expect(controls.width).toBeGreaterThanOrEqual(mapFrame.width);
    }
    expect((await saveButton.boundingBox())!.width).toBeCloseTo(controls.width - controlsInset, 1);
    const hint = await page.getByText("Using the captured point.", { exact: true }).evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      const { x, width } = range.getBoundingClientRect();
      return { x, width };
    });
    expect(hint.x).toBeGreaterThanOrEqual(map!.x + 7.5);
    expect(hint.x + hint.width).toBeLessThanOrEqual(map!.x + map!.width - 7.5);
    await page.getByTestId("save-location-modal").screenshot({ path: testInfo.outputPath("your-place.png"), animations: "disabled" });
    await page.getByRole("button", { name: "Edit address details" }).click();
    const detailsHeading = page.getByRole("heading", { name: "Address details", exact: true });
    await expect(detailsHeading).toBeVisible();
    expect(await detailsHeading.evaluate(node => parseFloat(getComputedStyle(node).fontSize))).toBeCloseTo(16, 0);
    const doneButton = page.getByRole("button", { name: "Done", exact: true });
    const doneBox = (await doneButton.boundingBox())!;
    expect(doneBox.height).toBeGreaterThanOrEqual(40);
    expect(doneBox.width).toBeGreaterThanOrEqual(200);
    await page.getByRole("textbox", { name: "House or flat" }).fill("Flat 4B");
    await doneButton.click();
    await page.getByRole("button", { name: "Save & continue" }).click();
    await expect(page.getByRole("heading", { name: "Build your circle" })).toBeVisible();
    await page.getByRole("button", { name: "Go back" }).click();
    await expect(page.getByText("Place saved.", { exact: true }).first()).toBeVisible();
    await expect(page.getByRole("button", { name: "Continue", exact: true })).toBeEnabled();
  });
}

for (const scenario of [
  { name: "phone-light", width: 390, height: 844, dark: false },
  { name: "phone-dark", width: 390, height: 844, dark: true },
  { name: "desktop-light", width: 1280, height: 800, dark: false },
  { name: "desktop-dark", width: 1280, height: 800, dark: true },
]) {
  test(`renders pre-permission showcase cleanly (${scenario.name})`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: scenario.width, height: scenario.height });
    await openFixture(page, { dark: scenario.dark });
    const hero = page.getByTestId("onboarding-place-prepermission-hero");
    await expect(hero.getByText("Ready to pin your place", { exact: true })).toBeVisible();
    await expect(hero.getByText("Allow location access to detect your address automatically.", { exact: true })).toBeVisible();
    await expect(page.getByText("Save places like home and work. Then you can share your location and check in with one tap.", { exact: true })).toHaveCount(0);
    const controls = page.getByTestId("onboarding-place-controls");
    await expect(controls.getByText("Not set yet", { exact: true })).toHaveCount(0);
    await expect(controls.getByRole("button", { name: "Use my location", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(controls.getByRole("button", { name: "Enter address manually", exact: true })).toBeInViewport({ ratio: 1 });
    await expect(controls.getByRole("button", { name: "Set up later", exact: true })).toBeInViewport({ ratio: 1 });
    expect(await page.getByTestId("one-location-onboarding-place-screen").evaluate(node => ({
      x: node.scrollWidth > node.clientWidth + 1, y: node.scrollHeight > node.clientHeight + 1,
    }))).toEqual({ x: false, y: false });
    await page.screenshot({ path: testInfo.outputPath(`prepermission-${scenario.name}.png`), animations: "disabled" });
  });
}

for (const width of [390, 1440]) {
  test(`stacks capture recovery below the map at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openFixture(page, { dark: width === 390, locationUnavailable: true });
    await page.getByRole("button", { name: "Use my location", exact: true }).click();

    const map = page.getByTestId("onboarding-place-map");
    const controls = page.getByTestId("onboarding-place-controls");
    await expect(map.getByText("Allow location access to detect your address automatically.")).toBeVisible();
    await expect(controls.getByText("Not found yet")).toHaveCount(0);
    await expect(controls.getByText(/Couldn't find your location/)).toBeVisible();
    const retry = controls.getByRole("button", { name: "Retry location capture" });
    await expect(retry).toBeInViewport();
    const retryRadius = await retry.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
    expect(retryRadius).toBeGreaterThanOrEqual(20);
    await expect(controls.getByRole("button", { name: "Set up later" })).toBeInViewport();

    const bounds = (await map.boundingBox())!;
    const below = (await controls.boundingBox())!;
    expect(bounds.y + bounds.height).toBeLessThan(below.y);
    if (width >= 640) {
      expect(bounds.width).toBeCloseTo(below.width, 0);
    } else {
      expect(below.width).toBeGreaterThanOrEqual(bounds.width);
    }
  });
}

async function expectCompactJoinActions(page: Page) {
  const preview = page.getByTestId("onboarding-join-circle-preview");
  const join = preview.getByRole("button", { name: "Join circle", exact: true });
  const reset = preview.getByRole("button", { name: "Use a different code", exact: true });
  await expect(join).toBeVisible();
  await expect(reset).toBeVisible();
  const previewBox = (await preview.boundingBox())!;
  const joinBox = (await join.boundingBox())!;
  const resetBox = (await reset.boundingBox())!;
  expect(joinBox.width).toBeLessThanOrEqual(224);
  expect(joinBox.width).toBeLessThan(previewBox.width);
  expect(resetBox.width).toBeCloseTo(joinBox.width, 0);
  for (const box of [joinBox, resetBox]) {
    expect(box.height).toBeGreaterThanOrEqual(44);
    expect(Math.abs(box.x + box.width / 2 - previewBox.x - previewBox.width / 2)).toBeLessThanOrEqual(1);
  }
}

test("uses local Back and keeps optional work in focused sheets", async ({ page }) => {
  await page.setViewportSize({ width: 560, height: 844 });
  await openFixture(page);
  await page.getByRole("button", { name: "Use my location", exact: true }).click();
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await page.getByRole("button", { name: "Save & continue" }).click();
  await page.getByRole("button", { name: "Join a circle with a code" }).click();
  await expect(page.getByRole("dialog", { name: "Join a circle with a code" })).toBeVisible();
  const joinDialog = page.getByRole("dialog", { name: "Join a circle with a code" });
  const bounds = (await joinDialog.boundingBox())!;
  expect(bounds.x).toBeGreaterThanOrEqual(16);
  expect(bounds.x + bounds.width).toBeLessThanOrEqual(544);
  expect(Math.abs(bounds.y + bounds.height / 2 - 422)).toBeLessThanOrEqual(2);
  await page.getByRole("textbox", { name: "Circle code" }).fill("ZXCVBNMASDFG");
  await page.getByRole("button", { name: "Preview circle" }).click();
  await expectCompactJoinActions(page);
  await page.setViewportSize({ width: 1440, height: 900 });
  await expectCompactJoinActions(page);
  await page.getByRole("button", { name: "Join circle", exact: true }).click();
  await expect(page.getByText(/You'll join Family after setup/)).toBeVisible();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Sync contacts" }).click();
  await page.getByRole("button", { name: "Check my contacts" }).click();
  await expect(page.getByText("No eligible contacts matched.")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Open One Location" })).toBeInViewport({ ratio: 1 });
  await page.evaluate(() => window.onboardingBack());
  await expect(page.getByRole("heading", { level: 1, name: "Save your first place" })).toBeVisible();
  await page.evaluate(() => window.onboardingBack());
  await expect(page.getByText("Agents home")).toBeVisible();
});

for (const width of [320, 390, 1440]) {
  test(`keeps the places banner readable and dismissible at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 844 });
    await openFixture(page, { banner: true });
    const banner = page.getByTestId("saved-places-banner");
    const dismiss = page.getByRole("button", { name: "Dismiss saved places reminder" });
    const box = (await dismiss.boundingBox())!;
    expect(box.width).toBeGreaterThanOrEqual(44);
    expect(box.height).toBeGreaterThanOrEqual(44);
    await expect(page.getByRole("button", { name: "Save a place" })).toBeVisible();
    expect(await banner.evaluate(node => node.scrollWidth > node.clientWidth + 1)).toBe(false);
    await dismiss.click();
    await expect(banner).toHaveCount(0);
  });
}

test("keeps actions reachable in a short landscape or zoomed viewport", async ({ page }) => {
  await page.setViewportSize({ width: 667, height: 375 });
  await openFixture(page);
  await page.getByRole("button", { name: "Use my location", exact: true }).click();
  await page.getByRole("button", { name: "Home", exact: true }).click();
  await expect(page.getByRole("button", { name: "Save & continue" })).toBeEnabled();
  await page.getByRole("button", { name: "Save & continue" }).click();
  await expect(page.getByRole("heading", { name: "Build your circle" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Open One Location" })).toBeInViewport({ ratio: 1 });
  await page.getByRole("button", { name: "Sync contacts" }).scrollIntoViewIfNeeded();
  await page.getByRole("button", { name: "Sync contacts" }).click();
  await expect(page.getByRole("button", { name: "Check my contacts" })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth + 1)).toBe(false);
});

test("keeps the join dialog reachable above a simulated keyboard on a short screen", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 540 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await openFixture(page, { ready: true, dark: true });
  await page.getByRole("button", { name: "Join a circle with a code" }).click();
  const dialog = page.getByRole("dialog", { name: "Join a circle with a code" });
  await page.evaluate(() => {
    document.documentElement.classList.add("kb-open");
    document.documentElement.style.setProperty("--kb-height", "220px");
  });
  await expect.poll(async () => {
    const bounds = (await dialog.boundingBox())!;
    return bounds.y >= 16 && bounds.y + bounds.height <= 304;
  }).toBe(true);
  const code = dialog.getByRole("textbox", { name: "Circle code" });
  const preview = dialog.getByRole("button", { name: "Preview circle" });
  await code.fill("ZXCVBNMASDFG");
  await expect(preview).toBeInViewport({ ratio: 1 });
  const codeBox = (await code.boundingBox())!;
  const previewBox = (await preview.boundingBox())!;
  expect(codeBox.width).toBeGreaterThanOrEqual(180);
  expect(previewBox.y).toBeGreaterThanOrEqual(codeBox.y + codeBox.height);
  await preview.click();
  await expectCompactJoinActions(page);
});
