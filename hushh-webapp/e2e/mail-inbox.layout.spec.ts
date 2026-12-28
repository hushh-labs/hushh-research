import { expect, test, type Page } from "@playwright/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";
import { atMail, goToMail, mailMenu, toggleCompact } from "./fixtures/mail-places";

// The real Mail screen and shell over a made-up private mailbox of 134 conversations.
test.use({ timezoneId: "Asia/Kolkata", locale: "en-US" });

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/mail-inbox.tsx",
    aliases: {
      "@/lib/mail/private-mail-session": "e2e/fixtures/mail-inbox-session.tsx",
      "@/lib/services/todo-list-pkm-service": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/services/mail-followups-service": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/services/mail-inbox-service": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/services/private-mail-state-service": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/services/pod-scheduled-tasks": "e2e/fixtures/mail-inbox-boundaries.ts",
      "@/lib/mail/mail-saved-drafts": "e2e/fixtures/mail-inbox-boundaries.ts",
    },
  });
});
test.afterAll(() => fixture?.dispose());

async function open(page: Page, width: number, theme: "light" | "dark" = "light", attributes = "", workspace = "inbox") {
  await page.setViewportSize({ width, height: width === 1440 ? 900 : width >= 768 ? 1000 : 844 });
  await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
  await page.clock.install({ time: new Date("2026-12-22T02:27:00Z") });
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route(/hushh-mark\.png/, (route) => route.fulfill({ path: "public/brand/hushh-mark.png" }));
  await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
  await page.route("http://localhost/one/gmail", (route) => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="${theme}" data-workspace="${workspace}" data-shell="1" ${attributes}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/one/gmail");
  await awaitProductFont(page);
  return errors;
}

const row = (page: Page, name: RegExp) => page.getByRole("button", { name }).first();
const phone = (page: Page) => page.viewportSize()!.width < 768;
/** No tab's name is cut short. */
const whole = async (page: Page) => {
  for (const tab of await page.getByRole("tab").all()) expect(await tab.evaluate((button) => [button, ...button.querySelectorAll("*")].every((part) => part.scrollWidth <= part.clientWidth || getComputedStyle(part).display === "inline")), await tab.innerText()).toBe(true);
};
const PLACES = ["Inbox", "Receipts", "Overview", "Sent", "Drafts", "Follow-ups"];
const fits = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
const list = (page: Page) => page.getByRole("list", { name: "Conversations" });
const scrollTop = (page: Page) => page.evaluate(() => document.querySelector("[data-app-scroll-root]")!.scrollTop);
const heights = (page: Page) => list(page).getByRole("listitem").evaluateAll((rows) => [...new Set(rows.slice(1).map((item) => Math.round(item.getBoundingClientRect().height)))]);
/** Opens the menu of lists and chooses the snoozed emails, which it offers only while there are some. */
const openSnoozed = async (page: Page) => { await mailMenu(page).click(); await page.getByRole("menuitem", { name: "Snoozed, 1" }).click(); };
/** Where the app's solid top ends. At rest the first line of a view starts below it. */
const chromeEnd = (page: Page) => page.evaluate(() => {
  const mask = document.querySelector(".ambient-chrome-mask--top")!;
  return Math.max(document.querySelector("[data-top-bar-extension-content]")!.getBoundingClientRect().bottom,
    mask.getBoundingClientRect().bottom - parseFloat(getComputedStyle(mask).paddingBottom));
});
/** What says which place is open: a banner on the Overview, one plain line on the others. */
const TITLE = ":is([data-mail-hero], [data-mail-line]):visible";
const uncovered = async (page: Page) =>
  (await page.locator(TITLE).first().boundingBox())!.y >= await chromeEnd(page);

for (const [width, theme, native] of [[390, "light", ""], [390, "dark", ""], [1280, "light", ""], [1280, "dark", ""], [390, "light", "native-ios"], [390, "dark", "native-android"]] as const) {
  test(`mail never shows through the top bar at ${width}px in ${theme} ${native}`, async ({ page }, testInfo) => {
    test.slow();
    await open(page, width, theme);
    if (native) await page.evaluate((name) => document.documentElement.classList.add(name), native);
    for (const tab of ["Overview", "Inbox", "Follow-ups"]) {
      await goToMail(page, tab);
      await page.evaluate(() => { document.querySelector("[data-app-scroll-root]")!.scrollTop = 0; });
      expect(await uncovered(page), `${tab} at rest`).toBe(true);
      for (const top of [24, 60, 110, 180]) {
        await page.evaluate((to) => { document.querySelector("[data-app-scroll-root]")!.scrollTop = to; }, top);
        await page.clock.runFor(600);
        await page.waitForTimeout(250);
        const clip = { x: 0, y: 0, width, height: Math.floor(await chromeEnd(page)) };
        const shown = await page.screenshot({ clip, animations: "disabled", path: testInfo.outputPath(`${tab}-${top}.png`) });
        await page.evaluate(() => { document.querySelector<HTMLElement>("[data-app-shell-content]")!.style.visibility = "hidden"; });
        const alone = await page.screenshot({ clip, animations: "disabled" });
        await page.evaluate(() => { document.querySelector<HTMLElement>("[data-app-shell-content]")!.style.visibility = ""; });
        expect(shown.equals(alone), `${tab} scrolled by ${top}`).toBe(true);
      }
    }
  });
}

for (const width of [360, 390, 768, 1280]) {
  test.describe(`at ${width}px`, () => {
    if (width < 768) test.use({ hasTouch: true, isMobile: true });
    for (const theme of ["light", "dark"] as const) {
      test(`the Inbox in ${theme}`, async ({ page }, testInfo) => {
        const errors = await open(page, width, theme, 'data-boxes="2"');
        await expect(page.getByText("1 to 50 of 174")).toBeAttached();
        await expect(list(page).getByRole("listitem")).toHaveCount(50);
        const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${theme}.png`) });
        expect(await uncovered(page)).toBe(true);
        expect(await fits(page)).toBe(true);
        const compose = (await page.getByRole("button", { name: "Compose" }).first().boundingBox())!;
        // Near the thumb on a phone, and at the end of the search row elsewhere.
        if (width < 768) {
          expect(compose.width).toBeGreaterThan(80);
          expect(compose.x + compose.width).toBeGreaterThan(width - 32);
          expect(compose.y).toBeGreaterThan(560);
          expect((await page.getByText("Talk to One").boundingBox())!.y - compose.y - compose.height).toBeGreaterThan(12);
        } else {
          const box = (await page.getByRole("combobox", { name: "Search mail" }).evaluate((field) => { const at = field.parentElement!.getBoundingClientRect(); return { y: at.y, right: at.right }; }));
          expect(compose.y).toBe(box.y);
          expect(compose.x).toBeGreaterThan(box.right);
        }
        await expect(page.getByRole("button", { name: "Compose" })).toHaveCount(1);
        // One height for every row, whatever it holds.
        expect(await heights(page)).toHaveLength(1);
        await shot("expanded");
        await toggleCompact(page);
        const compact = await heights(page);
        expect(compact).toHaveLength(1);
        expect(compact[0]).toBeLessThan(width < 768 ? 60 : 47);
        await shot("compact");
        await toggleCompact(page);
        await page.getByRole("button", { name: "Select", exact: true }).click();
        await row(page, /Sam Iyer/).click();
        await expect(page.getByText("1 selected")).toBeVisible();
        await shot("selecting");
        await page.keyboard.press("Escape");
        await row(page, /Sam Iyer/).click();
        await expect(page.getByRole("link", { name: "example.com/plan" })).toBeVisible();
        for (const button of await page.getByRole("group", { name: "Email actions" }).getByRole("button").all()) {
          expect((await button.boundingBox())!.height).toBeGreaterThanOrEqual(36);
        }
        expect(await fits(page)).toBe(true);
        await shot("email");
        expect(errors).toEqual([]);
      });
    }
  });
}

test("hover shows the actions over the date and moves nothing", async ({ page }) => {
  await open(page, 1280);
  const item = list(page).getByRole("listitem").nth(1);
  await expect(item).toBeVisible();
  const place = () => item.locator("span").evaluateAll((parts) => parts.map((part) => { const box = part.getBoundingClientRect(); return [box.x, box.y, box.width]; }));
  const before = await place();
  const actions = item.getByRole("group", { name: /^Actions for/ });
  await expect(actions).toHaveCSS("opacity", "0");
  await item.hover();
  await expect(actions).toHaveCSS("opacity", "1");
  expect(await place()).toEqual(before);
  await actions.getByRole("button", { name: "Archive" }).click();
  await expect(page.getByText("Archived", { exact: true })).toBeVisible();
  await expect(item).not.toContainText("Sam Iyer");
  await page.getByRole("button", { name: "Undo" }).click();
  await expect(item).toContainText("Sam Iyer");
});

test("the rows that are loading stand where the emails will", async ({ page }, testInfo) => {
  await open(page, 390, "light", 'data-inbox="slow"');
  const waiting = page.getByRole("region", { name: "Inbox" }).locator("li:visible").nth(1);
  await expect(waiting).toBeVisible();
  const loading = await waiting.boundingBox();
  await page.screenshot({ path: testInfo.outputPath("loading-390.png") });
  await open(page, 390);
  expect(await list(page).getByRole("listitem").nth(1).boundingBox()).toEqual(loading);
});

test("the next page starts at its top and Previous is already there", async ({ page }) => {
  await open(page, 1280);
  await page.getByRole("button", { name: "Go to next page" }).click();
  await expect(page.getByText("51 to 100 of 134")).toBeAttached();
  expect(await scrollTop(page)).toBe(0);
  await page.getByRole("button", { name: "Go to previous page" }).click();
  await expect(page.getByText("1 to 50 of 134")).toBeAttached();
  // Opening an email far down and coming back keeps the place in the list.
  await list(page).getByRole("listitem").nth(30).getByRole("button").first().click();
  await expect(page.getByRole("article", { name: "Opened email" })).toBeVisible();
  expect(await scrollTop(page)).toBe(0);
  await page.getByRole("button", { name: "Back to Inbox" }).click();
  await expect.poll(() => scrollTop(page)).toBeGreaterThan(1000);
  await expect(list(page).getByRole("listitem").nth(30).getByRole("button").first()).toBeFocused();
});

for (const [state, copy] of [
  ["empty", "Your inbox is empty."], ["failed", "Couldn’t load your inbox."], ["outdated", "Your agent needs an update to show your inbox."],
  ["partial", "Couldn’t load Work · example.com (neha.home@example.com)."],
] as const) {
  test(`says so when the inbox is ${state}`, async ({ page }, testInfo) => {
    await open(page, 390, "light", `data-inbox="${state}" ${state === "partial" ? 'data-boxes="2"' : ""}`);
    await expect(page.getByText(copy)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`${state}-390.png`) });
  });
}

test("a missing permission offers one way to allow changes", async ({ page }, testInfo) => {
  await open(page, 390, "light", 'data-inbox="blocked"');
  await row(page, /Orbit Mobile/).hover();
  await page.getByRole("group", { name: "Actions for Your December bill is ready" }).first().getByRole("button", { name: "Archive" }).click();
  await expect(page.getByRole("button", { name: "Allow changes" })).toHaveCount(1);
  await expect(row(page, /Orbit Mobile/)).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("permission-390.png") });
});

test.describe("with a finger", () => {
  test.use({ hasTouch: true, isMobile: true });

  test("an email opens again from the same row after going back", async ({ page }) => {
    await open(page, 390);
    for (let time = 0; time < 3; time++) {
      const box = (await row(page, /Sam Iyer/).boundingBox())!;
      const at = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
      // A row that is not drawn is still found by its name, so this asks what is under the finger.
      expect(await page.evaluate(({ x, y }) => !!document.elementFromPoint(x, y)?.closest("li"), at)).toBe(true);
      await page.touchscreen.tap(at.x, at.y);
      await expect(page.getByRole("article", { name: "Opened email" })).toBeVisible();
      await page.getByRole("button", { name: "Back to Inbox" }).tap();
      await expect(page.getByRole("article", { name: "Opened email" })).toHaveCount(0);
    }
  });

  test("swipes right to archive and left to snooze, and scrolls without doing either", async ({ browserName, page }, testInfo) => {
    test.skip(browserName === "webkit", "The finger is moved through Chromium's own protocol.");
    await open(page, 390);
    const touch = await page.context().newCDPSession(page);
    const drag = async (name: RegExp, dx: number, dy: number, release = true) => {
      const box = (await row(page, name).boundingBox())!;
      const from = { x: 190, y: box.y + box.height / 2 };
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [from] });
      for (let step = 1; step <= 8; step++) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: from.x + (dx * step) / 8, y: from.y + (dy * step) / 8 }] });
      }
      if (release) await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    };
    const changes = () => page.evaluate(() => (window as unknown as { __mailInbox: { changes: [string, number][] } }).__mailInbox.changes);
    await drag(/Sam Iyer/, 110, 0, false);
    await page.screenshot({ path: testInfo.outputPath("swipe-390.png") });
    await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    await expect.poll(changes).toEqual([["archive", 1]]);
    await drag(/Orbit Mobile/, -110, 0);
    await expect(page.getByRole("dialog", { name: "Snooze" })).toBeVisible();
    await page.getByTestId("when-tomorrow").click();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await mailMenu(page).click();
    await expect(page.getByRole("menuitem", { name: "Snoozed, 1" })).toBeVisible();
    await page.keyboard.press("Escape");
    await expect(page.getByRole("menuitem")).toHaveCount(0);
    await drag(/William Hart/, 6, -160);
    await expect.poll(() => scrollTop(page)).toBeGreaterThan(60);
    expect(await changes()).toHaveLength(1);
    await expect(page.getByRole("article", { name: "Opened email" })).toHaveCount(0);
    // No hover on a phone: the star is always there, and big enough to touch.
    const star = page.getByRole("button", { name: /^Star Signed lease/ }).first();
    const target = (await star.boundingBox())!;
    expect(Math.min(target.width, target.height)).toBeGreaterThanOrEqual(44);
  });
});

for (const width of [320, 390, 768, 1024, 1280, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`every place is a tab or in the Inbox menu at ${width}px in ${theme}`, async ({ page }, testInfo) => {
      test.slow();
      const errors = await open(page, width, theme, 'data-counts="large" data-boxes="2"');
      const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${theme}.png`) });
      await expect(page.getByRole("heading", { name: "24,690 unread in your inbox" })).toBeVisible();
      const hero = page.locator(TITLE);
      const banner = (await hero.boundingBox())!;
      // On the narrowest phone a five-digit count takes a second line.
      if (width >= 390) expect(banner.height).toBe(44);
      await shot("inbox");
      expect(await uncovered(page)).toBe(true);
      await whole(page);
      const search = page.getByRole(phone(page) ? "button" : "combobox", { name: "Search mail" });
      const found = (await search.boundingBox())!;
      // One row, right under the title: every control is as tall as a finger, on one line, and says what it does.
      const row1 = [mailMenu(page),  page.getByRole("button", { name: "Select", exact: true }), ...(phone(page) ? [] : [page.getByRole("button", { name: "Compose" })])];
      for (const control of row1) {
        const at = (await control.boundingBox())!;
        expect([at.height, at.y + at.height / 2]).toEqual([44, found.y + found.height / 2]);
        expect(at.width).toBeGreaterThanOrEqual(44);
        expect(at.y - banner.y - banner.height).toBe(12);
      }
      const words = search.locator("span").first();
      if (phone(page)) expect(await words.evaluate((text) => text.parentElement!.scrollWidth <= text.parentElement!.clientWidth), "Search mail is whole").toBe(true);
      // No sidebar at any width: three tabs, and one menu for the lists under Inbox.
      await expect(page.getByRole("navigation", { name: "Mail" })).toHaveCount(0);
      await expect(page.getByRole("tablist", { name: "Mail" }).getByRole("tab")).toHaveText(["Overview", "Inbox", "Follow-ups"]);
      await mailMenu(page).click();
      // The lists, then a switch for each mailbox, then how the lists look.
      const items = page.getByRole("menu").getByRole("group", { name: "Lists" }).getByRole("menuitemradio");
      await expect(items).toHaveCount(7);
      await expect(page.getByRole("menuitemcheckbox", { name: "Compact view" })).toBeVisible();
      await expect(page.getByRole("menu").getByRole("group", { name: "Mailboxes" }).getByRole("menuitemcheckbox")).toHaveCount(2);
      expect(await page.getByRole("menu").evaluate((menu) => menu.scrollWidth <= menu.clientWidth), "nothing slides sideways").toBe(true);
      for (const item of [...await items.all(), ...await page.getByRole("menuitemcheckbox").all()]) expect((await item.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      // Every name starts at the same place, beside its icon.
      expect(new Set(await items.evaluateAll((all) => all.map((item) => { const range = document.createRange(); range.selectNodeContents([...item.querySelectorAll("span")].find((span) => /^(Main|Starred|Receipts|Sent|Drafts|Spam|Trash)$/.test(span.textContent!))!); return Math.round(range.getBoundingClientRect().x); }))).size).toBe(1);
      await shot("menu");
      await page.keyboard.press("Escape");
      await expect(mailMenu(page)).toBeFocused();
      await row(page, /Sam Iyer/).click();
      await expect(page.getByRole("link", { name: "example.com/plan" })).toBeVisible();
      await shot("email");
      await page.getByRole("button", { name: "Back to Inbox" }).click();
      for (const name of PLACES) {
        await goToMail(page, name);
        await atMail(page, name);
        // The title and the controls under it never move from one list to the next, and there is never a second row of tabs.
        const here = (await hero.first().boundingBox())!;
        expect([here.x, here.y], name).toEqual([banner.x, banner.y]);
        if (width >= 390) expect(here.height, name).toBe(name === "Overview" ? 96 : 44);
        if (name === "Overview" || name === "Follow-ups") {
          // Searching and writing belong to the Inbox.
          await expect(search, name).toHaveCount(0);
          await expect(page.getByRole("button", { name: "Compose" }), name).toHaveCount(0);
        } else {
          const at = (await search.boundingBox())!;
          // Drafts cannot be chosen, so without Select the search takes its room.
          expect([at.x, at.y - here.y - here.height, at.height], name).toEqual([found.x, 12, found.height]);
          if (name !== "Drafts") expect(at.width, name).toBe(found.width);
          await expect(hero.getByRole("heading"), name).toHaveText(name === "Inbox" ? /^24,6\d\d unread in your inbox$/ : name);
        }
        await expect(page.locator(`[role="tablist"]:visible`), name).toHaveCount(1);
        expect(await fits(page), name).toBe(true);
        if (["Overview", "Sent", "Drafts", "Follow-ups"].includes(name)) { await page.waitForTimeout(150); await shot(name.toLowerCase()); }
      }
      expect(await page.evaluate(() => (window as unknown as { __mailInbox: { changes: [string, number][] } }).__mailInbox.changes.filter(([action]) => action !== "mark_read"))).toEqual([]);
      expect(errors).toEqual([]);
    });
  }
}

for (const [width, theme] of [[360, "light"], [390, "dark"], [768, "light"], [1280, "dark"]] as const) {
  test(`filters narrow Sent and one press clears them at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme, 'data-counts="large"', "sent");
    const filters = page.getByRole("group", { name: "Filters" });
    await expect(list(page).getByRole("listitem")).toHaveCount(50);
    const first = (await list(page).boundingBox())!.y;
    await filters.getByRole("button", { name: "To", exact: true }).click();
    const person = page.getByRole("textbox", { name: "Name or email address" });
    await expect(person).toBeFocused();
    if (width < 768) expect(parseFloat(await person.evaluate((field) => getComputedStyle(field).fontSize))).toBeGreaterThanOrEqual(16);
    await person.fill("Elena Fischer, International Research Partnerships");
    await page.screenshot({ path: testInfo.outputPath(`filter-to-${width}-${theme}.png`) });
    await page.keyboard.press("Enter");
    await filters.getByRole("button", { name: "Any time. Change" }).click();
    await page.screenshot({ path: testInfo.outputPath(`filter-time-${width}-${theme}.png`) });
    await page.getByRole("menuitem", { name: "Last 7 days" }).click();
    expect(page.url()).toBe("http://localhost/one/gmail?workspace=sent&days=7");
    await expect(list(page).getByRole("listitem").first()).toContainText("To: Dr. Elena Fischer");
    expect((await list(page).boundingBox())!.y).toBe(first);
    expect(await fits(page)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`filtered-${width}-${theme}.png`) });
    await filters.getByRole("button", { name: "Clear" }).click();
    await expect(list(page).getByRole("listitem")).toHaveCount(50);
    expect(errors).toEqual([]);
  });
}

for (const width of [390, 1280]) {
  test(`only the Overview has a banner, and it can be hidden and brought back at ${width}px`, async ({ page }, testInfo) => {
    const errors = await open(page, width, "light", 'data-boxes="2"');
    await expect(page.locator("[data-mail-hero]:visible")).toHaveCount(0);
    await goToMail(page, "Overview");
    const hide = page.getByRole("button", { name: "Hide banner" }).locator("visible=true");
    const close = (await hide.boundingBox())!;
    expect([close.width, close.height]).toEqual([44, 44]);
    await hide.click();
    for (const name of ["Inbox", "Overview", "Follow-ups"]) {
      await goToMail(page, name);
      await expect(page.locator("[data-mail-hero]:visible"), name).toHaveCount(0);
      expect(await fits(page), name).toBe(true);
    }
    // What the banner did is still at hand.
    await goToMail(page, "Overview");
    await expect(page.getByRole("button", { name: /^Review emails/ })).toBeVisible();
    await expect(page.getByRole("button", { name: /^Mail history/ })).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`no-banner-${width}.png`) });
    await goToMail(page, "Inbox");
    await expect(page.getByRole("button", { name: "Check for new mail" })).toBeVisible();
    await expect(page.getByRole("button", { name: "Show banner" })).toHaveCount(0);
    await goToMail(page, "Overview");
    await page.getByRole("button", { name: "Show banner" }).click();
    await expect(page.locator("[data-mail-hero]:visible")).toHaveCount(1);
    expect(errors).toEqual([]);
  });
}

test("on the narrowest phone the mailbox is readable and clear of the screen's name", async ({ page }) => {
  await open(page, 360, "light", 'data-boxes="2"');
  const chip = page.getByRole("button", { name: "Mailbox All mailboxes. Change" });
  const words = await chip.locator("span").first().evaluate((span) => [span.scrollWidth, span.clientWidth] as const);
  expect(words[0]).toBeLessThanOrEqual(words[1]);
  await chip.click();
  await page.getByRole("menuitemcheckbox", { name: /neha@northwind\.example/ }).click();
  await page.keyboard.press("Escape");
  const one = page.getByRole("button", { name: "Mailbox Work · example.com (neha.home@example.com). Change" });
  await expect(one).toBeFocused();
  const title = (await page.getByTestId("top-app-bar-breadcrumb-trail").locator("span").last().boundingBox())!;
  expect((await one.boundingBox())!.x).toBeGreaterThan(title.x + title.width);
});

test("a mailbox chosen on one tab is followed by every place", async ({ page }) => {
  await open(page, 1280, "light", 'data-boxes="2"');
  await expect(page.getByText("1 to 50 of 174")).toBeAttached();
  const switcher = page.getByRole("button", { name: "Mailbox All mailboxes. Change" });
  // Every tab names it at the same place, in the top bar. The Inbox also has it in its menu of lists.
  await goToMail(page, "Overview");
  const at = await switcher.boundingBox();
  await goToMail(page, "Follow-ups");
  expect(await switcher.boundingBox()).toEqual(at);
  await goToMail(page, "Inbox");
  expect(await switcher.boundingBox()).toEqual(at);
  await mailMenu(page).click();
  await page.getByRole("menuitemcheckbox", { name: /neha@northwind\.example/ }).click();
  await page.keyboard.press("Escape");
  await expect(list(page).getByRole("listitem")).toHaveCount(40);
  await page.evaluate(() => { (window as unknown as { __mailInbox: { boxes: string[] } }).__mailInbox.boxes.length = 0; });
  for (const name of ["Sent", "Drafts", "Receipts"]) {
    await goToMail(page, name);
    await expect(list(page).getByRole("listitem").first()).toBeVisible();
  }
  expect(await page.evaluate(() => [...new Set((window as unknown as { __mailInbox: { boxes: string[] } }).__mailInbox.boxes)])).toEqual(["home"]);
});

for (const [width, theme] of [[320, "light"], [390, "dark"], [768, "light"], [1280, "dark"]] as const) {
  test(`mailboxes are switched in the menu of lists at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    await open(page, width, theme, 'data-boxes="2"');
    const place = await mailMenu(page).boundingBox();
    await mailMenu(page).click();
    const work = page.getByRole("menuitemcheckbox", { name: /neha@northwind\.example/ });
    await work.click();
    // The list behind changes at once and the menu stays open. The last one on cannot be switched off.
    await expect(work).toHaveAttribute("aria-checked", "false");
    await expect(page.getByRole("list", { name: "Conversations", includeHidden: true }).getByRole("listitem", { includeHidden: true })).toHaveCount(40);
    // A phone keeps room beside the menu to tap it away.
    const menu = (await page.getByRole("menu").boundingBox())!;
    expect(menu.width).toBeLessThanOrEqual(288);
    expect(menu.y + menu.height, "every entry is on screen").toBeLessThanOrEqual(page.viewportSize()!.height);
    const home = page.getByRole("menuitemcheckbox", { name: /neha\.home@example\.com/ });
    await home.click({ force: true });
    await expect(home).toHaveAttribute("aria-checked", "true");
    await page.screenshot({ path: testInfo.outputPath(`mailboxes-${width}-${theme}.png`) });
    await page.mouse.click(width - 8, menu.y + menu.height / 2);
    await expect(page.getByRole("menu")).toHaveCount(0);
    const button = page.getByRole("button", { name: "Main, Work · example.com (neha.home@example.com). Choose a list" });
    const at = (await button.boundingBox())!;
    expect([at.x, at.y, at.height]).toEqual([place!.x, place!.y, 44]);
    // A phone has no room for the name, so the button only turns blue and moves nothing.
    if (phone(page)) expect(at.width).toBe(place!.width);
    else await expect(button.getByText("Work · example.com")).toBeVisible();
    expect(await fits(page)).toBe(true);
  });
}

for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"]] as const) {
  test(`choosing moves no name and hides no star at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    await open(page, width, theme);
    for (const view of ["Expanded", "Compact"]) {
      if (view === "Compact") await toggleCompact(page);
      const places = () => list(page).getByRole("listitem").evaluateAll((rows) => rows.slice(0, 12).map((item) => {
        const name = item.querySelector("[data-mail-open] > span:nth-child(2)")!.getBoundingClientRect();
        const star = item.querySelector('[aria-label^="Star "]')!;
        const box = star.getBoundingClientRect();
        return [name.x, name.y, box.x, box.y, getComputedStyle(star).opacity, star.getAttribute("aria-pressed"), item.getBoundingClientRect().height];
      }));
      await expect(list(page).locator('[aria-label^="Star "][aria-pressed="true"]').first()).toBeVisible();
      const before = await places();
      expect(before.some((row) => row[5] === "true")).toBe(true);
      expect(new Set(before.map((row) => row[4]))).toEqual(new Set(["1"]));
      await page.getByRole("button", { name: "Select", exact: true }).click();
      expect(await places()).toEqual(before);
      await row(page, /Sam Iyer/).click();
      expect(await places()).toEqual(before);
      await page.screenshot({ path: testInfo.outputPath(`choosing-${view}-${width}-${theme}.png`) });
      await page.getByRole("button", { name: "Done" }).click();
      expect(await places()).toEqual(before);
    }
  });
}

for (const width of [390, 1280]) {
  test(`each section keeps its page and place at ${width}px`, async ({ page }, testInfo) => {
    await open(page, width, "light");
    const scroller = page.locator('[data-app-scroll-root="true"]').first();
    const top = () => scroller.evaluate((element) => Math.round(element.scrollTop));
    await expect(row(page, /Sam Iyer/)).toBeVisible();
    await page.getByRole("button", { name: "Go to next page" }).click();
    const range = page.getByText(/^51 to /);
    await expect(range).toBeAttached();
    await scroller.evaluate((element) => { element.scrollTop = 300; });
    await expect.poll(top).toBe(300);
    for (const name of ["Sent", "Drafts", "Receipts"]) {
      await goToMail(page, name);
      await atMail(page, name);
      await expect.poll(top).toBe(0);
      await expect(list(page).getByRole("listitem").first()).toBeVisible();
      await page.screenshot({ path: testInfo.outputPath(`loaded-${name}-${width}.png`) });
    }
    await goToMail(page, "Inbox");
    await expect(range).toBeAttached();
    await expect.poll(top).toBe(300);
    if (width < 768) return;
    // An email opened from here, then another section: the place that is kept is the list's.
    await list(page).getByRole("listitem").nth(6).getByRole("button").first().evaluate((item: HTMLElement) => item.click());
    await expect(page.getByRole("article", { name: "Opened email" })).toBeVisible();
    await goToMail(page, "Overview");
    await atMail(page, "Overview");
    await goToMail(page, "Inbox");
    await expect(page.getByRole("article", { name: "Opened email" })).toHaveCount(0);
    await expect.poll(top).toBe(300);
  });
}

for (const [link, name] of [["overview", "Overview"], ["followups", "Follow-ups"], ["sent", "Sent"], ["drafts", "Drafts"], ["receipts", "Receipts"]] as const) {
  test(`a link to ${link} opens ${name}`, async ({ page }) => {
    await open(page, 1280, "light", "", link);
    await atMail(page, name);
    expect(await uncovered(page)).toBe(true);
  });
}
for (const [width, theme] of [[360, "dark"], [390, "light"], [768, "light"], [1280, "light"], [1280, "dark"]] as const) {
  test(`Receipts says what this month adds up to at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    test.slow();
    const cases = [
      ["one", "", "December spending$412.60"],
      ["all", 'data-boxes="2"', "December spending$432.60"],
      ["large", 'data-receipts="large"', "December spending$1,284,512.40, ₹9,48,210, −€120.50Some receipts weren’t read."],
      ["none", 'data-receipts="none"', "December spendingNo payments"],
      ["slow", 'data-receipts="slow"', "December spendingAdding up…"],
    ] as const;
    for (const [name, attributes, copy] of cases) {
      const tab = await page.context().newPage();
      const errors = await open(tab, width, theme, attributes, "receipts");
      const total = tab.getByRole("status").filter({ hasText: "December spending" });
      await expect(total, name).toHaveText(copy);
      await expect(list(tab), name).toBeVisible();
      const box = (await total.locator("..").boundingBox())!, rows = (await list(tab).boundingBox())!;
      // In line with the list and above it, and as tall while it is still being added up.
      expect([box.x, box.width], name).toEqual([rows.x, rows.width]);
      expect(box.y + box.height, name).toBeLessThan(rows.y);
      if (name !== "large" && name !== "all") expect(Math.abs(box.height - 111), name).toBeLessThan(1);
      expect(await total.evaluate((node) => [node, ...node.children].every((part) => part.scrollWidth <= part.clientWidth)), name).toBe(true);
      expect(await fits(tab), name).toBe(true);
      await tab.screenshot({ path: testInfo.outputPath(`receipts-${name}-${width}-${theme}.png`) });
      expect(errors).toEqual([]);
      await tab.close();
    }
  });
}
for (const [width, theme] of [[360, "dark"], [390, "light"], [1280, "light"], [1280, "dark"]] as const) {
  test(`Receipts opens what repeats, and keeps a category at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme, "", "receipts");
    await expect(page.getByRole("list", { name: "Recurring payments" })).toHaveCount(0);
    const view = page.getByRole("button", { name: "View recurring costs" });
    expect((await view.boundingBox())!.y).toBeLessThan((await page.getByRole("button", { name: "See why 3 aren’t counted" }).boundingBox())!.y);
    // The three lines of the card are evenly spaced.
    const middle = (text: string) => page.getByText(text, { exact: true }).evaluate((node) => { const range = document.createRange(); range.selectNodeContents(node); const box = range.getBoundingClientRect(); return box.y + box.height / 2; });
    const [month, recurring, math] = [await middle("December spending"), await middle("View recurring costs"), await middle("See why 3 aren’t counted")];
    expect(Math.abs(recurring! - month! - (math! - recurring!))).toBeLessThanOrEqual(1);
    await view.click();
    const all = page.getByRole("dialog", { name: "Recurring costs" });
    const list = all.getByRole("list", { name: "Recurring payments" });
    // What went well over its usual amount is first.
    await expect(list.getByRole("listitem")).toHaveCount(5);
    await expect(list.getByRole("listitem").first()).toContainText("Streambox");
    await expect(list.getByRole("listitem").first()).toContainText("Up $4");
    await expect(list.getByRole("listitem").nth(1)).toContainText("Metro Power and Water of Northfold");
    expect(await all.evaluate((node) => [node, ...node.querySelectorAll("ul, li")].every((part) => part.scrollWidth <= part.clientWidth + 1))).toBe(true);
    for (const height of await all.getByRole("button").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))) expect(height).toBeGreaterThanOrEqual(44);
    await page.waitForTimeout(400);
    await page.screenshot({ path: testInfo.outputPath(`recurring-${width}-${theme}.png`) });

    await list.getByRole("button", { name: /^Streambox/ }).click();
    const one = page.getByRole("dialog", { name: "Streambox" });
    await expect(one).toContainText("Streambox is $19.99, up 25.0% from your usual $15.99.");
    await expect(one.getByRole("list", { name: "Past payments" }).getByRole("listitem")).toHaveCount(4);
    expect(await one.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
    await page.screenshot({ path: testInfo.outputPath(`recurring-one-${width}-${theme}.png`) });
    await one.getByRole("list", { name: "Past payments" }).getByRole("button").first().click();
    await one.getByRole("button", { name: "Choose a category" }).click();
    await page.getByRole("menuitem", { name: "Subscriptions" }).click();
    await expect(one.getByRole("button", { name: "Category: Subscriptions. Change" })).toBeVisible();
    await one.getByRole("button", { name: "File", exact: true }).click();
    await expect(one.getByRole("button", { name: "Filed" })).toHaveAttribute("aria-pressed", "true");
    // A category is for the shop, so its other receipts have it too. Filing is for the one receipt.
    await one.getByRole("button", { name: "Back to Streambox" }).click();
    await one.getByRole("list", { name: "Past payments" }).getByRole("button").nth(1).click();
    await expect(one.getByRole("button", { name: "Category: Subscriptions. Change" })).toBeVisible();
    await expect(one.getByRole("button", { name: "File", exact: true })).toHaveAttribute("aria-pressed", "false");
    await one.getByRole("button", { name: "Back to Streambox" }).click();
    // Not recurring, it stays in reach, so it can be put back at any time.
    await one.getByRole("button", { name: "Not recurring" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(4);
    await expect(all.getByRole("list", { name: "Not recurring" })).toContainText("Streambox");
    await all.getByRole("button", { name: "Undo, Streambox" }).click();
    await expect(list.getByRole("listitem")).toHaveCount(5);
    // Going back finds the row that was pressed.
    await list.getByRole("button", { name: /^Notely/ }).click();
    await page.getByRole("button", { name: "Back to recurring costs" }).click();
    await expect(list.getByRole("button", { name: /^Notely/ })).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(all).toHaveCount(0);
    expect(errors).toEqual([]);
  });
  test(`Receipts shows the math behind the total at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    for (const [name, attributes, copy] of [["one", 'data-delay="300"', "13 purchases$580.591 refund−$167.99Total$412.60"], ["large", 'data-receipts="large"', "1 purchase$1,284,512.40Total$1,284,512.401 purchase₹9,48,210Total₹9,48,2101 refund−€120.50Total−€120.50"]] as const) {
      const tab = await page.context().newPage();
      const pictures: string[] = [];
      await tab.route("https://pictures.test/**", (route) => {
        pictures.push(route.request().url());
        return route.fulfill({ contentType: "image/svg+xml", body: '<svg xmlns="http://www.w3.org/2000/svg" width="180" height="48"><rect width="180" height="48" rx="8" fill="#e2b04a"/></svg>' });
      });
      const errors = await open(tab, width, theme, attributes, "receipts");
      await tab.getByRole("button", { name: /^See why/ }).click();
      const math = tab.getByRole("dialog", { name: "December spending" });
      await expect(math.getByLabel("How it adds up"), name).toHaveText(copy);
      await expect(math.getByRole("list", { name: "Counted", exact: true }).getByRole("button").first()).toContainText("Oak Lane");
      const unclear = math.getByRole("list", { name: "Unclear, not counted" });
      if (name === "one") {
        // Every unclear receipt can be answered, and the total follows.
        await expect(unclear.getByRole("listitem")).toHaveCount(3);
        await tab.waitForTimeout(400);
        await tab.screenshot({ path: testInfo.outputPath(`answer-ask-${width}-${theme}.png`) });
        const studio = unclear.getByRole("listitem").filter({ hasText: "Lee Studio" });
        await studio.getByRole("button", { name: "I paid this" }).click();
        await studio.getByRole("textbox").fill("abc");
        await studio.getByRole("button", { name: "Add" }).click();
        await expect(studio.getByRole("alert")).toBeVisible();
        expect(await math.evaluate((node) => [node, ...node.querySelectorAll("li, ul, form")].every((part) => part.scrollWidth <= part.clientWidth + 1))).toBe(true);
        await tab.screenshot({ path: testInfo.outputPath(`answer-amount-${width}-${theme}.png`) });
        await studio.getByRole("textbox").fill("1,020.50");
        await studio.getByRole("button", { name: "Add" }).click();
        await expect(math.getByLabel("How it adds up")).toContainText("Total$1,433.10");
        await unclear.getByRole("listitem").filter({ hasText: "Harbor Inn" }).getByRole("button", { name: "Not a cost" }).click();
        await expect(unclear.getByRole("listitem")).toHaveCount(1);
        await math.getByRole("list", { name: "Left out by you" }).scrollIntoViewIfNeeded();
        await tab.screenshot({ path: testInfo.outputPath(`answer-done-${width}-${theme}.png`) });
        for (const undo of [/^Undo, Lee Studio/, /^Undo, Harbor Inn/]) await math.getByRole("button", { name: undo }).click();
        await expect(unclear.getByRole("listitem")).toHaveCount(3);
        await expect(math.getByLabel("How it adds up")).toHaveText(copy);
      }
      await tab.waitForTimeout(400);
      // Nothing is wider than the window, and every row can be pressed.
      expect(await math.evaluate((node) => [node, ...node.querySelectorAll("li, dl div, ul")].every((part) => part.scrollWidth <= part.clientWidth + 1)), name).toBe(true);
      for (const box of await math.getByRole("listitem").getByRole("button").evaluateAll((nodes) => nodes.map((node) => node.getBoundingClientRect().height))) expect(box).toBeGreaterThanOrEqual(44);
      await tab.screenshot({ path: testInfo.outputPath(`math-${name}-${width}-${theme}.png`) });
      if (name === "one") {
        await math.getByRole("button", { name: /^Sort: / }).click();
        await tab.screenshot({ path: testInfo.outputPath(`math-sort-${width}-${theme}.png`) });
        await tab.getByRole("menuitem", { name: "Least expensive" }).click();
        await expect(math.getByRole("list", { name: "Counted", exact: true }).getByRole("button").nth(1)).toContainText("City Parking");
        await expect(tab.getByRole("menu")).toHaveCount(0);
        // Sorting again works, and Escape in the menu leaves the window open.
        await math.getByRole("button", { name: /^Sort: / }).click();
        await tab.getByRole("menuitem", { name: "Newest" }).click();
        await expect(math.getByRole("list", { name: "Counted", exact: true }).getByRole("button").first()).toContainText("Fernbank Books");
        await expect(tab.getByRole("menu")).toHaveCount(0);
        await math.getByRole("button", { name: /^Sort: / }).click();
        await tab.keyboard.press("Escape");
        await expect(math).toBeVisible();
        // An email opens in the same window, from its top. Going back finds the row that was pressed.
        const last = math.getByRole("button", { name: /^Oak Lane.*Refund/ });
        // The window keeps its size and place in every frame, from the list to the loaded email.
        await math.evaluate((node) => {
          const sizes = new Set<string>();
          Object.assign(window, { sizes });
          const look = () => { const { y, height } = node.getBoundingClientRect(); sizes.add(`${Math.round(y)} ${Math.round(height)}`); requestAnimationFrame(look); };
          look();
        });
        await last.click();
        await expect(math.getByRole("button", { name: "Back to the list" })).toBeInViewport();
        await expect(math.getByText("Loading conversation")).toBeAttached();
        await tab.screenshot({ path: testInfo.outputPath(`math-loading-${width}-${theme}.png`) });
        await expect(math.getByLabel("How it adds up")).toBeHidden();
        // As the shop sent it, with its pictures, whole and inside the window.
        const email = math.getByTitle("Email");
        await expect(email.contentFrame().getByRole("heading", { name: "Your refund is on its way" })).toBeVisible();
        const whole = () => email.evaluate((frame: HTMLIFrameElement) => {
          const inside = frame.contentDocument!.documentElement;
          return inside.scrollWidth <= frame.clientWidth && inside.getBoundingClientRect().height <= frame.clientHeight + 1;
        });
        // The agent fetched it: nothing was asked of the shop itself.
        await expect.poll(() => email.contentFrame().getByAltText("Oak Lane").evaluate((image: HTMLImageElement) => image.naturalWidth)).toBe(180);
        expect(pictures).toEqual([]);
        await expect.poll(whole).toBe(true);
        expect(await math.evaluate((node) => node.scrollWidth <= node.clientWidth)).toBe(true);
        await tab.waitForTimeout(200);
        await tab.screenshot({ path: testInfo.outputPath(`math-email-${width}-${theme}.png`) });
        await math.getByRole("button", { name: "Back to the list" }).click();
        await expect(last).toBeInViewport();
        await expect(last).toBeFocused();
        expect(await tab.evaluate(() => [...(window as unknown as { sizes: Set<string> }).sizes])).toHaveLength(1);
        await expect(math.getByRole("button", { name: "Sort: Newest. Change" })).toBeAttached();
      }
      expect(await fits(tab), name).toBe(true);
      expect(errors).toEqual([]);
      await tab.close();
    }
  });
}
for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"], [768, "light"], [360, "light"]] as const) {
  test(`search suggests as you type and lists every result at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme);
    if (width < 768) await page.getByRole("button", { name: "Search mail" }).click();
    else await page.getByRole("combobox", { name: "Search mail" }).click();
    const box = page.getByRole("combobox", { name: "Search mail" });
    await expect(box).toBeFocused();
    await page.keyboard.type("pri");
    await expect(page.getByRole("option", { name: /^Priya Nair, priya/ })).toBeVisible();
    await expect(page.getByRole("option", { name: /Signed lease and next steps/ }).first()).toBeVisible();
    await expect(page.getByRole("option")).toHaveCount(7);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    if (width < 768) {
      const sheet = (await page.getByRole("dialog", { name: "Search mail" }).boundingBox())!;
      expect([sheet.x, sheet.width]).toEqual([0, width]);
    }
    await page.screenshot({ path: testInfo.outputPath(`search-typing-${width}-${theme}.png`) });
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Search results" })).toBeVisible();
    await expect(page.getByRole("dialog")).toHaveCount(0);
    await expect(list(page).getByRole("listitem").first()).toContainText("Priya Nair");
    await page.getByRole("button", { name: "Has attachment", exact: true }).click();
    await expect(page.getByRole("button", { name: "Has attachment", exact: true })).toHaveAttribute("aria-pressed", "true");
    await expect(list(page).getByRole("listitem").first()).toContainText("Priya Nair");
    await page.screenshot({ path: testInfo.outputPath(`search-results-${width}-${theme}.png`) });
    expect(page.url()).toBe("http://localhost/one/gmail?workspace=inbox");
    await page.getByRole("button", { name: "Clear search" }).click();
    await atMail(page, "Inbox");
    expect(errors).toEqual([]);
  });
}

for (const [width, theme] of [[390, "light"], [390, "dark"], [1280, "light"], [1280, "dark"], [360, "light"]] as const) {
  test(`snoozes an email and brings it back at ${width}px in ${theme}`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme);
    const shot = (name: string) => page.screenshot({ path: testInfo.outputPath(`snooze-${name}-${width}-${theme}.png`) });
    await row(page, /Sam Iyer/).click();
    const actions = page.getByRole("group", { name: "Email actions" });
    const bar = (await actions.boundingBox())!;
    expect(bar.x + bar.width).toBeLessThanOrEqual(width);
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
    await actions.getByRole("button", { name: "Snooze" }).click();
    const dialog = page.getByRole("dialog", { name: "Snooze" });
    await expect(dialog.getByText("Hidden in One until then. Gmail still shows it.")).toBeVisible();
    await shot("when");
    await dialog.getByRole("button", { name: /^Tomorrow/ }).click();
    await expect(page.getByText(/^Snoozed until Dec 23, 9:00/)).toBeVisible();
    await expect(row(page, /Sam Iyer, Revised floor plan/)).toHaveCount(0);
    await shot("done");
    await openSnoozed(page);
    await expect(page.getByRole("list", { name: "Snoozed emails" })).toContainText("Sam Iyer");
    await shot("list");
    await page.getByRole("button", { name: /^Bring back/ }).click();
    await expect(row(page, /Sam Iyer/)).toBeVisible();
    await mailMenu(page).click();
    await expect(page.getByRole("menuitemradio")).toHaveCount(7);
    await expect(page.getByRole("menuitem", { name: "Snoozed", exact: true })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

for (const [width, theme] of [[360, "dark"], [390, "light"], [768, "light"], [1280, "dark"]] as const) {
  test(`writes and schedules a reply in One at ${width}px`, async ({ page }, testInfo) => {
    const errors = await open(page, width, theme);
    await row(page, /Sam Iyer/).click();
    await page.getByRole("button", { name: /^Reply to/ }).last().click();
    const dialog = page.getByRole("dialog", { name: "Reply" });
    const message = dialog.getByLabel("Message", { exact: true });
    await expect(message).toBeFocused();
    await expect(message).toHaveValue("");
    await dialog.getByRole("button", { name: "Write it for me" }).click();
    await expect(message).toHaveValue(/wider aisle/);
    await dialog.getByRole("button", { name: "Undo" }).click();
    await expect(message).toHaveValue("");
    await message.fill("The wider aisle works.");
    // The main button is on screen without scrolling, nothing is cut off, and every button can be hit.
    await expect(dialog.getByRole("button", { name: "Confirm and send", exact: true })).toBeInViewport({ ratio: 1 });
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true);
    for (const target of await dialog.getByRole("button").all()) expect((await target.boundingBox())!.height).toBeGreaterThanOrEqual(43.5);
    await page.screenshot({ path: testInfo.outputPath(`reply-send-${width}-${theme}.png`) });
    await page.getByRole("button", { name: "Send later", exact: true }).click();
    const times = page.getByRole("dialog", { name: "Send later" });
    await expect(times.getByText(/^Times are in /)).toBeVisible();
    await page.screenshot({ path: testInfo.outputPath(`reply-times-${width}-${theme}.png`) });
    await times.getByRole("button", { name: /^Tomorrow/ }).click();
    await expect(page.getByLabel("Send at")).toHaveValue("2026-12-23T09:00");
    await page.screenshot({ path: testInfo.outputPath(`reply-schedule-${width}-${theme}.png`) });
    await page.getByRole("button", { name: "Schedule send" }).click();
    await expect(page.getByText(/^Scheduled for Dec 23, 9:00/)).toBeVisible();
    expect(errors).toEqual([]);
  });
}
