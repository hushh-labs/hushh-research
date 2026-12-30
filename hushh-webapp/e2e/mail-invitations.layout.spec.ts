import { expect, test } from "./helpers/test";

import { buildMailWorkspaceFixture } from "./fixtures/build-mail-workspace";
import { awaitProductFont } from "./fixtures/product-font";

let fixture: Awaited<ReturnType<typeof buildMailWorkspaceFixture>>;
test.beforeAll(async () => {
  test.setTimeout(120_000);
  const mail = "e2e/fixtures/mail-inbox-boundaries.ts";
  const calendar = "e2e/fixtures/mail-invitations-boundaries.ts";
  fixture = await buildMailWorkspaceFixture(false, {
    entry: "e2e/fixtures/mail-inbox.tsx",
    aliases: {
      "@/lib/mail/private-mail-session": "e2e/fixtures/mail-inbox-session.tsx",
      ...Object.fromEntries(["@/lib/services/todo-list-pkm-service", "@/lib/services/mail-followups-service", "@/lib/services/mail-inbox-service",
        "@/lib/services/private-mail-state-service", "@/lib/services/pod-scheduled-tasks", "@/lib/mail/mail-saved-drafts"].map((name) => [name, mail])),
      ...Object.fromEntries(["@/lib/services/private-google-connections", "@/lib/calendar/calendar-invitations-resource", "@/lib/calendar/invitation-review"].map((name) => [name, calendar])),
    },
  });
});
test.afterAll(() => fixture?.dispose());

for (const width of [390, 1280]) for (const theme of ["light", "dark"] as const) {
  test(`an invitation is answered on its row at ${width}px in ${theme}`, async ({ page }, info) => {
    const errors: string[] = [];
    page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
    page.on("pageerror", (error) => errors.push(error.message));
    await page.setViewportSize({ width, height: 844 });
    await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
    await page.route(/hushh-mark\.png/, (route) => route.fulfill({ path: "public/brand/hushh-mark.png" }));
    await page.route("http://localhost/fixture.js", (route) => route.fulfill({ contentType: "application/javascript; charset=utf-8", body: fixture.script }));
    await page.route("http://localhost/one/gmail", (route) => route.fulfill({
      contentType: "text/html; charset=utf-8",
      body: `<!doctype html><html class="${theme}" data-workspace="inbox" data-shell="1" data-invitations="1"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>${fixture.css}</style></head><body><div id="root"></div><script src="/fixture.js"></script></body></html>`,
    }));
    await page.goto("http://localhost/one/gmail");
    await awaitProductFont(page);
    const rows = page.getByRole("list", { name: "Conversations" }).getByRole("listitem");
    const line = (index: number) => rows.nth(index).getByRole("group", { name: /^Invitation:/ });
    await expect(line(1)).toHaveAttribute("aria-busy", "true");
    const tops = () => rows.evaluateAll((all) => all.slice(0, 6).map((row) => Math.round(row.getBoundingClientRect().top)));
    const before = await tops();

    // The calendar comes back. Nothing in the list moves for the invitations it has.
    await page.evaluate(() => (window as unknown as { __calendar: () => void }).__calendar());
    const accept = line(1).getByRole("button", { name: /^Accept / });
    await expect(accept).toBeEnabled();
    expect(await tops()).toEqual(before);
    await expect(line(3).getByText("Time conflict")).toBeVisible();
    await expect(line(5)).toHaveText("You accepted");
    await expect(line(6)).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("waiting.png") });

    // Every button is a full touch target of its own, inside its row, and a long overlap never makes the row taller.
    for (const button of await rows.getByRole("button", { name: /^(Accept|Decline) / }).all()) {
      const { x, y, width: wide, height } = (await button.boundingBox())!;
      for (const at of [y + height / 2 - 21, y + height / 2 + 21]) {
        expect(await button.evaluate((own, point) => own.contains(document.elementFromPoint(point.x, point.y)), { x: x + wide / 2, y: at })).toBe(true);
      }
    }
    for (const index of [1, 3]) {
      const row = (await rows.nth(index).boundingBox())!;
      const own = (await line(index).boundingBox())!;
      expect(own.height).toBe(44);
      expect(own.x + own.width).toBeLessThanOrEqual(row.x + row.width);
      const open = (await rows.nth(index).locator("[data-mail-open]").boundingBox())!;
      expect(own.y).toBeGreaterThanOrEqual(open.y + open.height - 5);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);

    // One tap answers. The email stays closed and the final answer replaces both buttons.
    await accept.click();
    await expect(line(1).getByText("You accepted")).toBeVisible();
    await expect(line(1)).not.toHaveAttribute("aria-busy", "true");
    await expect(line(1).getByRole("button")).toHaveCount(0);
    await expect(rows.nth(1)).toBeVisible();
    expect(await tops()).toEqual(before);
    await page.screenshot({ path: info.outputPath("answered.png") });

    // The opened email offers the same.
    await rows.nth(3).locator("[data-mail-open]").click();
    const inside = page.getByRole("group", { name: /^Invitation:/ });
    await expect(inside).toHaveCount(1);
    await expect(inside.getByText("Overlaps Quarterly planning with the whole research partnerships team")).toBeVisible();
    await inside.getByRole("button", { name: /^Decline / }).click();
    await expect(inside.getByText("You declined")).toBeVisible();
    await expect(inside).not.toHaveAttribute("aria-busy", "true");
    await expect(inside.getByRole("button")).toHaveCount(0);
    await page.screenshot({ path: info.outputPath("opened.png") });
    expect(errors).toEqual([]);
  });
}
