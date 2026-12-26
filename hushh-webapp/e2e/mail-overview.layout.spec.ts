import { expect, type Page, test } from "@playwright/test";

import { awaitProductFont } from "./fixtures/product-font";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { atMail, goToMail, mailTab } from "./fixtures/mail-places";

/** Mail's one sidebar. On a phone it is not drawn, but its buttons are there and do the same. */

test.use({ timezoneId: "Asia/Kolkata", locale: "en-IN" });

let script: string;
let css: string;
let disposeFixture: (() => void) | undefined;

test.beforeAll(async () => {
  const fixture = await buildMailWorkspaceFixture();
  script = fixture.script;
  css = fixture.css;
  disposeFixture = fixture.dispose;
});

test.afterAll(() => disposeFixture?.());

async function sharedReadingGutter(page: Page): Promise<number> {
  return page.evaluate(() =>
    parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--page-inline-gutter-standard"))
  );
}

for (const width of [360, 393, 430, 768, 1024, 1440]) test.describe(() => {
  // Phones and tablets are touched; desktops are pointed at.
  const touch = width < 1024;
  test.use({ hasTouch: touch });
  for (const theme of ["light", "dark"] as const) {
    for (const workspace of ["overview", "followups"] as const) {
      test(`Mail ${workspace} ${theme} at ${width}px uses the Mail agent column`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        const errors: string[] = [];
        page.on("pageerror", error => errors.push(error.message));
        await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
        await page.route("http://localhost/mail-workspace", route => route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html class="${theme}" data-workspace="${workspace}" data-brief-rise="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
        }));
        await page.goto("http://localhost/mail-workspace");
        await expect(mailTab(page, "Inbox")).toBeAttached();
        await awaitProductFont(page);
        const frame = page.locator(".app-page-shell");
        const geometry = await frame.evaluate(element => ({ width: element.getBoundingClientRect().width, gutter: parseFloat(getComputedStyle(element).paddingLeft) }));
        // The Mail agent column (--app-shell-agent: 55rem), the same measure as the top bar and the tab strip.
        expect(geometry.width).toBe(Math.min(width, 880));
        expect(geometry.gutter).toBe(await sharedReadingGutter(page));
        const header = page.getByTestId("top-app-bar-breadcrumb-trail");
        await expect(header).toHaveText("Mail");
        const title = await header.locator("span").last().evaluate(element => { const style = getComputedStyle(element); return [style.fontSize, style.lineHeight, style.fontWeight]; });
        expect(title).toEqual(["16px", "22px", "600"]);
        // The tabs start at the same left edge as the page.
        const shellBox = (await frame.boundingBox())!;
        const open = { overview: "Overview", followups: "Follow-ups" }[workspace];
        await atMail(page, open);
        expect((await page.getByRole("tablist", { name: "Mail" }).boundingBox())!.x).toBeCloseTo(shellBox.x + geometry.gutter, 0);
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (workspace === "overview") {
          // The brief leads: the banner, then the sections in the approved order. One mailbox needs no name.
          await expect(page.getByTestId("mail-account-chip")).toHaveCount(0);
          // Four cards; two of them wait on someone else, so two need the owner.
          await expect(page.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
          const overviewPanel = page.getByRole("region", { name: "Overview", exact: true });
          const banner = (await overviewPanel.locator('[data-mail-hero="overview"]').boundingBox())!;
          const hero = overviewPanel.locator('[data-mail-hero="overview"]');
          await expect(hero.getByRole("heading")).toHaveCSS("font-size", "16px");
          await expect(hero.getByRole("button", { name: "Review emails" })).toHaveCSS("font-size", "12px");
          expect(banner.x + banner.width).toBeCloseTo(shellBox.x + shellBox.width - geometry.gutter, 0);
          await expect(overviewPanel.getByTestId("attention-list").getByTestId("attention-card")).toHaveCount(2);
          // The two that wait on someone else are in the other tab.
          await expect(overviewPanel.getByTestId("attention-card").filter({ visible: true })).toHaveCount(2);
          await expect(page.getByTestId("show-all")).toHaveCount(0);
          await expect(page.getByRole("heading", { name: "Recent updates" })).toBeVisible();
          // Every control in the brief sits fully inside the frame, at the full 44px
          // touch size on phones and tablets and at least the compact 32px for a mouse.
          const frameBox = (await frame.boundingBox())!;
          const controls = await overviewPanel.getByRole("button").evaluateAll(elements =>
            elements.filter(element => (element as HTMLElement).offsetParent !== null).map(element => {
              const box = element.getBoundingClientRect();
              // A title is as tall as its words; on a phone the part a finger can reach is drawn around it.
              const reach = parseFloat(getComputedStyle(element, "::after").height) || 0;
              return { name: element.textContent?.trim() ?? "", left: box.left, right: box.right, height: Math.max(box.height, reach), title: element.matches("[data-testid=attention-thread], [data-slot=title]") };
            }));
          for (const control of controls) {
            expect(control.right, control.name).toBeLessThanOrEqual(frameBox.x + frameBox.width + 1);
            expect(control.left, control.name).toBeGreaterThanOrEqual(frameBox.x - 1);
            if (width < 768 || !control.title) expect(control.height, control.name).toBeGreaterThanOrEqual(touch ? 44 : 32);
          }
          await expect(overviewPanel.getByRole("button", { name: "Review emails", exact: true })).toBeVisible();
          // Finding, writing and tracking mail belong to the Inbox.
          for (const name of ["Follow-ups", "Sent", "Drafts", "Search", "Compose"]) await expect(overviewPanel.getByRole("button", { name, exact: true })).toHaveCount(0);
          await expect(overviewPanel.getByRole("searchbox")).toHaveCount(0);
          await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
          await expect(page.getByTestId("mail-row")).toHaveCount(0);
          await expect(overviewPanel.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
          await expect(page.getByText("Draft with One.")).toHaveCount(0);
          await overviewPanel.getByRole("button", { name: /history/i }).click();
          const history = page.getByRole("dialog", { name: "Mail history" });
          await expect(history).toBeVisible();
          const box = (await history.boundingBox())!;
          expect(box.x).toBeGreaterThanOrEqual(0);
          expect(box.x + box.width).toBeLessThanOrEqual(width);
          await page.keyboard.press("Escape");
          await expect(history).not.toBeVisible();
        }
        if (workspace === "followups") {
          await expect(page.getByTestId("followups-list").getByTestId("attention-card")).toHaveCount(2);
          await expect(page.getByRole("heading", { name: "Needs your attention" })).toHaveCount(0);
          const hero = page.locator('[data-mail-hero="followups"]');
          await expect(hero.getByRole("heading")).toHaveText("2 waiting on someone else");
          await expect(hero.getByRole("heading")).toHaveCSS("font-size", "16px");
        }
        expect(errors).toEqual([]);
        await page.screenshot({ path: testInfo.outputPath(`mail-${workspace}-${width}-${theme}.png`) });
      });
    }
  }
});

// The fixed layer behind the top bar reaches past the search row's top. At rest it must not paint over it.
for (const width of [390, 1280]) {
  for (const theme of ["light", "dark"] as const) {
    for (const workspace of ["overview", "inbox", "followups"] as const) {
      test(`the top bar leaves the banner of ${workspace} whole at ${width}px (${theme})`, async ({ page }, testInfo) => {
        await page.setViewportSize({ width, height: 852 });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
        await page.route("http://localhost/mail-workspace", route => route.fulfill({
          contentType: "text/html; charset=utf-8",
          body: `<!doctype html><html class="${theme}" data-workspace="${workspace}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
        }));
        await page.goto("http://localhost/mail-workspace");
        const hero = page.locator(`[data-mail-hero="${workspace}"]:visible`);
        await expect(hero).toHaveCount(1);
        await awaitProductFont(page);
        const layer = page.locator(".ambient-chrome-mask--top");
        const box = (await hero.boundingBox())!;
        const reach = (await layer.boundingBox())!;
        expect(reach.y + reach.height, "the layer still overlaps the banner, so this check means something").toBeGreaterThan(box.y);
        const top = { x: 0, y: box.y - 6, width, height: 32 };
        const shown = await page.screenshot({ clip: top, animations: "disabled", path: testInfo.outputPath(`banner-top-${workspace}-${width}-${theme}.png`) });
        await layer.evaluate(element => { element.style.visibility = "hidden"; });
        const bare = await page.screenshot({ clip: top, animations: "disabled" });
        // Drawing the same page twice can move one pixel by one step of 255, so bytes are not compared.
        const apart = await page.evaluate(async shots => {
          const [a, b] = await Promise.all(shots.map(async png => {
            const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
            const ctx = Object.assign(document.createElement("canvas"), { width: bitmap.width, height: bitmap.height }).getContext("2d")!;
            ctx.drawImage(bitmap, 0, 0);
            return ctx.getImageData(0, 0, bitmap.width, bitmap.height).data;
          }));
          return a!.reduce((most, value, index) => Math.max(most, Math.abs(value - b![index]!)), 0);
        }, [shown.toString("base64"), bare.toString("base64")]);
        expect(apart, "the banner and its rounded corners look the same with and without the layer").toBeLessThanOrEqual(1);
      });
    }
  }
}

// KYC is its own screen, not a Mail tab: no tabs, no brief, the same requests and paste flow.
for (const width of [360, 393, 430, 768, 1024, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`KYC screen ${theme} at ${width}px stands alone, with no Mail tabs`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      const errors: string[] = [];
      page.on("pageerror", error => errors.push(error.message));
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-workspace", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}" data-workspace="kyc"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-workspace");
      await awaitProductFont(page);
      await expect(mailTab(page, "Inbox")).toHaveCount(0);
      await expect(page.getByRole("tab")).toHaveCount(0);
      await expect(page.getByTestId("mail-header")).toHaveCount(0);
      await expect(page.getByTestId("attention-card")).toHaveCount(0);
      await expect(page.getByRole("heading", { name: "KYC", level: 1 })).toBeVisible();
      const frame = page.locator(".app-page-shell");
      expect((await frame.boundingBox())!.width).toBe(Math.min(width, 880));
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      const paste = page.getByRole("button", { name: "Paste details", exact: true });
      await expect(paste).toBeVisible();
      expect((await paste.boundingBox())!.height).toBe(44);
      await paste.click();
      const dialog = page.getByRole("dialog", { name: "Paste your profile details" });
      await expect(dialog).toBeVisible();
      const dialogTitle = await dialog.getByRole("heading", { name: "Paste your profile details" }).evaluate(element => {
        const style = getComputedStyle(element);
        return [style.fontSize, style.lineHeight, style.fontWeight, style.fontFamily];
      });
      expect(dialogTitle.slice(0, 3)).toEqual(["16px", "22px", "600"]);
      expect(dialogTitle[3]).toContain("Google Sans Flex");
      const inputType = await dialog.getByRole("textbox", { name: "KYC details" }).evaluate(element => {
        const style = getComputedStyle(element);
        return [style.fontSize, style.lineHeight, style.fontWeight];
      });
      expect(inputType).toEqual([width <= 620 ? "16px" : "12px", width <= 620 ? "24px" : "18px", "400"]);
      const utility = dialog.getByRole("button", { name: "Copy prompt to clipboard" });
      const utilityType = await utility.evaluate(element => {
        const style = getComputedStyle(element);
        // Layout height, so a dialog still scaling in cannot change what is measured.
        return [style.fontSize, style.lineHeight, style.fontWeight, (element as HTMLElement).offsetHeight];
      });
      expect(utilityType).toEqual(["12px", "18px", "550", 44]);
      await dialog.getByRole("button", { name: "Close" }).click();
      await expect(paste).toBeFocused();
      expect(errors).toEqual([]);
      await page.screenshot({ path: testInfo.outputPath(`kyc-${width}-${theme}.png`) });
    });
  }
}

async function openOverview(page: import("@playwright/test").Page, input: { width: number; height: number; scenario?: string; zoom?: number; attrs?: string; theme?: "light" | "dark"; shell?: boolean }) {
  await page.setViewportSize({ width: input.width, height: input.height });
  await page.emulateMedia({ colorScheme: input.theme ?? "light", reducedMotion: "reduce" });
  await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/mail-workspace", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html ${input.attrs ?? ""} class="${input.theme ?? "light"}" data-workspace="overview" data-overview="${input.scenario ?? "populated"}" ${input.shell ? 'data-shell="1"' : ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  await expect(mailTab(page, "Inbox")).toBeAttached();
  await awaitProductFont(page);
  if (input.zoom) await page.evaluate(value => { (document.body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(value); }, input.zoom);
}

test("workspace header and content share the persistent dock edges", async ({ page }) => {
  await openOverview(page, { width: 1440, height: 850, shell: true, attrs: 'data-dock-width-proof="1"' });
  await page.addStyleTag({ content: `
    [data-app-scroll-root] { overflow-y: scroll !important; }
    [data-app-scroll-root]::-webkit-scrollbar { width: 15px; }
  ` });
  const nav = page.locator(".kai-bottom-nav-pill");
  const voice = page.getByTestId("one-voice-agent-bar");
  const frames = {
    "top row": page.getByTestId("top-app-bar-row"),
    "page content": page.locator(".app-page-content-region"),
    "voice dock": voice,
  };

  await expect(nav).toBeVisible();
  await expect(voice).toBeVisible();
  for (const width of [1440, 768, 393]) {
    await page.setViewportSize({ width, height: 850 });
    const reference = (await nav.boundingBox())!;
    for (const [name, frame] of Object.entries(frames)) {
      const box = (await frame.boundingBox())!;
      expect(Math.abs(box.x - reference.x), `${name} left at ${width}px`).toBeLessThanOrEqual(0.5);
      expect(Math.abs(box.x + box.width - reference.x - reference.width), `${name} right at ${width}px`).toBeLessThanOrEqual(0.5);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  }
});

for (const size of [{ width: 1280, height: 900 }, { width: 393, height: 852 }, { width: 360, height: 780 }]) {
  test(`Mail Overview shows the brief and nothing of the Inbox, at ${size.width}px`, async ({ page }, testInfo) => {
    await openOverview(page, { ...size, shell: true, attrs: REFERENCE_ATTRS });
    const overview = page.getByRole("region", { name: "Overview", exact: true });
    await expect(overview.getByTestId("attention-card").first()).toBeVisible();
    await expect(overview.getByRole("searchbox")).toHaveCount(0);
    await expect(overview.getByRole("group", { name: "Mail shortcuts" })).toHaveCount(0);
    await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
    await expect(page.getByTestId("mail-row")).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Refreshing", exact: true })).toHaveCount(0);
    await expect(page.getByText(/^Updated \d{1,2}:\d{2}/)).toHaveCount(0);
    await expect(page.getByTestId("brief-updated")).toHaveCount(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(size.width);
    await page.screenshot({ path: testInfo.outputPath(`mail-overview-simplified-${size.width}.png`) });
  });
}

test("Mail Overview stays usable at larger text (150% zoom) on a phone", async ({ page }, testInfo) => {
  await openOverview(page, { width: 393, height: 852, zoom: 1.5, shell: true, attrs: REFERENCE_ATTRS });
  await expect(page.getByRole("region", { name: "Overview", exact: true }).getByTestId("attention-card").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
  await page.screenshot({ path: testInfo.outputPath("mail-overview-zoom-393.png") });
});


// ── The approved Overview: layout against the reference, then the journeys ─────────────────────────────────

const REFERENCE_ATTRS = 'data-brief-rise="1"';

async function openBrief(page: import("@playwright/test").Page, input: { width: number; height?: number; theme?: "light" | "dark"; attrs?: string }) {
  await page.route("**/api/kai/gmail/receipts/notice*", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: { code: "GMAIL_RECEIPT_NOTICE_UNAVAILABLE" } }) }));
  await openOverview(page, { width: input.width, height: input.height ?? (input.width >= 768 ? 1000 : 852), shell: true, theme: input.theme, attrs: input.attrs ?? REFERENCE_ATTRS });
  const overview = page.getByRole("region", { name: "Overview", exact: true });
  await expect(overview.getByTestId("attention-card")).toHaveCount(4);
  // The fixture's updates are older than a week, so they wait behind "Show more".
  await overview.getByTestId("updates-more").click();
  return overview;
}

// The three tabs sit side by side in a pager. A card that reaches a tab's edge has a soft shadow, and the
// neighbouring tab used to show it as a faint grey strip along the edge of this one.
test("A neighbouring tab's card shadow never shows as a grey strip at the edge of Follow-ups", async ({ page }) => {
  await openOverview(page, { width: 812, height: 1200, shell: true, attrs: `${REFERENCE_ATTRS} data-brief="one" data-workspace="followups"` });
  const panel = page.getByRole("region", { name: "Follow-ups", exact: true }).first();
  await expect(panel.getByTestId("attention-card").first()).toBeVisible();
  await page.waitForTimeout(400);
  const edge = (await panel.boundingBox())!;
  // Under the last section there is only empty page, right to the edge, until the grainy fade above the bottom bar.
  const end = await panel.getByRole("button").evaluateAll(els => Math.max(...els.map(el => el.getBoundingClientRect().bottom)));
  const empty = { top: end + 80, bottom: (await page.locator("[data-app-bottom-shell]").boundingBox())!.y - 100 };
  expect(empty.bottom - empty.top).toBeGreaterThan(80);
  const worst = await page.evaluate(async ({ png, x0, x1, y0, y1, bgX }) => {
    const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
    const scale = bitmap.width / window.innerWidth;
    const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d")!; ctx.drawImage(bitmap, 0, 0);
    let max = 0;
    for (let y = Math.round(y0 * scale); y < Math.round(y1 * scale); y++) {
      // The same line further in: the page itself may shade from top to bottom.
      const bg = ctx.getImageData(Math.round(bgX * scale), y, 1, 1).data;
      for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++) {
        const d = ctx.getImageData(x, y, 1, 1).data;
        max = Math.max(max, Math.abs(d[0]! - bg[0]!), Math.abs(d[1]! - bg[1]!), Math.abs(d[2]! - bg[2]!));
      }
    }
    return max;
  }, {
    png: (await page.screenshot()).toString("base64"),
    x0: edge.x + edge.width - 12, x1: edge.x + edge.width - 1, y0: empty.top, y1: empty.bottom,
    bgX: edge.x + edge.width - 60,
  });
  expect(worst).toBeLessThanOrEqual(1);
});

for (const width of [1600, 1440, 1280, 1024, 820, 768, 430, 393, 375, 360]) {
  test(`Mail Overview lays out the approved brief at ${width}px`, async ({ page }, testInfo) => {
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    const referenceSubjects = [375, 768, 1280].includes(width);
    const attrs = referenceSubjects ? `${REFERENCE_ATTRS} data-brief="alignment"` : REFERENCE_ATTRS;
    const overview = await openBrief(page, { width, attrs });
    const frame = (await page.locator(".app-page-shell").boundingBox())!;
    const gutter = await sharedReadingGutter(page);
    const cards = await overview.getByTestId("attention-card").filter({ visible: true }).evaluateAll(elements => elements.map(element => { const box = element.getBoundingClientRect(); return { list: element.closest("ul")!.dataset.testid, left: box.left, top: box.top, width: box.width, height: box.height, right: box.right }; }));
    expect(cards.length).toBeGreaterThanOrEqual(2);
    // One list: every row is as wide as the one above it and starts where that one ends.
    for (const [index, card] of cards.entries()) {
      expect(card.width).toBeCloseTo(cards[0]!.width, 0);
      expect(card.left).toBeCloseTo(cards[0]!.left, 0);
      if (index && card.list === cards[index - 1]!.list) expect(card.top - cards[index - 1]!.top - cards[index - 1]!.height).toBeLessThanOrEqual(2);
    }
    expect(cards[0]!.left).toBeGreaterThanOrEqual(frame.x + gutter - 1);
    if (referenceSubjects) {
      const titles = overview.getByTestId("attention-title").filter({ visible: true });
      // Bayside Repairs owes the fourth, so it is in the Follow-ups tab.
      await expect(titles).toHaveText([
        "Confirm your arrival time",
        "Pay Pine Studio invoice PS-4105",
        "Prepare Q4 vendor report and budget deck",
      ]);
      const geometry = await titles.evaluateAll(elements => elements.map(heading => {
        const title = heading.querySelector("span")!;
        const lineHeight = parseFloat(getComputedStyle(title).lineHeight);
        const range = document.createRange();
        range.selectNodeContents(title);
        const lines = new Set(Array.from(range.getClientRects())
          .filter(rect => rect.width > 0)
          .map(rect => Math.round(rect.top))).size;
        return { lines, height: title.clientHeight, lineHeight, scrollHeight: title.scrollHeight };
      }));
      expect(geometry[0]!.lines).toBe(1);
      for (const subject of geometry) {
        expect(subject.lines).toBeLessThanOrEqual(2);
        expect(subject.height).toBeCloseTo(subject.lines * subject.lineHeight, 0);
        expect(subject.scrollHeight).toBeLessThanOrEqual(subject.height);
      }
    }
    // Recent updates is the one lower section, as wide as the cards above it.
    const updates = (await overview.getByTestId("updates-list").boundingBox())!;
    expect(updates.x).toBeGreaterThanOrEqual(frame.x - 1);
    expect(updates.x + updates.width).toBeLessThanOrEqual(frame.x + frame.width + 1);
    await expect(overview.getByRole("heading", { name: "Recently completed" })).toHaveCount(0);
    // Nothing is clipped or pushed off the side: every control sits inside the frame, and the page does not scroll sideways.
    const controls = await overview.getByRole("button").evaluateAll(elements => elements.filter(element => (element as HTMLElement).offsetParent !== null).map(element => { const box = element.getBoundingClientRect(); return { name: element.textContent?.trim() ?? "", left: box.left, right: box.right, width: box.width }; }));
    for (const control of controls) {
      expect(control.left, control.name).toBeGreaterThanOrEqual(frame.x - 1);
      expect(control.right, control.name).toBeLessThanOrEqual(frame.x + frame.width + 1);
    }
    // No label breaks across lines: a control reads as one line wherever it sits, so "Show all 6" never splits mid-word.
    // A title is a title: it may take two lines, checked above.
    const wrapped = await overview.locator("button:not([data-testid=attention-thread])").evaluateAll(elements => elements.filter(element => (element as HTMLElement).offsetParent !== null).filter(element => {
      // Text only: an icon sits at its own height and says nothing about wrapping.
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      const tops = new Set<number>();
      for (let node = walker.nextNode(); node; node = walker.nextNode()) {
        if (!node.textContent?.trim()) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const box of Array.from(range.getClientRects())) if (box.width > 0) tops.add(Math.round(box.top));
      }
      return tops.size > 1;
    }).map(element => element.textContent?.trim() ?? ""));
    expect(wrapped).toEqual([]);
    const clipped = await overview.locator("[data-testid=attention-card], [data-testid=update-row], [data-testid=receipt-update-row], [data-testid=completed-row]").evaluateAll(elements => elements.filter(element => element.scrollWidth > element.clientWidth + 1).length);
    expect(clipped).toBe(0);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // The production Talk to One bar and tab pill sit below the content, which can always scroll clear of them.
    const bar = page.locator("[data-app-bottom-shell]");
    await expect(bar).toBeVisible();
    await page.locator("[data-app-scroll-root]").evaluate(element => { element.scrollTop = element.scrollHeight; });
    const lastBottom = await overview.locator("button, [data-testid=attention-card], [data-testid=update-row], [data-testid=receipt-update-row], [data-testid=completed-row]").evaluateAll(elements => Math.max(...elements.filter(element => (element as HTMLElement).offsetParent !== null).map(element => element.getBoundingClientRect().bottom)));
    expect(lastBottom).toBeLessThanOrEqual((await bar.boundingBox())!.y + 1);
    await page.locator("[data-app-scroll-root]").evaluate(element => { element.scrollTop = 0; });
    expect(errors).toEqual([]);
    await page.screenshot({ path: testInfo.outputPath(`reference-compare-${width}.png`) });
  });
}

for (const width of [1440, 393]) {
  test(`Mail Overview in dark mode at ${width}px keeps every section readable`, async ({ page }, testInfo) => {
    const overview = await openBrief(page, { width, theme: "dark" });
    for (const name of ["Needs your attention", "Recent updates"]) await expect(overview.getByRole("heading", { name })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`reference-compare-${width}-dark.png`) });
  });
}

test("Mail Overview: a card's evidence is the exact message, and 'Review follow-up' hands a reviewed reply on that thread to One without sending", async ({ page }) => {
  await openBrief(page, { width: 1280 });
  await goToMail(page, "Follow-ups");
  const sends: string[] = [];
  page.on("request", request => { if (/email\/(prepare|send)/.test(request.url())) sends.push(request.url()); });

  const first = page.getByTestId("followups-list").getByTestId("attention-card").first();
  await expect(first).toContainText("IIT KGP · Follow-up");
  await expect(first.getByTestId("attention-meta")).toHaveText("Promised 20 November");
  await first.getByTestId("attention-open").click({ position: { x: 5, y: 5 } });
  await page.getByTestId("attention-detail").getByTestId("why-this").click();
  await expect(page.getByTestId("attention-detail")).toHaveCount(0);
  const dialog = page.getByRole("dialog");
  await expect(dialog).toContainText("I will send the signed document by 20 Nov");
  await dialog.getByTestId("brief-view-email").click();
  const body = page.getByTestId("brief-message-body");
  await expect(body).toContainText("Prof. Sen");
  await expect(page.getByTestId("brief-quote-mark")).toHaveText("I will send the signed document by 20 Nov");
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);

  await first.getByTestId("attention-action").click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect.poll(() => page.evaluate(() => (window as unknown as { __mailHandoff: () => unknown }).__mailHandoff())).toMatchObject({
    intent: "reply",
    reply: { to: "sender@example.com", sourceId: expect.stringMatching(/^ms1\./), body: "Could you send the signed document when you can? Thank you." },
  });
  // Only a reply source was prepared; delivery was never prepared or sent.
  expect(sends).toEqual([]);
});

test("Mail Overview: Thank opens a reviewed reply, and a saved price rise is not listed", async ({ page }) => {
  const overview = await openBrief(page, { width: 1280 });

  // Recent updates: the approval has a Thank draft.
  const approval = overview.getByTestId("update-row");
  await expect(approval).toContainText("Proposal approved");
  await approval.getByTestId("update-open").click({ position: { x: 5, y: 5 } });
  await expect(approval).toContainText("Scope and ₹2.4 lakh budget confirmed.");
  await approval.getByTestId("update-action").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __mailHandoff: () => unknown }).__mailHandoff())).toMatchObject({
    intent: "reply", reply: { body: "Thank you, Priya." },
  });
  await expect(overview.getByTestId("receipt-update-row")).toHaveCount(0);
});

test("Follow-ups: what waits on someone else is in its own tab, and a link opens there", async ({ page }) => {
  await openOverview(page, { width: 393, height: 852, attrs: 'data-brief="many" data-workspace="followups"' });
  await atMail(page, "Follow-ups");
  await expect(page.getByTestId("followups-list").getByTestId("attention-card")).toHaveCount(2);
  await goToMail(page, "Overview");
  await expect(page.getByRole("heading", { name: /4 emails need you/ })).toBeVisible();
  await expect(page.getByTestId("attention-list").getByTestId("attention-card")).toHaveCount(4);
});

test("Mail Overview shows loading, not an empty brief, while One is checking", async ({ page }) => {
  await openOverview(page, { width: 393, height: 852, attrs: 'data-brief="slow"' });
  const overview = page.getByRole("region", { name: "Overview", exact: true });
  await expect(overview.getByLabel("Checking recent mail")).toBeVisible();
  await expect(overview.getByText(/nothing needs/i)).toHaveCount(0);
  await expect(overview.getByTestId("attention-card")).toHaveCount(0);
});

test("a link to KYC opens the KYC screen, with no Mail tab selected or offered", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/mail-workspace", route => route.fulfill({ contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="kyc"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  await expect(page.getByRole("button", { name: "Paste details", exact: true })).toBeVisible();
  await expect(page.getByRole("tab")).toHaveCount(0);
});

for (const width of [360, 393, 430, 768, 1024, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Mail intro ${theme} at ${width}px hands off to setup`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-workspace", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}" data-workspace="intro"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-workspace");
      await awaitProductFont(page);
      await expect(page.getByRole("heading", { name: "Your mail, made useful." })).toBeVisible();
      const continueButton = page.getByRole("button", { name: "Continue" });
      expect((await continueButton.boundingBox())!.height).toBeGreaterThanOrEqual(50);
      await page.screenshot({ path: testInfo.outputPath(`mail-intro-${width}-${theme}.png`) });
      await continueButton.click();
      await expect(page.getByRole("button", { name: "Finish Mail setup" })).toBeVisible();
      await expect(page.locator('[data-capability-cinematic-body="gmail"]')).toBeFocused();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    });
  }
}

for (const width of [350, 351, 620, 621, 767]) {
  test(`Mail frame boundary at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="overview"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    await expect(mailTab(page, "Inbox")).toBeAttached();
    const gutter = await page.locator(".app-page-shell").evaluate(element => parseFloat(getComputedStyle(element).paddingLeft));
    expect(gutter).toBe(await sharedReadingGutter(page));
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

for (const width of [393, 1024, 1440]) {
  test(`Mail disconnected status ${width}px keeps the Connect action geometry`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="overview" data-connection="disconnected"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const status = page.getByRole("region", { name: "Overview", exact: true }).getByTestId("mail-connection-status");
    await expect(status).toBeVisible();
    await awaitProductFont(page);
    const gutter = await sharedReadingGutter(page);
    const left = (width - Math.min(width, 880)) / 2 + gutter;
    const box = (await status.boundingBox())!;
    expect(box.x).toBeCloseTo(left, 0);
    expect(box.x + box.width).toBeCloseTo(width - left, 0);
    const headingType = await status.locator("h2").evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(headingType).toEqual(["16px", "22px", "600"]);
    const connect = status.getByRole("button", { name: "Connect Gmail" });
    const geometry = await connect.evaluate(element => {
      const pill = element.querySelector<HTMLElement>("[data-slot=mail-action-pill]")!;
      const style = getComputedStyle(pill);
      return {
        outer: element.getBoundingClientRect().width,
        inner: pill.getBoundingClientRect().width,
        height: pill.getBoundingClientRect().height,
        border: style.borderTopWidth,
        radius: style.borderTopLeftRadius,
        background: style.backgroundColor,
      };
    });
    expect(geometry.outer).toBe(geometry.inner);
    expect(geometry.outer).toBeLessThanOrEqual(244);
    expect(geometry.height).toBe(44);
    expect(geometry.border).toBe("1px");
    expect(geometry.radius).toBe("9999px");
    expect(geometry.background).not.toBe("rgba(0, 0, 0, 0)");
    await page.route("http://localhost/location-reference", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-reference="location"><head><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/location-reference");
    // The Location fixture uses the 47.5rem reading column. Mail above uses the 55rem agent column.
    const readingLeft = (width - Math.min(width, 760)) / 2 + gutter;
    for (const reference of [page.getByRole("tablist"), page.getByTestId("one-location-share-row")]) {
      await expect(reference).toBeVisible();
      const box = (await reference.boundingBox())!;
      expect(box.x).toBeCloseTo(readingLeft, 0);
      expect(box.x + box.width).toBeCloseTo(width - readingLeft, 0);
    }

  });

  test(`Mail KYC request ${width}px keeps review and selection roles`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="kyc" data-queue="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const review = page.getByRole("button", { name: "Review", exact: true });
    await expect(review).toBeVisible();
    await awaitProductFont(page);
    const rowName = await page.getByText("Information requested", { exact: true }).first().evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(rowName).toEqual(["14px", "21px", "550"]);
    await review.click();
    const title = page.getByRole("heading", { name: "Review request" });
    await expect(title).toBeVisible();
    const titleType = await title.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(titleType).toEqual(["16px", "22px", "600"]);
    const choice = page.getByRole("button", { name: "Available: Postal code" });
    await expect(choice).toHaveAttribute("aria-pressed", "false");
    const before = await choice.locator("[data-slot=mail-action-pill]").evaluate(element => getComputedStyle(element).backgroundColor);
    await choice.click();
    const selected = page.getByRole("button", { name: "Selected: Postal code" });
    await expect(selected).toHaveAttribute("aria-pressed", "true");
    const after = await selected.locator("[data-slot=mail-action-pill]").evaluate(element => getComputedStyle(element).backgroundColor);
    expect(after).not.toBe(before);
    const openMail = page.getByRole("button", { name: "Open mail" });
    const utility = await openMail.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight, element.getBoundingClientRect().height];
    });
    expect(utility).toEqual(["12px", "18px", "550", 44]);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
  });
}

for (const width of [360, 393, 430, 768, 1024, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Mail setup body ${theme} at ${width}px uses the Mail title role`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-workspace", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}" data-workspace="setup"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-workspace");
      const finish = page.getByRole("button", { name: "Finish Mail setup" });
      await expect(finish).toBeVisible();
      await awaitProductFont(page);
      const title = await page.getByRole("heading", { level: 1, name: "Mail" }).evaluate(element => {
        const style = getComputedStyle(element);
        return [style.fontSize, style.lineHeight, style.fontWeight, style.fontFamily];
      });
      expect(title.slice(0, 3)).toEqual(["16px", "22px", "600"]);
      expect(title[3]).toContain("Google Sans Flex");
      expect((await finish.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`mail-setup-${width}-${theme}.png`) });
    });
  }
}

test("Mail disconnected setup and prerequisite skeleton keep their own labels", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/mail-workspace", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="setup" data-connection="disconnected"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  await expect(page.getByRole("button", { name: "Skip Mail setup" })).toBeVisible();
  await expect(page.getByText("You can connect Gmail from setup whenever you are ready.")).toBeVisible();
  await page.route("http://localhost/mail-skeleton", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="skeleton"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-skeleton");
  await expect(page.getByRole("heading", { level: 1, name: "Gmail" })).toBeVisible();
  const skeleton = page.getByLabel("Checking your Gmail status").first();
  await expect(skeleton).toHaveAttribute("aria-busy", "true");
  await page.route("http://localhost/mail-hidden-skeleton", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="skeleton-hidden"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-hidden-skeleton");
  const firstBanner = page.locator('[data-mail-hero="overview"]');
  await expect(firstBanner).toBeInViewport();
  await expect(firstBanner).toContainText("Your mail");
  await expect(page.getByRole("heading", { level: 1, name: "Gmail" })).toHaveClass(/sr-only/);
  await expect(page.getByTestId("top-app-bar-breadcrumb-trail")).toHaveText("Mail");
});

for (const theme of ["light", "dark"] as const) for (const width of [390, 1280]) {
  test(`KYC monitoring turned off for the owner explains itself, ${width}px ${theme}`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 800 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    const errors: string[] = [];
    page.on("pageerror", error => errors.push(error.message));
    page.on("console", message => { if (message.type() === "error") errors.push(message.text()); });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    // The fixture has no agent backend; answer its status read so any other failed load still counts.
    await page.route("http://localhost/api/one/personal-agent/status", route => route.fulfill({ json: {} }));
    await page.route("http://localhost/mail-kyc-restart", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}" data-workspace="kyc" data-queue="1" data-kyc-restart="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-kyc-restart");
    const reason = page.getByText("We turned KYC monitoring off because we couldn’t confirm it was for this Gmail account. Start it again to keep checking.");
    const start = page.getByRole("button", { name: "Start monitoring" });
    await expect(start).toBeEnabled();
    await awaitProductFont(page);
    const [text, button] = [(await reason.boundingBox())!, (await start.boundingBox())!];
    expect(button.y).toBeGreaterThan(text.y + text.height);
    expect(text.x + text.width / 2).toBeCloseTo(button.x + button.width / 2, 0);
    expect(button.height).toBeGreaterThanOrEqual(44);
    expect(await page.evaluate(() => document.documentElement.scrollWidth - innerWidth)).toBeLessThanOrEqual(0);
    await expect(page.locator("select")).toHaveCount(0);
    await testInfo.attach("geometry", { body: JSON.stringify({ width, theme, text, button }), contentType: "application/json" });
    await page.screenshot({ path: testInfo.outputPath(`kyc-restart-${width}-${theme}.png`) });
    await start.click();
    await expect(page.getByRole("alertdialog", { name: "Start monitoring?" })).toBeVisible();
    expect(errors).toEqual([]);
  });
}

test("Mail KYC cold check keeps its readable section heading", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/mail-workspace", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="kyc" data-kyc-loading="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  const pending = page.getByLabel("Checking KYC setup");
  await expect(pending).toHaveAttribute("aria-busy", "true");
  const heading = await pending.getByText("KYC requests").evaluate(element => {
    const style = getComputedStyle(element);
    return [style.fontSize, style.lineHeight, style.fontWeight];
  });
  expect(heading).toEqual(["14px", "22px", "600"]);
});

for (const width of [393, 1024]) {
  test(`Mail KYC monitoring confirmation ${width}px preserves the shared decision`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="kyc" data-queue="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const turnOff = page.getByRole("button", { name: "Turn off", exact: true });
    await expect(turnOff).toBeVisible();
    await turnOff.click();
    const alert = page.getByRole("alertdialog", { name: "Turn off monitoring?" });
    await expect(alert).toBeVisible();
    const title = await alert.getByRole("heading", { name: "Turn off monitoring?" }).evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(title).toEqual(["16px", "22px", "600"]);
    await alert.getByRole("button", { name: "Keep monitoring on" }).click();
    await expect(alert).not.toBeVisible();
  });
}

for (const width of [360, 393, 430, 768, 1024, 1440]) {
  for (const theme of ["light", "dark"] as const) {
    test(`Mail OAuth return ${theme} at ${width}px preserves the recovery flow`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-callback", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="${theme}" data-workspace="callback"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-callback");
      const heading = page.getByRole("heading", { level: 1, name: "Mail connection needs attention" });
      await expect(heading).toBeVisible();
      await awaitProductFont(page);
      const title = await heading.evaluate(element => {
        const style = getComputedStyle(element);
        return [style.fontSize, style.lineHeight, style.fontWeight, style.fontFamily];
      });
      expect(title.slice(0, 3)).toEqual(["16px", "22px", "600"]);
      expect(title[3]).toContain("Google Sans Flex");
      await expect(page.getByText(/^Gmail sign-in was cancelled\./)).toBeVisible();
      const back = page.getByRole("button", { name: "Back to Gmail", exact: true });
      await expect(back).toBeVisible();
      expect((await back.boundingBox())!.height).toBeGreaterThanOrEqual(44);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`mail-oauth-return-${width}-${theme}.png`) });
    });
  }
}

for (const width of [393, 1024]) {
  test(`Mail OAuth return waiting ${width}px keeps a live status`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-callback", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="callback-loading"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-callback");
    const status = page.getByText("Connecting Gmail…");
    await expect(status).toBeVisible();
    const role = await status.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(role).toEqual(["12px", "18px", "600"]);
  });
}

test("Cloud callback keeps its existing loading presentation", async ({ page }) => {
  await page.setViewportSize({ width: 393, height: 852 });
  await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
  await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
  await page.route("http://localhost/cloud-callback", route => route.fulfill({
    contentType: "text/html; charset=utf-8",
    body: `<!doctype html><html class="light" data-workspace="callback-cloud-loading"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/cloud-callback");
  const cloudStatus = page.getByText("Setting up your cloud. This can take a few minutes…");
  await expect(cloudStatus).toBeVisible();
  expect(await cloudStatus.evaluate(element => getComputedStyle(element).fontSize)).toBe("13px");
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
});

for (const width of [360, 1024]) {
  for (const workspace of ["overview", "followups"] as const) {
    test(`Mail ${workspace} ${width}px keeps long synthetic values within the frame`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-stress", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="light" data-workspace="${workspace}" data-stress="long"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-stress");
      await expect(page.locator(`[data-mail-hero="${workspace}"]:visible`)).toHaveCount(1);
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`mail-${workspace}-${width}-long.png`) });
    });
  }
}

test("Shared Mail gives a sender one face on the row and in the details, beside the mailbox portrait", async ({ page }, testInfo) => {
  const photo = "https://lh3.googleusercontent.com/a-/fixture-receiver";
  let releasePortrait!: () => void;
  const portraitReady = new Promise<void>(resolve => { releasePortrait = resolve; });
  await page.route("http://localhost/api/one/mail/overview/mailbox-portrait", async route => {
    expect(route.request().postDataJSON()).toEqual({ expected_account: "synthetic-account" });
    await portraitReady;
    await route.fulfill({ json: { account: "synthetic-account", address: "neha@hushh.ai", name: "Neha Shah", photo_url: photo } });
  });
  await page.route(photo, route => route.fulfill({
    contentType: "image/svg+xml",
    body: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 28 28"><rect width="28" height="28" fill="#d0eee7"/><circle cx="14" cy="10" r="5" fill="#3c625e"/><path d="M4 28a10 10 0 0 1 20 0z" fill="#3c625e"/></svg>',
  }));
  await openOverview(page, { width: 1200, height: 850, attrs: 'data-portrait="fixture" data-workspace="followups"' });

  const card = page.getByTestId("mail-followups").getByTestId("attention-card").first();
  const sender = card.getByTestId("attention-sender-avatar");
  // The row shows who wrote. The mailbox it came to is in the details.
  await expect(card.getByTestId("attention-mailbox-avatar")).toHaveCount(0);
  await card.getByTestId("attention-open").click({ position: { x: 5, y: 5 } });
  const detail = page.getByTestId("attention-detail");
  const receiver = detail.getByTestId("attention-mailbox-avatar");
  const senderInitial = sender.locator('[data-person-avatar="initials"]');
  await expect(senderInitial).toHaveText("D");
  await expect(senderInitial).toHaveCSS("font-size", "16px");
  await expect(senderInitial).toHaveCSS("color", await sender.evaluate(node => getComputedStyle(node).color));
  await expect(receiver.locator('[data-person-avatar="initials"]')).toHaveText("N");
  const senderFace = await sender.innerHTML();
  const box = await receiver.boundingBox();
  const senderColour = await sender.evaluate(node => getComputedStyle(node).backgroundColor);
  await detail.getByRole("button", { name: "Dana Shaw · dana@example.test" }).hover();
  await expect(detail.getByText("Dana Shaw · dana@example.test")).toBeVisible();

  releasePortrait();
  await expect(receiver.locator("img")).toBeVisible();
  await expect.poll(() => receiver.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(await receiver.boundingBox()).toEqual(box);
  await expect(sender.locator("img")).toHaveCount(0);
  await page.mouse.move(10, 10);
  await page.screenshot({ path: testInfo.outputPath("shared-mail-receiver-photo-fixture.png") });

  await expect(detail.getByTestId("attention-mailbox-avatar").locator("img")).toHaveAttribute("src", photo);
  await expect(detail.getByTestId("attention-sender-avatar")).toHaveCSS("background-color", senderColour);
  expect(await detail.getByTestId("attention-sender-avatar").innerHTML()).toBe(senderFace);
});

test("Mail avatar touch hold exposes identity after release in the details of a card", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Touch input uses Chromium DevTools");
  // Touch is on before anything is measured: it also gives the toolbar above
  // its full touch height, which moves the card down.
  const input = await page.context().newCDPSession(page);
  await input.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await openOverview(page, { width: 393, height: 852 });
  await page.getByTestId("attention-card").first().getByTestId("attention-open").click({ position: { x: 5, y: 5 } });
  const card = page.getByTestId("attention-detail");
  const avatar = card.getByRole("button", { name: /neha@hushh\.ai/ });
  await expect(avatar).toBeVisible();
  await page.waitForTimeout(400);
  const box = (await avatar.boundingBox())!;
  const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), id: 0 };
  await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  const label = card.getByText("neha · neha@hushh.ai", { exact: true });
  await expect(label).toBeVisible();
  await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(label).toBeVisible();
});

test("every Mail banner is on screen in the same moment its place is chosen", async ({ page }, info) => {
  await openOverview(page, { width: 393, height: 852, attrs: REFERENCE_ATTRS });
  await expect(page.getByTestId("attention-card").first()).toBeVisible();
  // A normal motion preference must also place the pane immediately.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const times: number[] = [];
  for (const [tab, name] of [
    [mailTab(page, "Follow-ups"), "followups"], [mailTab(page, "Overview"), "overview"],
    [mailTab(page, "Inbox"), "inbox"],
  ] as const) {
    const elapsed = await tab.evaluate((button, variant) => {
      const banner = () => document.querySelector('[data-mail-hero="' + variant + '"]');
      // Overview and Follow-ups stay mounted. The Inbox's banner is drawn by the press itself.
      if (variant !== "inbox" && !banner()) throw new Error("Banner was not retained");
      const start = performance.now();
      button.click();
      return new Promise<number>((resolve) => queueMicrotask(() => {
        resolve(banner()?.getBoundingClientRect().height ? performance.now() - start : Infinity);
      }));
    }, name);
    times.push(elapsed);
    expect(elapsed).toBeLessThan(100);
    const inView = await page.locator('[data-mail-hero="' + name + '"]').evaluate(
      hero => new Promise<boolean>(resolve => requestAnimationFrame(() => {
        const { left, right } = hero.getBoundingClientRect();
        resolve(left >= -1 && right <= window.innerWidth + 1);
      })),
    );
    expect(inView).toBe(true);
    await expect(page.getByText(/Scanning your last 7 days/)).toHaveCount(0);
  }
  info.annotations.push({ type: "retained banner layout (ms)", description: times.join(", ") });
});
