import { expect, test, type Locator } from "@playwright/test";
import { buildOnboardingFixture, openFixture } from "./fixtures/render-location-onboarding";

function readFrame(frame: Locator) {
  return frame.evaluate(node => ({
    width: node.offsetWidth,
    height: node.offsetHeight,
    cornerRadius: getComputedStyle(node).borderTopLeftRadius,
  }));
}

test.beforeAll(buildOnboardingFixture);
for (const viewport of [
  { width: 320, height: 568, dark: false },
  { width: 375, height: 667, dark: false },
  { width: 390, height: 844, dark: false },
  { width: 430, height: 932, dark: true },
  { width: 640, height: 560, dark: false },
  { width: 768, height: 1024, dark: false },
  { width: 1280, height: 800, dark: false },
  { width: 1280, height: 800, dark: true },
  { width: 1440, height: 900, dark: false },
]) {
  test(`matches the focused portrait place frame and fits circle actions at ${viewport.width}x${viewport.height}${viewport.dark ? " (dark)" : ""}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width: viewport.width, height: viewport.height });
    await openFixture(page, { dark: viewport.dark });
    const placeFrame = await readFrame(page.getByTestId("save-location-modal"));
    const placeScreen = page.getByTestId("one-location-onboarding-place-screen");
    const placeBackground = await placeScreen.evaluate(node => getComputedStyle(node).backgroundColor);
    await page.getByRole("button", { name: "Use my location", exact: true }).click();
    await page.getByRole("button", { name: "Home", exact: true }).click();
    await page.getByRole("button", { name: "Save & continue" }).click();

    const heading = page.getByRole("heading", { name: "Build your circle", exact: true });
    await expect(heading).toBeVisible();
    expect(await heading.evaluate(node => {
      const range = document.createRange();
      range.selectNodeContents(node);
      return range.getClientRects().length;
    })).toBe(1);
    await expect(page.getByText("Connect now. Share only when you choose.", { exact: true })).toHaveCount(0);

    await expect(page.getByTestId("one-location-onboarding-invite-code")).toHaveCount(0);
    const getCode = page.getByRole("button", { name: "Get circle code", exact: true });
    await expect(getCode).toBeVisible();
    expect((await getCode.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await getCode.click();
    const circleFrame = page.getByTestId("one-location-onboarding-ready-surface");
    expect(await readFrame(circleFrame)).toEqual(placeFrame);
    expect(await circleFrame.evaluate(node => getComputedStyle(node).backgroundColor)).toBe(placeBackground);
    const bounds = (await circleFrame.boundingBox())!;
    if (viewport.width >= 640) {
      expect(bounds.width).toBeLessThanOrEqual(465);
      expect(bounds.width).toBeCloseTo(Math.min(464, viewport.width - 48), 0);
    } else {
      expect(bounds.width).toBeCloseTo(viewport.width, 0);
    }
    expect(Math.abs(bounds.x + (bounds.width - viewport.width) / 2)).toBeLessThanOrEqual(1);
    expect(Math.abs(bounds.y + (bounds.height - viewport.height) / 2)).toBeLessThanOrEqual(1);

    const map = circleFrame.getByTestId("onboarding-live-map");
    const mapFrame = (await map.boundingBox())!;
    const inviteCard = circleFrame.getByTestId("one-location-onboarding-invite-card");
    const codeFrame = (await inviteCard.boundingBox())!;
    expect(mapFrame.y + mapFrame.height).toBeLessThan(codeFrame.y);
    expect(mapFrame.width).toBeCloseTo(codeFrame.width, 0);
    if (viewport.width >= 640) {
      const sheetRadius = await circleFrame.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
      const horizontalInset = Math.round(codeFrame.x - bounds.x);
      const expectedInnerRadius = Math.max(6, sheetRadius - horizontalInset);
      const mapRadius = await map.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
      const inviteRadius = await inviteCard.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
      const actionsRadius = await circleFrame.getByTestId("onboarding-ready-actions-card").evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
      expect(Math.abs(mapRadius - expectedInnerRadius)).toBeLessThanOrEqual(1);
      expect(Math.abs(inviteRadius - expectedInnerRadius)).toBeLessThanOrEqual(1);
      expect(Math.abs(actionsRadius - expectedInnerRadius)).toBeLessThanOrEqual(1);
    }
    const complete = page.getByRole("button", { name: "Open One Location", exact: true });
    await expect(complete).toBeInViewport({ ratio: 1 });
    const completeRadius = await complete.evaluate(node => parseFloat(getComputedStyle(node).borderTopLeftRadius));
    expect(completeRadius).toBeGreaterThanOrEqual(20);
    const completeBox = (await complete.boundingBox())!;
    expect(completeBox.height).toBeGreaterThanOrEqual(44);
    expect(completeBox.width).toBeGreaterThanOrEqual(codeFrame.width - 1);
    expect(completeBox.width).toBeLessThanOrEqual(bounds.width);

    const code = page.getByTestId("one-location-onboarding-invite-code");
    await expect(code).toHaveText("ABCD-EFGH-JKLM");
    expect(await code.evaluate(node => ({
      x: node.scrollWidth > node.clientWidth + 1,
      overflow: getComputedStyle(node).textOverflow,
      size: parseFloat(getComputedStyle(node).fontSize),
    }))).toMatchObject({ x: false, overflow: "clip" });
    for (const name of ["Copy", "Share", "Join a circle with a code", "Find contacts", "Open One Location"]) {
      const action = page.getByRole("button", { name, exact: true });
      await action.scrollIntoViewIfNeeded();
      await expect(action).toBeInViewport({ ratio: 0.99 });
      expect((await action.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    }
    expect(await circleFrame.evaluate(node => ({
      x: node.scrollWidth > node.clientWidth + 1, y: node.scrollHeight > node.clientHeight + 1,
    }))).toEqual({ x: false, y: false });
    await page.screenshot({ path: testInfo.outputPath("find-your-circle.png"), animations: "disabled" });
  });
}

for (const viewport of [
  { width: 390, height: 844, hasTouch: true },
  { width: 640, height: 560, hasTouch: false },
  { width: 768, height: 1024, hasTouch: false },
]) {
  test(`keeps 44px touch targets on invite retry at ${viewport.width}x${viewport.height}`, async ({ browser }) => {
    const context = await browser.newContext({
      viewport: { width: viewport.width, height: viewport.height },
      hasTouch: viewport.hasTouch,
    });
    const page = await context.newPage();
    try {
      await openFixture(page, { ready: true, inviteError: true });
      const getCode = page.getByRole("button", { name: "Get circle code", exact: true });
      await expect(getCode).toBeVisible();
      expect((await getCode.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      await getCode.click();

      const retry = page.getByRole("button", { name: "Try again", exact: true });
      await expect(retry).toBeVisible();
      expect((await retry.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      const complete = page.getByRole("button", { name: "Open One Location", exact: true });
      expect((await complete.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    } finally {
      await context.close();
    }
  });
}
