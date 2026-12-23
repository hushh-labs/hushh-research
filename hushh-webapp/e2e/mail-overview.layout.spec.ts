import { expect, type Page, test } from "@playwright/test";

import { awaitProductFont } from "./fixtures/product-font";
import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";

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
    for (const workspace of ["overview", "followups", "receipts"] as const) {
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
        await expect(page.getByRole("tablist", { name: "Gmail workspace" })).toBeVisible();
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
        const tabs = page.getByRole("tablist", { name: "Gmail workspace" });
        const strip = (await tabs.boundingBox())!;
        expect(strip.height).toBe(36);
        for (const tab of await tabs.getByRole("tab").all()) {
          expect((await tab.boundingBox())!.height).toBeGreaterThanOrEqual(44);
        }
        // The strip and the page under it are one column: the strip spans the shell's content box.
        const shellBox = (await frame.boundingBox())!;
        expect(strip.x).toBeCloseTo(shellBox.x + geometry.gutter, 0);
        expect(strip.width).toBeCloseTo(shellBox.width - 2 * geometry.gutter, 0);
        const tabType = await tabs.locator("[data-ui-role=agent-tab-label]").first().evaluate(element => { const style = getComputedStyle(element); return [style.fontSize, style.lineHeight, style.fontWeight]; });
        if (width >= 640) {
          expect(tabType).toEqual(["14px", "20px", "600"]);
        } else {
          expect(parseFloat(tabType[0])).toBeLessThanOrEqual(14);
        }
        expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
        if (workspace === "overview") {
          // The brief leads: header, three tabs, then the sections in the approved order.
          await expect(page.getByTestId("mail-header")).toBeVisible();
          await expect(page.getByTestId("mail-account-chip")).toContainText("neha@hushh.ai");
          await expect(page.getByTestId("mail-attention-count")).toHaveText("4");
          await expect(page.getByRole("heading", { name: "Needs your attention" })).toBeVisible();
          const overviewPanel = page.getByRole("tabpanel", { name: "Overview" });
          const banner = (await overviewPanel.locator('[data-mail-hero="overview"]').boundingBox())!;
          const hero = overviewPanel.locator('[data-mail-hero="overview"]');
          await expect(hero.getByRole("heading")).toHaveCSS("font-size", "16px");
          await expect(hero.getByRole("button", { name: "Review emails" })).toHaveCSS("font-size", "12px");
          expect(banner.y - strip.y - strip.height).toBeCloseTo(12, 0);
          // The four-card preview is fully available without the Show all control.
          await expect(overviewPanel.getByTestId("attention-card")).toHaveCount(4);
          await expect(page.getByRole("button", { name: /in Follow-ups$/ })).toHaveCount(0);
          await expect(page.getByRole("heading", { name: "Recent updates" })).toBeVisible();
          // Every control in the brief sits fully inside the frame, at the full 44px
          // touch size on phones and tablets and at least the compact 32px for a mouse.
          const frameBox = (await frame.boundingBox())!;
          const controls = await overviewPanel.getByRole("button").evaluateAll((elements, mobile) =>
            elements.filter(element => (element as HTMLElement).offsetParent !== null && (!mobile || !element.closest('[data-testid="attention-list"]'))).map(element => { const box = element.getBoundingClientRect(); return { name: element.textContent?.trim() ?? "", left: box.left, right: box.right, height: box.height }; }), width < 768);
          for (const control of controls) {
            expect(control.right, control.name).toBeLessThanOrEqual(frameBox.x + frameBox.width + 1);
            expect(control.left, control.name).toBeGreaterThanOrEqual(frameBox.x - 1);
            expect(control.height, control.name).toBeGreaterThanOrEqual(touch ? 44 : 32);
          }
          for (const name of ["Inbox","Sent","Drafts","Search","Compose","Review emails"]) await expect(overviewPanel.getByRole("button",{name,exact:true})).toBeVisible();
          await expect(overviewPanel.getByTestId("mail-write")).toHaveCount(0);
          await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeVisible();
          await expect(page.getByRole("heading", { name: "Recent mail" })).toHaveCount(0);
          await expect(page.getByTestId("mail-row")).toHaveCount(0);
          await expect(overviewPanel.getByRole("button", { name: "Refresh", exact: true })).toHaveCount(0);
          await expect(page.getByText("Draft with One.")).toHaveCount(0);
          // This shared fixture has only a static address. The private switcher is exercised
          // with real selectable rows in mail-mailbox-menu-glass.layout.spec.ts.
          await expect(page.getByTestId("mail-account-chip")).not.toHaveAttribute("aria-haspopup", "menu");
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
          // The tab opens the Follow-ups inside the same reading frame, with no buttons around them.
          await expect(page.getByRole("button", { name: "View Overview follow-ups" })).toHaveCount(0);
          await expect(page.getByRole("heading", { name: "Follow-ups", exact: true, level: 2 })).toBeVisible();
          const followupsPanel = page.getByRole("tabpanel", { name: "Follow-ups" });
          await expect(followupsPanel.getByTestId("attention-card")).toHaveCount(4);
          await expect(followupsPanel.getByTestId("followups-count")).toHaveText("4 need you");
          // KYC is its own screen: nothing in Follow-ups leads to it or lists it.
          await expect(page.getByTestId("open-kyc")).toHaveCount(0);
          await expect(followupsPanel.getByText("Requests for your details")).toHaveCount(0);
        }
        if (workspace === "receipts") {
          await expect(page.getByText("Amazon", { exact: true })).toBeVisible();
          await expect(page.getByTestId("receipt-controls")).toBeVisible();
          const hero = page.locator('[data-mail-hero="receipts"]');
          await expect(hero.getByRole("heading")).toHaveCSS("font-size", "16px");
          await expect(hero.getByRole("button", { name: "Breakdown" })).toHaveCSS("font-size", "12px");
          const receiptsHeader = page.getByTestId("receipts-header");
          await expect(receiptsHeader.getByRole("heading", { name: "Receipts", level: 2 })).toHaveClass(/\bsr-only\b/);
          await expect(receiptsHeader.getByRole("tablist", { name: "Receipts view" })).toBeVisible();
          const month = await page.getByTestId("receipt-month-group").first().getByRole("heading").evaluate(element => {
            const style = getComputedStyle(element);
            return [style.fontSize, style.lineHeight, style.fontWeight, style.letterSpacing];
          });
          expect(month).toEqual(["14px", "22px", "600", "normal"]);
        }
        expect(errors).toEqual([]);
        await page.screenshot({ path: testInfo.outputPath(`mail-${workspace}-${width}-${theme}.png`) });
      });
    }
  }
});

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
      await expect(page.getByRole("tablist", { name: "Gmail workspace" })).toHaveCount(0);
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
    body: `<!doctype html><html class="${input.theme ?? "light"}" data-workspace="overview" data-overview="${input.scenario ?? "populated"}" ${input.shell ? 'data-shell="1"' : ""} ${input.attrs ?? ""}><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
  }));
  await page.goto("http://localhost/mail-workspace");
  await expect(page.getByRole("tablist", { name: "Gmail workspace" })).toBeVisible();
  await awaitProductFont(page);
  if (input.zoom) await page.evaluate(value => { (document.body.style as CSSStyleDeclaration & { zoom: string }).zoom = String(value); }, input.zoom);
}

test("workspace header, tabs and content share the persistent dock edges", async ({ page }) => {
  await openOverview(page, { width: 1440, height: 850, shell: true, attrs: 'data-dock-width-proof="1"' });
  await page.addStyleTag({ content: `
    [data-app-scroll-root] { overflow-y: scroll !important; }
    [data-app-scroll-root]::-webkit-scrollbar { width: 15px; }
  ` });
  const nav = page.locator(".kai-bottom-nav-pill");
  const voice = page.getByTestId("one-voice-agent-bar");
  const frames = {
    "top row": page.getByTestId("top-app-bar-row"),
    "workspace tabs": page.getByRole("tablist", { name: "Gmail workspace" }),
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
  test(`Mail Overview shows the brief with its five shortcuts, at ${size.width}px`, async ({ page }, testInfo) => {
    await openOverview(page, { ...size, shell: true, attrs: REFERENCE_ATTRS });
    const overview = page.getByRole("tabpanel", { name: "Overview" });
    await expect(overview.getByTestId("attention-card").first()).toBeVisible();
    // The search field is always ready. Message results stay out of the brief.
    await expect(page.getByRole("searchbox", { name: "Search mail" })).toBeVisible();
    const shortcuts = overview.getByRole("group", { name: "Mail shortcuts" });
    for (const name of ["Inbox", "Sent", "Drafts", "Search", "Compose"]) {
      await expect(shortcuts.getByRole("button", { name, exact: true })).toBeVisible();
    }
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
  await expect(page.getByRole("tabpanel", { name: "Overview" }).getByTestId("attention-card").first()).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(393);
  await page.screenshot({ path: testInfo.outputPath("mail-overview-zoom-393.png") });
});


// ── The approved Overview: layout against the reference, then the journeys ─────────────────────────────────

const REFERENCE_ATTRS = 'data-brief-rise="1"';

async function openBrief(page: import("@playwright/test").Page, input: { width: number; height?: number; theme?: "light" | "dark"; attrs?: string }) {
  await page.route("**/api/kai/gmail/receipts/notice*", route => route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ detail: { code: "GMAIL_RECEIPT_NOTICE_UNAVAILABLE" } }) }));
  await openOverview(page, { width: input.width, height: input.height ?? (input.width >= 768 ? 1000 : 852), shell: true, theme: input.theme, attrs: input.attrs ?? REFERENCE_ATTRS });
  const overview = page.getByRole("tabpanel", { name: "Overview" });
  await expect(overview.getByTestId("attention-card")).toHaveCount(4);
  await expect(overview.getByTestId("receipt-update-row")).toHaveCount(1);
  return overview;
}

// The three tabs sit side by side in a pager. A card that reaches a tab's edge has a soft shadow, and the
// neighbouring tab used to show it as a faint grey strip along the edge of this one.
test("A neighbouring tab's card shadow never shows as a grey strip at the edge of the Overview", async ({ page }) => {
  await openOverview(page, { width: 812, height: 1000, shell: true, attrs: `${REFERENCE_ATTRS} data-brief="one"` });
  const panel = page.getByRole("tabpanel", { name: "Overview" });
  await expect(panel.getByTestId("attention-card").first()).toBeVisible();
  await page.waitForTimeout(400);
  const edge = (await panel.boundingBox())!;
  const boxes = await panel.getByTestId("attention-card").evaluateAll(els => els.map(el => { const b = el.getBoundingClientRect(); return { right: b.right, top: b.top, bottom: b.bottom }; }));
  const alone = boxes[boxes.length - 1]!;
  // The one card sits in the left column, so the cell beside it is empty page.
  expect(alone.right).toBeLessThan(edge.x + edge.width - 100);
  const worst = await page.evaluate(async ({ png, x0, x1, y0, y1, bgX, bgY }) => {
    const bitmap = await createImageBitmap(await (await fetch("data:image/png;base64," + png)).blob());
    const scale = bitmap.width / window.innerWidth;
    const canvas = document.createElement("canvas"); canvas.width = bitmap.width; canvas.height = bitmap.height;
    const ctx = canvas.getContext("2d")!; ctx.drawImage(bitmap, 0, 0);
    const bg = ctx.getImageData(Math.round(bgX * scale), Math.round(bgY * scale), 1, 1).data;
    let max = 0;
    for (let x = Math.round(x0 * scale); x < Math.round(x1 * scale); x++)
      for (let y = Math.round(y0 * scale); y < Math.round(y1 * scale); y++) {
        const d = ctx.getImageData(x, y, 1, 1).data;
        max = Math.max(max, Math.abs(d[0]! - bg[0]!), Math.abs(d[1]! - bg[1]!), Math.abs(d[2]! - bg[2]!));
      }
    return max;
  }, {
    png: (await page.screenshot()).toString("base64"),
    x0: edge.x + edge.width - 12, x1: edge.x + edge.width - 1, y0: alone.top + 10, y1: alone.bottom - 10,
    bgX: edge.x + edge.width - 60, bgY: alone.top + 40,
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
    const cards = await overview.getByTestId("attention-card").evaluateAll(elements => elements.map(element => { const box = element.getBoundingClientRect(); return { left: box.left, top: box.top, width: box.width, height: box.height, right: box.right }; }));
    expect(cards).toHaveLength(4);
    const perRow = width < 768 ? 4 : width >= 1024 ? 3 : 2;
    expect(cards.filter(card => Math.abs(card.top - cards[0]!.top) <= 1)).toHaveLength(perRow);
    for (const card of cards) {
      expect(Math.abs(card.height - cards[0]!.height)).toBeLessThanOrEqual(1);
      expect(Math.abs(card.width - cards[0]!.width)).toBeLessThanOrEqual(2);
    }
    if (width < 768) {
      const rail = overview.getByTestId("attention-list");
      const edge = (await rail.boundingBox())!;
      expect(cards[0]!.left).toBeGreaterThanOrEqual(frame.x + gutter - 1);
      expect(edge.x + edge.width).toBeCloseTo(width, 0);
      expect(edge.x + edge.width - cards[1]!.left).toBeGreaterThan(48);
      expect(cards[1]!.right).toBeGreaterThan(edge.x + edge.width);
      const preview = overview.getByTestId("attention-card").nth(1);
      expect(await preview.evaluate((card, x) => {
        const box = card.getBoundingClientRect();
        return card.contains(document.elementFromPoint(x, box.top + 40));
      }, width - 2)).toBe(true);
      await expect(rail).toHaveCSS("scroll-snap-type", "x mandatory");
      await expect(rail).toHaveCSS("scrollbar-width", "none");
    }
    if (referenceSubjects) {
      const titles = overview.getByTestId("attention-title");
      await expect(titles).toHaveText([
        "Get your laptop repair update",
        "Confirm your arrival time",
        "Pay Pine Studio invoice PS-4105",
        "Prepare Q4 vendor report and budget deck",
      ]);
      const geometry = await titles.evaluateAll(elements => elements.map(title => {
        const lineHeight = parseFloat(getComputedStyle(title).lineHeight);
        const range = document.createRange();
        range.selectNodeContents(title);
        const lines = new Set(Array.from(range.getClientRects())
          .filter(rect => rect.width > 0)
          .map(rect => Math.round(rect.top))).size;
        return { lines, height: title.clientHeight, lineHeight, scrollHeight: title.scrollHeight };
      }));
      expect(geometry[1]!.lines).toBe(1);
      if (width !== 768) expect(geometry[3]!.lines).toBe(2);
      for (const subject of geometry) {
        expect(subject.lines).toBeLessThanOrEqual(2);
        expect(subject.height).toBeCloseTo(2 * subject.lineHeight, 0);
        expect(subject.scrollHeight).toBeLessThanOrEqual(subject.height);
      }
    }
    // Recent updates is the one lower section, as wide as the cards above it.
    const updates = (await overview.getByTestId("updates-list").boundingBox())!;
    expect(updates.x).toBeGreaterThanOrEqual(frame.x - 1);
    expect(updates.x + updates.width).toBeLessThanOrEqual(frame.x + frame.width + 1);
    await expect(overview.getByRole("heading", { name: "Recently completed" })).toHaveCount(0);
    // Nothing is clipped or pushed off the side: every control sits inside the frame, and the page does not scroll sideways.
    const controls = await overview.getByRole("button").evaluateAll((elements, mobile) => elements.filter(element => (element as HTMLElement).offsetParent !== null && (!mobile || !element.closest('[data-testid="attention-list"]'))).map(element => { const box = element.getBoundingClientRect(); return { name: element.textContent?.trim() ?? "", left: box.left, right: box.right, width: box.width }; }), width < 768);
    for (const control of controls) {
      expect(control.left, control.name).toBeGreaterThanOrEqual(frame.x - 1);
      expect(control.right, control.name).toBeLessThanOrEqual(frame.x + frame.width + 1);
    }
    // No label breaks across lines: a control reads as one line wherever it sits, so "All 6 in Follow-ups" never splits mid-word.
    const wrapped = await overview.getByRole("button").evaluateAll(elements => elements.filter(element => (element as HTMLElement).offsetParent !== null).filter(element => {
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

test.describe("Mail Overview touch scrolling", () => {
  test.use({ hasTouch: true });
  test("a short 375px touch swipe advances one card, and the last row clears the bottom bar", async ({ page, browserName }, testInfo) => {
    test.skip(browserName !== "chromium", "Native touch input is driven by the Chromium DevTools Protocol.");
    const overview = await openBrief(page, { width: 375 });
    await page.emulateMedia({ reducedMotion: "no-preference" });
    const rail = overview.getByTestId("attention-list");
    const screen = (await rail.boundingBox())!;
    const touch = await page.context().newCDPSession(page);
    const y = Math.round(screen.y + 60);
    const start = Math.round(screen.x + 170);
    const cards = rail.getByTestId("attention-card");
    const inset = (await cards.first().boundingBox())!.x;
    async function swipe(distance: number) {
      await touch.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [{ x: start, y }] });
      for (let step = 1; step <= 5; step++) {
        await touch.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start - distance * step / 5, y }] });
      }
      await touch.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
    }
    async function expectAligned(index: number) {
      await expect.poll(async () => Math.abs((await cards.nth(index).boundingBox())!.x - inset)).toBeLessThan(2);
    }
    await swipe(60);
    await expectAligned(1);
    await page.screenshot({ path: testInfo.outputPath("mail-mobile-next-card-375.png") });
    await swipe(-60);
    await expectAligned(0);
    await swipe(24);
    await expectAligned(0);
    await swipe(156);
    await expectAligned(1);
    await swipe(60);
    await expectAligned(2);
    await swipe(60);
    await expectAligned(3);
    await expect(page.getByTestId("attention-detail")).toHaveCount(0);
    await expect(page.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
    await expect(page.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute("aria-selected", "false");

    const scroll = page.locator("[data-app-scroll-root]");
    await scroll.evaluate(el => { el.scrollTop = el.scrollHeight; });
    const bottom = (await page.locator("[data-app-bottom-shell]").boundingBox())!.y;
    const last = overview.getByRole("button").last();
    const button = (await last.boundingBox())!;
    expect(button.y + button.height).toBeLessThan(bottom);
    expect(await last.evaluate(el => {
      const rect = el.getBoundingClientRect();
      return el.contains(document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2));
    })).toBe(true);
    await page.screenshot({ path: testInfo.outputPath("mail-bottom-clearance-375.png") });
  });
});

test("Mail Overview at 375px advances to the next card on a short trackpad scroll", async ({ page }, testInfo) => {
  const overview = await openBrief(page, { width: 375 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const rail = overview.getByTestId("attention-list");
  const box = (await rail.boundingBox())!;
  const cards = rail.getByTestId("attention-card");
  const inset = (await cards.first().boundingBox())!.x;
  await page.mouse.move(box.x + 30, box.y + box.height / 2);
  await page.mouse.wheel(80, 0);
  await expect.poll(async () => Math.abs((await cards.nth(1).boundingBox())!.x - inset)).toBeLessThan(2);
  await expect(page.getByRole("tab", { name: "Overview" })).toHaveAttribute("aria-selected", "true");
  await page.screenshot({ path: testInfo.outputPath("mail-overview-scroll-375.png") });
});

for (const width of [1440, 393]) {
  test(`Mail Overview in dark mode at ${width}px keeps every section readable`, async ({ page }, testInfo) => {
    const overview = await openBrief(page, { width, theme: "dark" });
    for (const name of ["Needs your attention", "Recent updates"]) await expect(overview.getByRole("heading", { name })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`reference-compare-${width}-dark.png`) });
  });
}

for (const width of [1280, 393]) {
  test(`Mail Overview at ${width}px: every attention card lines up its date, people and Why this? the same way`, async ({ page }, testInfo) => {
    const overview = await openBrief(page, { width });
    const cards = overview.getByTestId("attention-card");
    const count = await cards.count();
    expect(count).toBeGreaterThan(1);
    const rows = [];
    for (let index = 0; index < count; index += 1) {
      rows.push(await cards.nth(index).evaluate((card) => {
        const box = card.getBoundingClientRect();
        const rect = (selector: string) => card.querySelector(selector)?.getBoundingClientRect() ?? null;
        const why = rect('[data-testid="why-this"]')!;
        const people = rect('[data-testid="attention-people"]')!;
        const meta = rect('[data-testid="attention-meta"]')!;
        return {
          whyFromBottom: Math.round(box.bottom - why.bottom),
          peopleFromBottom: Math.round(box.bottom - people.bottom),
          peopleTop: people.top,
          metaTop: meta.top,
          metaBottom: meta.bottom,
          whyTop: why.top,
          metaLeft: meta.left,
          whyLeft: why.left,
          peopleRight: people.right,
        };
      }));
    }
    for (const row of rows) {
      expect(Math.abs(row.whyFromBottom - rows[0]!.whyFromBottom)).toBeLessThanOrEqual(1);
      expect(row.metaBottom).toBeLessThanOrEqual(row.whyTop + 1);
      expect(row.peopleTop).toBeCloseTo(row.metaTop, 0);
      expect(row.metaLeft).toBe(row.whyLeft);
      expect(row.peopleRight).toBeLessThan(row.metaLeft);
    }
    await page.screenshot({ path: testInfo.outputPath(`attention-cards-${width}.png`) });
  });
}

test("Mail Overview: a card's evidence is the exact message, and 'Review follow-up' hands a reviewed reply on that thread to One without sending", async ({ page }) => {
  const overview = await openBrief(page, { width: 1280 });
  const sends: string[] = [];
  page.on("request", request => { if (/email\/(prepare|send)/.test(request.url())) sends.push(request.url()); });

  const first = overview.getByTestId("attention-card").first();
  await expect(first).toContainText("IIT KGP · Follow-up");
  await expect(first.getByTestId("attention-meta")).toHaveText("Promised 20 November");
  await first.getByTestId("why-this").click();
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

test("Mail Overview: Thank, sent email and Receipts each open the right thing", async ({ page }) => {
  const overview = await openBrief(page, { width: 1280 });

  // Recent updates: the approval has a Thank draft; the renewal opens its exact Receipts finding.
  const approval = overview.getByTestId("update-row");
  await expect(approval).toContainText("Proposal approved");
  await expect(approval).toContainText("Scope and ₹2.4 lakh budget confirmed.");
  await approval.getByTestId("update-action").click();
  await expect.poll(() => page.evaluate(() => (window as unknown as { __mailHandoff: () => unknown }).__mailHandoff())).toMatchObject({
    intent: "reply", reply: { body: "Thank you, Priya." },
  });
  const rise = overview.getByTestId("receipt-update-row");
  await expect(rise).toContainText("Renewal increases by ₹600");
  await expect(rise).toContainText("You paid ₹1,200. The 26 Nov renewal is ₹1,800.");

  await rise.getByTestId("open-in-receipts").click();
  // That exact finding's review opens over the Receipts tab.
  const review = page.getByTestId("insight-review");
  await expect(review).toBeVisible();
  await expect(review).toContainText("New price₹1,800");
  await expect(review).toContainText("Last paid₹1,200");
  await expect(page.getByRole("dialog")).toContainText("Your plan is going up");
  // With the modal closed, Receipts is the tab that is showing.
  await page.keyboard.press("Escape");
  await expect(page.getByRole("tablist", { name: "Gmail workspace" }).getByRole("tab", { name: "Receipts" })).toHaveAttribute("aria-selected", "true");
});

test("Mail Overview: 'All N in Follow-ups' shows the real count and opens those same items", async ({ page }) => {
  await openOverview(page, { width: 393, height: 852, attrs: 'data-brief="many"' });
  const overview = page.getByRole("tabpanel", { name: "Overview" });
  await expect(overview.getByTestId("attention-card")).toHaveCount(4);
  await expect(page.getByTestId("mail-attention-count")).toHaveText("6");
  await overview.getByRole("button", { name: "All 6 in Follow-ups" }).click();
  await expect(page.getByRole("tab", { name: "Follow-ups" })).toHaveAttribute("aria-selected", "true");
  const followups = page.getByRole("tabpanel", { name: "Follow-ups" });
  await expect(followups.getByTestId("attention-card")).toHaveCount(6);
  await expect(followups.getByRole("heading", { name: "Get the signed document" })).toBeVisible();
});

for (const [scenario, expectations] of [
  ["empty", ["No action found.", "No changes to report."]],
  ["failed", ["One couldn't check your mail just now. Try again."]],
] as const) {
  test(`Mail Overview says "${scenario}" truthfully, section by section`, async ({ page }) => {
    await openOverview(page, { width: 393, height: 852, attrs: `data-brief="${scenario}"` });
    const overview = page.getByRole("tabpanel", { name: "Overview" });
    for (const text of expectations) await expect(overview.getByText(text).first()).toBeVisible();
    await expect(overview.getByTestId("attention-card")).toHaveCount(0);
    if (scenario === "failed") {
      // A failed check is never worded as "nothing needs you", and nothing is claimed about the mail that was not read.
      await expect(overview.getByText(/nothing needs/i)).toHaveCount(0);
      await expect(overview.getByRole("button", { name: "Try again" }).first()).toBeVisible();
    }
  });
}

test("Mail Overview shows loading, not an empty brief, while One is checking", async ({ page }) => {
  await openOverview(page, { width: 393, height: 852, attrs: 'data-brief="slow"' });
  const overview = page.getByRole("tabpanel", { name: "Overview" });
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
    await expect(page.getByRole("tablist", { name: "Gmail workspace" })).toBeVisible();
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
    const status = page.getByRole("tabpanel", { name: "Overview" }).getByTestId("mail-connection-status");
    await expect(status).toBeVisible();
    await awaitProductFont(page);
    const gutter = await sharedReadingGutter(page);
    const left = (width - Math.min(width, 880)) / 2 + gutter;
    const tabs = page.getByRole("tablist", { name: "Gmail workspace" });
    for (const control of [tabs, status]) {
      const box = (await control.boundingBox())!;
      expect(box.x).toBeCloseTo(left, 0);
      expect(box.x + box.width).toBeCloseTo(width - left, 0);
    }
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

  test(`Mail saved receipt ${width}px opens the matching detail surface`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="receipts"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const row = page.getByText("Amazon", { exact: true }).locator("xpath=ancestor::button[1]");
    await expect(row).toBeVisible();
    await row.click();
    const title = page.getByRole("heading", { name: "Amazon" });
    await expect(title).toBeVisible();
    await awaitProductFont(page);
    const titleType = await title.evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(titleType).toEqual(["16px", "22px", "600"]);
    await expect(page.getByTestId("receipt-detail")).toBeVisible();
    await expect(page.getByText("Saved receipt details are available. Reconnect Gmail or sync again to load the original email and source evidence.")).toBeVisible();
    const detail = page.getByTestId("receipt-detail");
    const valueType = await detail.locator("dd").first().evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(valueType).toEqual(["12px", "18px", "550"]);
    await page.getByRole("button", { name: /^Close(?: detail panel)?$/ }).click();
    await expect(row).toBeFocused();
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
  await expect(firstBanner).toHaveText("Your mail");
  await expect(page.getByRole("heading", { level: 1, name: "Gmail" })).toHaveClass(/sr-only/);
  await expect(page.getByTestId("top-app-bar-breadcrumb-trail")).toHaveText("Mail");
});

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

  test(`Mail receipt updates ${width}px keeps the conditional dialog and focus`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="light" data-workspace="receipts" data-updates="disabled"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const view = page.getByRole("button", { name: "View details" });
    await expect(view).toBeVisible();
    await view.click();
    const dialog = page.getByRole("dialog", { name: "Receipt updates" });
    await expect(dialog).toBeVisible();
    const title = await dialog.getByRole("heading", { name: "Receipt updates" }).evaluate(element => {
      const style = getComputedStyle(element);
      return [style.fontSize, style.lineHeight, style.fontWeight];
    });
    expect(title).toEqual(["16px", "22px", "600"]);
    await expect(dialog.getByText("New receipt updates aren’t supported by your current setup yet. You can still open saved receipts found on this device.")).toBeVisible();
    await dialog.getByRole("button", { name: "Got it" }).click();
    await expect(view).toBeFocused();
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
  for (const workspace of ["overview", "receipts"] as const) {
    test(`Mail ${workspace} ${width}px keeps long synthetic values within the frame`, async ({ page }, testInfo) => {
      await page.setViewportSize({ width, height: width >= 768 ? 1000 : 852 });
      await page.emulateMedia({ colorScheme: "light", reducedMotion: "reduce" });
      await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: script }));
      await page.route("http://localhost/mail-stress", route => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: `<!doctype html><html class="light" data-workspace="${workspace}" data-stress="long"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
      }));
      await page.goto("http://localhost/mail-stress");
      if (workspace === "overview") {
        // The Overview names the mailbox in its header chip, which shortens a long address instead of pushing past the frame.
        const chip = page.getByTestId("mail-account-chip");
        await expect(chip).toContainText("alexander.morgan.with.a.very.long.name@international-research-and-services.example");
        const box = (await chip.boundingBox())!;
        expect(box.x + box.width).toBeLessThanOrEqual(width);
      } else {
        await expect(page.getByTestId("mail-account-chip")).toContainText("alexander.morgan.with.a.very.long.name@international-research-and-services.example");
      }
      if (workspace === "receipts") {
        const merchant = page.getByText("The Very Long International Merchant and Services Group Limited", { exact: true });
        await expect(merchant).toBeVisible();
        await merchant.scrollIntoViewIfNeeded();
        expect((await merchant.boundingBox())!.x + (await merchant.boundingBox())!.width).toBeLessThanOrEqual(width);
      }
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      await page.screenshot({ path: testInfo.outputPath(`mail-${workspace}-${width}-long.png`) });
    });
  }
}

for (const width of [393, 1440]) {
  test(`Private Mail summary and original at ${width}px`, async ({ page }) => {
    await page.setViewportSize({ width, height: 852 });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html",
      body: `<html data-summary-reader="1"><head><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const summary = page.getByTestId("brief-summary");
    const body = page.getByTestId("brief-message-body");
    await expect(summary).toContainText("Upload A by June 2.");
    await expect(summary).toContainText("Ask Sam for B.");
    // A long mail leads with its summary; the whole mail opens on request.
    await expect(body).toHaveCount(0);
    await page.getByTestId("brief-show-full").click();
    await expect(body).toContainText("Original excerpt");
    await expect(page.getByText("Reviewer", { exact: true })).toHaveCount(1);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await expect(page.getByRole("button", { name: "View original email" })).toHaveCount(0);
    await expect(page.getByText(/Showing the available portion/)).toBeVisible();
  });
}

for (const width of [375, 1024]) {
  test(`An opened email shows its links, folds its history and lists its files at ${width}px`, async ({ page }, testInfo) => {
    await page.setViewportSize({ width, height: 852 });
    await page.route("http://localhost/fixture.js", route => route.fulfill({ contentType: "application/javascript", body: script }));
    await page.route("http://localhost/mail-workspace", route => route.fulfill({
      contentType: "text/html",
      body: `<html data-mail-view="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/mail-workspace");
    const body = page.getByTestId("brief-message-body");
    await expect(body).toContainText("Please find the timesheet");
    // Both links are real links that open in a new tab.
    const links = body.getByRole("link");
    await expect(links).toHaveCount(2);
    for (const link of await links.all()) {
      await expect(link).toHaveAttribute("target", "_blank");
      await expect(link).toHaveAttribute("href", /^https:\/\/(drive|docs)\.google\.com\//);
    }
    // The quoted history is folded, and opens on request without any "> " marks.
    await expect(body).not.toContainText("October timesheet and the invoice");
    await page.getByTestId("brief-toggle-history").click();
    await expect(page.getByTestId("brief-quoted-history")).toContainText("Please send the October timesheet and the invoice.");
    await expect(page.getByTestId("brief-quoted-history")).not.toContainText(">");
    // The files are listed with their sizes.
    const files = page.getByTestId("brief-attachments");
    await expect(files).toContainText("Timesheet-October-2026.pdf");
    await expect(files).toContainText("51 KB");
    await expect(files).toContainText("1.5 MB");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.screenshot({ path: testInfo.outputPath(`mail-view-${width}.png`) });
  });
}

test("Shared Mail renders a cartoon face before its mailbox portrait, then keeps the same pair across surfaces", async ({ page }, testInfo) => {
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
  await openOverview(page, { width: 1200, height: 850, attrs: 'data-portrait="fixture"' });

  const overview = page.getByRole("tabpanel", { name: "Overview" });
  const card = overview.getByTestId("attention-card").first();
  const sender = card.getByTestId("attention-sender-avatar");
  const receiver = card.getByTestId("attention-mailbox-avatar");
  await expect(sender.locator('[data-person-avatar="cartoon"]')).toHaveCount(1);
  await expect(receiver.locator('[data-person-avatar="cartoon"]')).toHaveCount(1);
  const senderFace = await sender.innerHTML();
  const box = await receiver.boundingBox();
  const senderColour = await sender.evaluate(node => getComputedStyle(node).backgroundColor);
  await card.getByRole("button", { name: "Dana Shaw · dana@example.test" }).hover();
  await expect(card.getByText("Dana Shaw · dana@example.test")).toBeVisible();

  releasePortrait();
  await expect(receiver.locator("img")).toBeVisible();
  await expect.poll(() => receiver.locator("img").evaluate(image => (image as HTMLImageElement).naturalWidth)).toBeGreaterThan(0);
  expect(await receiver.boundingBox()).toEqual(box);
  await expect(sender.locator("img")).toHaveCount(0);
  await page.mouse.move(10, 10);
  await page.screenshot({ path: testInfo.outputPath("shared-mail-receiver-photo-fixture.png") });

  await card.getByTestId("attention-open").click();
  const detail = page.getByTestId("attention-detail");
  await expect(detail.getByTestId("attention-mailbox-avatar").locator("img")).toHaveAttribute("src", photo);
  await expect(detail.getByTestId("attention-sender-avatar")).toHaveCSS("background-color", senderColour);
  expect(await detail.getByTestId("attention-sender-avatar").innerHTML()).toBe(senderFace);
  await page.keyboard.press("Escape");

  await page.getByRole("tab", { name: "Follow-ups" }).click();
  const followup = page.getByRole("tabpanel", { name: "Follow-ups" }).getByTestId("attention-card").first();
  expect(await followup.getByTestId("attention-sender-avatar").innerHTML()).toBe(senderFace);
  await expect(followup.getByTestId("attention-sender-avatar")).toHaveCSS("background-color", senderColour);
  await expect(followup.getByTestId("attention-mailbox-avatar").locator("img")).toHaveAttribute("src", photo);
});

test("Mail avatar touch hold exposes identity after release without opening the card", async ({ page, browserName }) => {
  test.skip(browserName !== "chromium", "Touch input uses Chromium DevTools");
  // Touch is on before anything is measured: it also gives the toolbar above
  // its full touch height, which moves the card down.
  const input = await page.context().newCDPSession(page);
  await input.send("Emulation.setTouchEmulationEnabled", { enabled: true });
  await openOverview(page, { width: 393, height: 852 });
  const card = page.getByTestId("attention-card").first();
  const avatar = card.getByRole("button", { name: /neha@hushh\.ai/ });
  const box = (await avatar.boundingBox())!;
  const point = { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2), id: 0 };
  await input.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [point] });
  const label = card.getByText("neha · neha@hushh.ai", { exact: true });
  await expect(label).toBeVisible();
  await input.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  await expect(label).toBeVisible();
  await expect(page.getByTestId("attention-detail")).toHaveCount(0);

  await avatar.focus();
  await avatar.press("Enter");
  await expect(page.getByTestId("attention-detail")).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(avatar).toBeFocused();
});

test("all three Mail banners are mounted before a warm switch and remain available during it", async ({ page }, info) => {
  await openOverview(page, { width: 393, height: 852, attrs: REFERENCE_ATTRS });
  await expect(page.getByTestId("attention-card").first()).toBeVisible();
  // A normal motion preference must also place the pane immediately.
  await page.emulateMedia({ reducedMotion: "no-preference" });
  const times: number[] = [];
  for (const [index, name] of [[1, "followups"], [2, "receipts"], [0, "overview"]] as const) {
    const tab = page.getByRole("tablist", { name: "Gmail workspace" }).getByRole("tab").nth(index);
    const elapsed = await tab.evaluate((button, variant) => {
      const hero = document.querySelector('[data-mail-hero="' + variant + '"]');
      if (!hero || !hero.getBoundingClientRect().height) throw new Error("Banner was not retained");
      const start = performance.now();
      button.click();
      return new Promise<number>((resolve) => queueMicrotask(() => {
        resolve(hero.isConnected && hero.getBoundingClientRect().height > 0 ? performance.now() - start : Infinity);
      }));
    }, name);
    times.push(elapsed);
    expect(elapsed).toBeLessThan(100);
    await expect(tab).toHaveAttribute("aria-selected", "true");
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
