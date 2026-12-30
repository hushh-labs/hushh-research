import { expect, test, type Locator, type Page } from "./helpers/test";
import fs from "node:fs";
import path from "node:path";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";
import { atMail, goToMail, mailTab } from "./fixtures/mail-places";

/** Production Mail status card and retained pager: equal typography, padding,
 * connection action and status tone in Overview, Inbox and Follow-ups. */
let script: string;
let css: string;

let dispose: () => void;
test.beforeAll(async () => {
  ({ script, css, dispose } = await buildMailWorkspaceFixture(false, { entry: "e2e/fixtures/mail-kyc-connect.tsx", module: true }));
});
test.afterAll(() => dispose?.());

// next-themes (attribute="class") puts `light` or `dark` on <html>; the flat
// Morphy card tokens at phone width are scoped to exactly those classes.
async function open(page: Page, theme: "light" | "dark", revoked = false) {
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.route("http://localhost/mail-kyc-connect**", (route) => route.fulfill({
    contentType: "text/html",
    body: `<!doctype html><html class="${theme}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div></body></html>`,
  }));
  await page.goto(`http://localhost/mail-kyc-connect${revoked ? "?revoked" : ""}`);
  await page.addScriptTag({ content: script, type: "module" });
  await awaitProductFont(page);
}

async function box(locator: Locator) {
  const bounds = await locator.boundingBox();
  if (!bounds) throw new Error("element has no box");
  return bounds;
}

async function cardGeometry(card: Locator) {
  return card.evaluate((element) => {
    const heading = element.querySelector("h2")!;
    const button = element.querySelector("button")!;
    const label = element.querySelector("p")!;
    const cardStyle = getComputedStyle(element);
    const headingStyle = getComputedStyle(heading);
    const buttonStyle = getComputedStyle(button);
    const labelStyle = getComputedStyle(label);
    const bounds = element.getBoundingClientRect();
    const buttonBounds = button.getBoundingClientRect();
    return {
      x: bounds.x, width: bounds.width, height: bounds.height,
      padding: [cardStyle.paddingTop, cardStyle.paddingRight, cardStyle.paddingBottom, cardStyle.paddingLeft],
      radius: cardStyle.borderRadius, background: cardStyle.backgroundColor, border: cardStyle.borderColor,
      heading: [headingStyle.fontFamily, headingStyle.fontSize, headingStyle.lineHeight, headingStyle.fontWeight],
      label: [labelStyle.fontSize, labelStyle.lineHeight, labelStyle.fontWeight],
      button: [buttonStyle.fontFamily, buttonStyle.fontSize, buttonStyle.lineHeight, buttonStyle.fontWeight],
      buttonWidth: buttonBounds.width, buttonHeight: buttonBounds.height,
      buttonCenter: Math.abs(buttonBounds.x + buttonBounds.width / 2 - (bounds.x + bounds.width / 2)),
    };
  });
}

for (const theme of ["light", "dark"] as const)
  for (const [width, height] of [[320, 780], [393, 852], [768, 1024], [1440, 900]] as const)
    for (const revoked of [false, true])
      test(`Mail connection card matches in every place at ${width}px, ${theme}, ${revoked ? "revoked" : "disconnected"}`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height });
        const errors: string[] = [];
        page.on("pageerror", (error) => errors.push(error.message));
        await open(page, theme, revoked);
        await atMail(page, "Overview");
        const action = revoked ? "Reconnect Gmail" : "Connect Gmail";
        const overview = page.getByRole("region", { name: "Overview", exact: true });
        expect(await page.evaluate(() => innerWidth)).toBe(width);
        const baseline = await cardGeometry(overview.getByTestId("mail-connection-status"));
        expect(baseline.buttonHeight).toBeGreaterThanOrEqual(44);
        expect(baseline.buttonCenter).toBeLessThanOrEqual(0.5);
        // Centred on the page.
        expect(Math.abs(baseline.x - (width - baseline.x - baseline.width))).toBeLessThanOrEqual(0.5);
        await expect(overview.getByRole("heading", { name: revoked ? "Reconnect Gmail" : "Gmail not connected", exact: true })).toBeVisible();
        if (revoked) await expect(overview).toContainText("Refresh access to keep reading your mail.");

        for (const view of ["Inbox", "Follow-ups", "Overview"]) {
          await goToMail(page, view);
          const panel = page.getByRole("region", { name: view, exact: true });
          const card = panel.getByTestId("mail-connection-status");
          await expect(card).toBeVisible();
          const button = page.getByRole("button", { name: action, exact: true });
          await expect(button).toHaveCount(1);
          // Compare rendered geometry and type against the Overview card at the same viewport.
          await expect.poll(() => cardGeometry(card)).toEqual(baseline);
        }
        await page.getByRole("button", { name: action, exact: true }).click();
        await expect(page.getByTestId("kyc-connects")).toHaveText("1");
        await page.addStyleTag({ content: "[data-testid='mail-connection-status']{letter-spacing:0.3px}" });
        expect(await page.evaluate(() => document.documentElement.scrollWidth > window.innerWidth)).toBe(false);
        expect(errors).toEqual([]);
        testInfo.annotations.push({ type: "geometry", description: JSON.stringify(baseline) });
        const shotDir = process.env.MAIL_KYC_SHOT_DIR;
        if (shotDir && revoked) {
          fs.mkdirSync(shotDir, { recursive: true });
          await page.screenshot({ path: path.join(shotDir, `mail-kyc-connect-${width}-${theme}.png`), fullPage: false });
        }
      });

test("leaving Overview retains its pane and limits Connect to the place on screen", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light");
  await expect(page.getByRole("region", { name: "Overview", exact: true }).getByTestId("mail-connection-status")).toBeVisible();
  await goToMail(page, "Inbox");
  await expect(page.getByRole("region", { name: "Inbox", exact: true })).toBeVisible();
  const inactive = page.locator('section[aria-label="Overview"]');
  await expect(inactive).toBeAttached();
  await expect(inactive).toBeHidden();
  await expect(page.getByRole("button", { name: "Connect Gmail", exact: true })).toHaveCount(1);
  await expect(page.getByTestId("kyc-connects")).toHaveText("0");
});

test("Mail stays in the place that was chosen during sideways drag and sideways scrolling", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light");
  await goToMail(page, "Follow-ups");
  await atMail(page, "Follow-ups");
  const pane = page.getByRole("region", { name: "Follow-ups" });
  await expect(pane).toBeVisible();
  const rail = page.getByTestId("wide-rail");
  await rail.scrollIntoViewIfNeeded();
  const bounds = await box(rail);
  const y = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width - 30, y);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 30, y, { steps: 12 });
  await page.mouse.up();
  await atMail(page, "Follow-ups");

  await rail.evaluate((element) => { element.scrollLeft = 200; });
  await expect.poll(() => rail.evaluate((element) => element.scrollLeft)).toBe(200);
  await atMail(page, "Follow-ups");

  await goToMail(page, "Overview");
  await expect(page.getByRole("region", { name: "Overview", exact: true })).toBeVisible();
  await expect(page.getByTestId("kyc-connects")).toHaveText("0");
  await expect(page.getByText("Connect Gmail to set up receipts and KYC requests.")).toHaveCount(0);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("a swipe below the last card opens the next Mail tab, with a gap and one live page", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await open(page, "light");
  const pager = page.locator('[data-swipe-views-root="true"]');
  await expect.poll(async () => { const { x, y, width, height } = await box(pager); return [x, width, Math.round(y + height)]; }).toEqual([0, 393, 852]);
  const drag = async (from: number, to: number, release = true) => {
    await page.mouse.move(from, 820);
    await page.mouse.down();
    await page.mouse.move(to, 820, { steps: 10 });
    if (release) await page.mouse.up();
  };
  await drag(330, 200, false);
  // The next page is on its way, still and out of reach, a clear step from this one.
  const pages = pager.locator('[role="tabpanel"] > div');
  // Read together, because the pages are still following the finger.
  const gap = await pages.evaluateAll(([first, second]) => second!.getBoundingClientRect().left - first!.getBoundingClientRect().right);
  expect(gap).toBeCloseTo(32, 0);
  await expect(pages.nth(1).locator("[inert]")).toBeVisible();
  await expect(page.getByTestId("mail-connection-status")).toHaveCount(1);
  await page.mouse.move(60, 820, { steps: 5 });
  await page.mouse.up();
  await expect(mailTab(page, "Inbox")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("region", { name: "Inbox", exact: true })).toBeVisible();
  await expect(pager.locator("[inert]:visible")).toHaveCount(0);
  await drag(330, 60);
  await atMail(page, "Follow-ups");
  await drag(60, 330);
  await expect(mailTab(page, "Inbox")).toHaveAttribute("aria-selected", "true");
});
