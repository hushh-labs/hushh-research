import { expect, test, type Page } from "@playwright/test";
import path from "node:path";

export function registerFinanceSharingChecks(mount: (page: Page, width: number) => Promise<void>) {
for (const width of [393, 1024]) {
  test(`Finance received-only management ${width}px`, async ({ page }) => {
    await page.route("**/icons/connectors/plaid.svg", route => route.fulfill({
      path: path.join(process.cwd(), "public/icons/connectors/plaid.svg"),
      contentType: "image/svg+xml",
    }));
    await page.route(url => url.pathname === "/brand/hushh-mark.png" ||
      (url.pathname === "/_next/image" && url.searchParams.get("url")?.startsWith("/brand/hushh-mark.png?") === true),
    route => route.fulfill({ path: path.join(process.cwd(), "public/brand/hushh-mark.png"), contentType: "image/png" }));
    await page.emulateMedia({ reducedMotion: "reduce" });
    await mount(page, width);
    const sharing = page.getByTestId("finance-received-only-fixture");
    await expect(sharing.getByRole("heading", { name: "Add your portfolio" })).toBeVisible();
    const options = sharing.getByRole("group", { name: "Portfolio source" });
    await expect(options.getByRole("button", { name: /Connect brokerage with Plaid/ })).toBeEnabled();
    await expect(options.getByRole("button", { name: /Upload a statement/ })).toBeEnabled();
    await expect(options.getByRole("button", { name: /Try a sample/ })).toBeEnabled();
    await expect(sharing.getByText("View net worth score", { exact: true })).toHaveCount(0);
    await expect(sharing.getByRole("button", { name: "Skip for now" })).toHaveCount(0);
    await expect(sharing.getByRole("button", { name: "Ask an advisor", exact: true })).toHaveCount(0);
    const sharingHeading = await sharing.getByRole("heading", { name: "Sharing", exact: true }).boundingBox();
    const sourceCards = await options.boundingBox();
    expect(sharingHeading!.y).toBeGreaterThan(sourceCards!.y + sourceCards!.height);
    for (const logo of await options.locator("img").all()) {
      await logo.scrollIntoViewIfNeeded();
      await expect.poll(() => logo.evaluate((image: HTMLImageElement) => image.naturalWidth)).toBeGreaterThan(0);
    }
    await sharing.screenshot({ path: test.info().outputPath(`finance-empty-portfolio-${width}.png`), animations: "disabled" });
    await expect(sharing.getByRole("button", { name: "Share portfolio", exact: true })).toBeDisabled();
    await expect(sharing.getByRole("status")).toHaveText("Add a portfolio to share.");
    await sharing.getByRole("button", { name: "Manage sharing", exact: true }).click();
    const manager = page.getByRole("dialog", { name: "Finance sharing", exact: true });
    await expect(manager.getByText("Shared by you", { exact: true })).toBeVisible();
    await expect(manager.getByRole("heading", { name: "Sample sender", exact: true })).toBeVisible();
    const view = manager.getByRole("button", { name: "View", exact: true });
    await expect(view).toBeVisible();
    expect(await manager.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    if (width >= 768) {
      const inset = await view.evaluate(button => button.closest("article")!.getBoundingClientRect().right - button.getBoundingClientRect().right);
      expect(Math.abs(inset)).toBeLessThanOrEqual(1);
    }
    await manager.screenshot({ path: test.info().outputPath(`finance-manager-${width}.png`) });
    await view.click();
    await expect(page.getByRole("dialog", { name: "Sample sender · Finance", exact: true })).toBeVisible();
    await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
  });
}
test("Portfolio home shows and opens both sharing actions inline", async ({ page }) => {
  await mount(page, 393);
  const overview = page.getByTestId("portfolio-overview");
  const card = overview.getByTestId("portfolio-sharing-card");
  const shareButton = card.getByRole("button", { name: "Share portfolio", exact: true });
  const manageButton = card.getByRole("button", { name: "Manage sharing", exact: true });
  await expect(card.getByRole("heading", { name: "Sharing" })).toBeVisible();
  await expect(overview.getByRole("tablist")).toHaveCount(0);
  const [shareBox, manageBox] = await Promise.all([shareButton.boundingBox(), manageButton.boundingBox()]);
  expect(shareBox!.width).toBeCloseTo(manageBox!.width);
  expect(shareBox!.y).toBeCloseTo(manageBox!.y);
  expect(shareBox!.height).toBeCloseTo(manageBox!.height);
  expect(await card.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
  await shareButton.click();
  const share = page.getByRole("dialog", { name: "Share Finance", exact: true });
  await expect(share).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(share).toHaveCount(0);
  await manageButton.click();
  const manager = page.getByRole("dialog", { name: "Finance sharing", exact: true });
  await expect(manager).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(manager).toHaveCount(0);
  await expect(overview.getByRole("heading", { name: "Sharing" })).toBeVisible();
  await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
});

test("Finance sharing swipes retain one fixed frame across resize and reduced motion", async ({ page }) => {
  await mount(page, 393);
  await page.getByRole("button", { name: "Open sample Finance sharing", exact: true }).click();
  const edit = page.getByRole("dialog", { name: "Share Finance", exact: true });
  const initialHeight = (await edit.boundingBox())!.height;
  await edit.getByRole("checkbox", { name: /Sample connection/ }).check();
  const pager = edit.locator('[data-swipe-views-root="true"]');
  const swipe = async (forward: boolean) => {
    const box = (await pager.boundingBox())!;
    await page.mouse.move(box.x + box.width * (forward ? .8 : .2), box.y + 12);
    await page.mouse.down();
    await page.mouse.move(box.x + box.width * (forward ? .2 : .8), box.y + 12, { steps: 15 });
    await page.mouse.up();
  };
  await swipe(true);
  await expect(edit.getByRole("heading", { name: "What do you want to share?" })).toBeFocused();
  expect((await edit.boundingBox())!.height).toBeCloseTo(initialHeight, 0);
  await swipe(false);
  await expect(edit.getByRole("heading", { name: "Who can see it?" })).toBeFocused();
  await expect(edit.getByRole("checkbox", { name: /Sample connection/ })).toBeChecked();
  await page.setViewportSize({ width: 1440, height: 900 });
  await expect(page.locator('[data-task-surface="sheet"]')).toHaveCount(1);
  await expect(edit.getByRole("checkbox", { name: /Sample connection/ })).toBeChecked();
  await page.emulateMedia({ reducedMotion: "reduce" });
  await edit.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(edit.getByRole("heading", { name: "What do you want to share?" })).toBeFocused();
  await expect(edit.getByRole("checkbox", { name: /^Allocation/i })).not.toBeChecked();
  await expect(edit.getByRole("checkbox", { name: /^Performance/i })).not.toBeChecked();
  await edit.getByRole("checkbox", { name: /^Allocation/i }).check();
  await edit.getByRole("checkbox", { name: /^Performance/i }).check();
  await edit.getByRole("button", { name: "Continue", exact: true }).click();
  await expect(edit.getByRole("heading", { name: "Access", exact: true })).toBeFocused();
  const active = edit.getByRole("tabpanel", { name: "Access", exact: true });
  await expect.poll(async () => Math.abs((await active.boundingBox())!.x - (await pager.boundingBox())!.x)).toBeLessThanOrEqual(1);
  await edit.getByRole("button", { name: "Real time", exact: true }).click();
  await expect(edit.getByRole("button", { name: "Real time", exact: true })).toHaveAttribute("aria-pressed", "true");
  await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
});

for (const width of [393, 1440]) for (const theme of ["light", "dark"]) {
  test(`Finance sharing layout and preview ${width}px ${theme}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mount(page, width);
    await page.evaluate(mode => document.documentElement.classList.toggle("dark", mode === "dark"), theme);
    const opener = page.getByRole("button", { name: "Open sample Finance sharing", exact: true });
    await opener.scrollIntoViewIfNeeded();
    await expect(opener).toBeInViewport({ ratio: 1 });
    await opener.click();
    const edit = page.getByRole("dialog", { name: "Share Finance", exact: true });
    await expect(edit).toBeVisible();
    const people = edit.getByTestId("finance-share-people");
    await edit.getByRole("checkbox", { name: /Sample connection/ }).check();
    const frameHeight = (await edit.boundingBox())!.height;
    await expect(page.locator('[data-task-surface="sheet"]')).toHaveCount(1);
    await expect(edit.getByRole("heading", { name: "Access", exact: true })).toBeHidden();
    expect(await people.getByRole("group", { name: "Connections" }).evaluate(el => el.scrollHeight > el.clientHeight)).toBe(true);
    await edit.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(edit.getByRole("heading", { name: "What do you want to share?" })).toBeFocused();
    expect((await edit.boundingBox())!.height).toBeCloseTo(frameHeight, 0);
    expect(await edit.getByRole("heading", { name: "What do you want to share?" }).evaluate(el => parseFloat(getComputedStyle(el).fontSize))).toBeLessThanOrEqual(16);
    await edit.getByRole("checkbox", { name: /^Allocation/i }).check();
    await edit.getByRole("checkbox", { name: /^Performance/i }).check();
    await edit.getByRole("button", { name: "Continue", exact: true }).click();
    await expect(edit.getByRole("heading", { name: "Access", exact: true })).toBeFocused();
    expect((await edit.boundingBox())!.height).toBeCloseTo(frameHeight, 0);
    const dollars = edit.getByRole("checkbox", { name: /Show dollar amounts/ });
    await expect(dollars).not.toBeChecked();
    await expect(edit.getByRole("checkbox", { name: /Agent One/ })).toHaveCount(0);
    await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
    const forward = edit.getByRole("button", { name: "Preview", exact: true });
    const manage = edit.getByRole("button", { name: "Back", exact: true });
    expect((await forward.boundingBox())!.x).toBeGreaterThan((await manage.boundingBox())!.x);
    const forwardBox = (await forward.boundingBox())!;
    const dialogBox = (await edit.boundingBox())!;
    expect(dialogBox.x + dialogBox.width - forwardBox.x - forwardBox.width).toBeLessThanOrEqual(32);
    const accents = await forward.evaluate(el => ["--app-accent", "--app-accent-hover"].map(token => {
      const probe = document.createElement("span"); probe.style.backgroundColor = `var(${token})`; el.append(probe);
      const color = getComputedStyle(probe).backgroundColor; probe.remove(); return color;
    }));
    await expect.poll(async () => accents.includes(await forward.evaluate(el => getComputedStyle(el).backgroundColor))).toBe(true);
    await page.screenshot({ path: test.info().outputPath(`finance-sharing-edit-${width}-${theme}.png`), animations: "disabled" });
    await edit.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "Review before sharing", exact: true });
    await expect(preview.getByRole("region", { name: "Shared allocation" })).toBeVisible();
    const previewHeight = (await preview.boundingBox())!.height;
    if (width < 640) {
      const viewportHeight = page.viewportSize()!.height;
      expect(previewHeight).toBeLessThanOrEqual(viewportHeight * 0.78 + 1);
    } else {
      expect(previewHeight).toBeCloseTo(frameHeight, 0);
    }
    const scope = preview.locator('dl[aria-label="Ready to share with"]');
    await expect(scope.getByText("Snapshot", { exact: true })).toBeVisible();
    await expect(scope.getByText("After 1 day", { exact: true })).toBeVisible();
    await expect(scope.getByText("Sample connection", { exact: true })).toBeVisible();
    await expect(scope.getByText("Hidden", { exact: true })).toBeVisible();
    const performance = preview.getByRole("region", { name: "Shared performance" });
    await expect(performance.getByText("Change", { exact: true })).toBeVisible();
    await expect(performance.getByText("Value", { exact: true })).toHaveCount(0);
    await expect(preview).not.toContainText("$10,000");
    expect(await preview.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    const confirm = preview.getByRole("button", { name: "Share with 1 person", exact: true });
    await expect(confirm).toBeInViewport({ ratio: 1 });
    expect((await confirm.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await page.screenshot({ path: test.info().outputPath(`finance-sharing-${width}-${theme}.png`) });
    await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
    expect(errors).toEqual([]);
  });
  test(`Finance sharing approval ${width}px ${theme}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mount(page, width);
    await page.evaluate(mode => document.documentElement.classList.toggle("dark", mode === "dark"), theme);
    await page.getByRole("button", { name: "Open sample Finance sharing", exact: true }).click();
    const edit = page.getByRole("dialog", { name: "Share Finance", exact: true });
    await expect(edit.getByLabel("Verified advisor", { exact: true })).toBeVisible();
    await edit.getByRole("checkbox", { name: /Sample connection/ }).check();
    await edit.getByRole("button", { name: "Continue", exact: true }).click();
    await edit.getByRole("checkbox", { name: /^Allocation/i }).check();
    await edit.getByRole("checkbox", { name: /^Performance/i }).check();
    await edit.getByRole("button", { name: "Continue", exact: true }).click();
    const accessEnds = edit.getByRole("combobox", { name: "Access ends" });
    await accessEnds.click();
    await expect(page.getByRole("option", { name: "Always", exact: true })).toHaveCount(1);
    await expect(page.getByRole("option", { name: "Always", exact: true })).toBeVisible();
    await page.keyboard.press("Escape");
    await edit.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = page.getByRole("dialog", { name: "Review before sharing", exact: true });
    await expect(page.locator("body")).not.toHaveAttribute("data-finance-publishes");
    const confirm = preview.getByRole("button", { name: "Share with 1 person", exact: true });
    await confirm.click();
    await expect(page.locator("body")).toHaveAttribute("data-finance-publishes", "1");
    const sent = page.getByRole("dialog", { name: "Finance shared", exact: true });
    await sent.getByRole("button", { name: "Done", exact: true }).click();
    await expect(sent).toHaveCount(0);
    expect(errors).toEqual([]);
  });
  test(`Finance received review clears after access ends ${width}px ${theme}`, async ({ page }) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    await mount(page, width);
    await page.evaluate(mode => document.documentElement.classList.toggle("dark", mode === "dark"), theme);
    await page.getByRole("button", { name: "Open sample received Finance", exact: true }).click();
    const received = page.getByRole("dialog", { name: "Sample sender · Finance", exact: true });
    await received.getByRole("tab", { name: "Allocation" }).click();
    await expect(received.getByRole("region", { name: "Shared allocation" })).toBeVisible();
    await received.getByRole("tab", { name: "Portfolio" }).click();
    await expect(page.locator("body")).not.toHaveAttribute("data-finance-reviews");
    await page.evaluate(() => { document.body.dataset.financeEnded = "true"; window.dispatchEvent(new Event("finance-sharing-changed")); });
    await expect(page.getByRole("dialog", { name: "Shared Finance", exact: true }).getByText("The owner stopped sharing this information.", { exact: true })).toBeVisible();
    await expect(page.getByRole("region", { name: "Shared allocation" })).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    expect(errors).toEqual([]);
  });
}

for (const width of [393, 1440]) test(`Finance update access uses latest choices at ${width}px`, async ({ page }) => {
  await mount(page, width);
  // Creation/approval is proved above. Start this independent scenario from
  // existing approved transport data; every update still uses production UI.
  await page.getByRole("button", { name: "Open sample existing Finance access", exact: true }).press("Enter");
  const edit = page.getByRole("dialog", { name: "Share Finance", exact: true });
  await expect(edit.getByRole("checkbox", { name: "Other connection 1", exact: true })).toBeVisible();
  await expect(edit.getByRole("checkbox", { name: /Sample connection/ })).toHaveCount(0);
  await edit.getByRole("button", { name: "Manage sharing", exact: true }).click();
  let manager = page.getByRole("dialog", { name: "Finance sharing", exact: true });
  await expect(page.locator('[role="dialog"][data-state="open"]')).toHaveCount(1);
  await manager.getByRole("button", { name: "Update access", exact: true }).click();
  const update = page.getByRole("dialog", { name: "Update access", exact: true });
  await expect(page.locator('[role="dialog"][data-state="open"]')).toHaveCount(1);
  await update.getByRole("checkbox", { name: "Performance", exact: true }).uncheck();
  await update.getByRole("button", { name: "Continue", exact: true }).click();
  await update.getByRole("combobox", { name: "Access ends" }).click();
  await page.getByRole("option", { name: "Custom duration", exact: true }).click();
  const amount = update.getByLabel("Duration amount");
  await amount.fill("");
  await amount.pressSequentially("3");
  await expect(amount).toHaveValue("3");
  const unit = update.getByRole("combobox", { name: "Duration unit" });
  await amount.press("Tab");
  await expect(unit).toBeFocused();
  const focusedFieldStyle = async (field: Element) => {
    const style = getComputedStyle(field);
    await Promise.allSettled(field.getAnimations().map((animation) => animation.finished));
    const { backgroundColor, borderRadius, boxShadow, height, outlineStyle } = style;
    return { backgroundColor, borderRadius, boxShadow, height, outlineStyle };
  };
  const unitStyle = await unit.evaluate(focusedFieldStyle);
  await unit.press("Shift+Tab");
  await expect(amount).toBeFocused();
  expect(await amount.evaluate(focusedFieldStyle)).toEqual(unitStyle);
  expect(unitStyle.boxShadow).not.toBe("none");
  expect(unitStyle.outlineStyle).toBe("none");
  await unit.click();
  await page.getByRole("option", { name: "Hours", exact: true }).click();
  await expect(amount).toHaveValue("3");
  await update.getByRole("button", { name: "Preview", exact: true }).click();
  const review = page.getByRole("dialog", { name: "Review before sharing", exact: true });
  await expect(review.getByText("After 3 hours", { exact: true })).toBeVisible();
  await expect(page.locator('[role="dialog"][data-state="open"]')).toHaveCount(1);
  await review.getByRole("button", { name: "Update access", exact: true }).click();
  const done = page.getByRole("dialog", { name: "Access updated", exact: true });
  await expect(done).toBeVisible();
  await expect(page.locator("body")).toHaveAttribute("data-finance-publishes", "1");
  expect(await page.evaluate(() => document.body.dataset.financeSections)).toBe("allocation");
  expect(await page.evaluate(() => document.body.dataset.financeDuration)).toBe("10800");
  await done.getByRole("button", { name: "Done", exact: true }).click();
  manager = page.getByRole("dialog", { name: "Finance sharing", exact: true });
  await expect(manager.getByRole("heading", { name: "Sample connection", exact: true })).toHaveCount(1);
  expect(await manager.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
});

}
