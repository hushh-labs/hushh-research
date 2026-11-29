import { expect, test, type Page } from "@playwright/test";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(true);
});
test.afterAll(() => fixture?.dispose());
async function open(page: Page, width: number, journey: string) {
  page.on("pageerror", (error) => {
    throw error;
  });
  await page.setViewportSize({ width, height: 900 });
  await page.clock.install({ time: new Date("2026-11-22T08:00:00Z") });
  await page.route("http://localhost/followups", (route) =>
    route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<html data-journey="${journey}"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><main id="root"></main><script src="/fixture.js"></script></body></html>`,
    }),
  );
  await page.route("http://localhost/fixture.js", (route) =>
    route.fulfill({
      contentType: "application/javascript; charset=utf-8",
      body: fixture.script,
    }),
  );
  await page.goto("http://localhost/followups");
}
for (const width of [393, 1280]) {
  test(`Document watch and review at ${width}px`, async ({ page }, info) => {
    await open(page, width, "document");
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    await button("Track a conversation").click();
    const picker = page.getByRole("dialog");
    await picker.getByPlaceholder("Person or topic").fill("agreement");
    await picker.getByRole("button", { name: /Signed agreement/ }).click();
    await button("Track").click();
    await expect(
      page.getByText("1 conversation", { exact: true }),
    ).toBeVisible();
    await page.screenshot({
      path: info.outputPath("board.png"),
      fullPage: true,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
    await page.clock.fastForward(61000);
    await expect(
      page.getByRole("region", { name: "In Progress" }).getByRole("article"),
    ).toHaveCount(1);
    await page.evaluate(() => {
      document.documentElement.dataset.reply = "signed";
    });
    await page.clock.fastForward(61000);
    await expect(
      page.getByRole("region", { name: "Done" }).getByRole("article"),
    ).toHaveCount(1);
    const checks = await page.locator("html").getAttribute("data-checks");
    await page.clock.fastForward(121000);
    await expect(page.locator("html")).toHaveAttribute("data-checks", checks!);
    await button("Review document").click();
    await button("Open signed.pdf").click();
    await button("I’ve reviewed it").click();
    await button("Draft reply").click();
    await expect(page.getByLabel("Message")).toHaveValue(
      "Draft for a@example.test",
    );
  });
  test(`Independent mailbox evidence and draft at ${width}px`, async ({
    page,
  }) => {
    await open(page, width, "accounts");
    const button = (name: string) =>
      page.getByRole("button", { name, exact: true });
    async function choose(id: string) {
      await page
        .getByRole("combobox", { name: "Choose mailbox" })
        .selectOption({ label: id + "@example.test" });
    }
    await choose("b");
    await expect(page.getByRole("combobox")).toHaveValue("b");
    await choose("c");
    await page.clock.fastForward(5100);
    await expect(
      page.getByRole("heading", { name: "Get the signed document for c" }),
    ).toBeVisible();
    await button("Why this?").click();
    await button("View email").click();
    await expect(
      page.getByRole("heading", { name: "Evidence for c@example.test" }),
    ).toBeVisible();
    await page.getByRole("dialog").getByRole("button", {name: /^Close( detail panel)?$/i}).click();
    await button("Follow up").click();
    await button("Prepare draft").click();
    await expect(page.getByLabel("Message")).toHaveValue(
      "Draft for c@example.test",
    );
    await expect(page.getByRole("dialog").getByText("lab-c@example.test", {exact: true})).toBeVisible();
    await page.getByLabel("Message").fill("My unsent text for C");
    await page.getByRole("dialog").getByRole("button", {name: /^Close( detail panel)?$/i}).click();
    await choose("b");
    await button("Disconnect mailbox").click();
    await button("Confirm disconnect").click();
    await expect(page.getByText("Choose a mailbox to continue.")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Get the signed document for a" })).toHaveCount(0);
    await choose("a");
    await expect(
      page.getByRole("heading", { name: "Get the signed document for a" }),
    ).toBeVisible();
    await choose("c");
    await expect(
      page.getByRole("heading", { name: "Get the signed document for c" }),
    ).toBeVisible();
    await button("Follow up").click();
    await button("Prepare draft").click();
    await expect(page.getByLabel("Message")).toHaveValue("My unsent text for C");
    await expect(page.getByRole("dialog").getByText("c@example.test", {exact: true})).toBeVisible();
  });
}

for (const width of [393, 1280]) {
  test(`All Mail board fixture at ${width}px`, async ({ page }, info) => {
    await open(page, width, "board");
    await page.getByRole("combobox").selectOption({ label: "All Mail" });
    await expect(
      page.getByText("7 conversations", { exact: true }),
    ).toBeVisible();
    await expect(page.getByText("4 need you · 2 waiting")).toBeVisible();
    await page.screenshot({
      path: info.outputPath("followups.png"),
      fullPage: true,
    });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  });
}

for (const width of [393, 1280]) {
  test(`Plans a draft without leaving the board at ${width}px`, async ({ page }, info) => {
    await open(page, width, "accounts");
    await page.getByRole("combobox", {name: "Choose mailbox"}).selectOption({label: "c@example.test"});
    await page.getByRole("button", {name: "Follow up", exact: true}).click();
    const dialog = page.getByRole("dialog");
    await dialog.getByRole("button", {name: "Later", exact: true}).click();
    await dialog.getByLabel("Date").fill("2026-12-01");
    await dialog.getByLabel("Time").fill("08:30");
    await dialog.getByLabel("What would you like to say?").fill("Ask for the signature.");
    await expect(dialog.getByRole("button", {name: "Schedule draft"})).toBeEnabled();
    expect(await dialog.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
    await page.screenshot({path: info.outputPath("draft-plan.png")});
    await dialog.getByRole("button", {name: "Schedule draft"}).click();
    await expect(dialog).toHaveCount(0);
    await expect(page.getByText("Draft scheduled.", {exact: true})).toBeVisible();
    await page.getByRole("button", {name: "Follow up", exact: true}).click();
    if (width === 393) {
      await dialog.getByRole("button", {name: "Cancel", exact: true}).click();
      await expect(page.getByText("Draft plan cancelled.", {exact: true})).toBeVisible();
    } else {
      await dialog.getByRole("button", {name: /^Close( detail panel)?$/i}).click();
      await page.clock.fastForward(10 * 24 * 60 * 60 * 1000);
      const ready = page.getByRole("region", {name: "To Do"}).getByRole("button", {name: "Review draft"});
      await ready.click();
      await expect(dialog.getByLabel("Message")).toHaveValue("Draft for c@example.test");
    }
  });
}

for (const width of [393, 1280]) {
  test(`Draft reply asks for one line, then opens the draft at ${width}px`, async ({ page }) => {
    await open(page, width, "board");
    await page.getByRole("combobox").selectOption({ label: "All Mail" });
    await page.getByRole("button", { name: "Draft reply" }).first().click();
    const dialog = page.getByRole("dialog");
    await dialog.getByLabel("What would you like to say?").fill("Use the north gate.");
    expect(await dialog.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    await dialog.getByRole("button", { name: "Draft reply", exact: true }).click();
    await expect(dialog.getByLabel("Message")).toHaveValue("Draft for a@example.test");
    await expect(dialog.getByRole("button", { name: "Save for review" })).toBeVisible();
    await expect(page.getByRole("button", { name: /Back to Follow-ups/ })).toHaveCount(0);
  });
}
