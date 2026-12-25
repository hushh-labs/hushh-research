import { expect, test } from "@playwright/test";
import path from "node:path";
import { openFixture, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";
import { fontSizes, routeInsights } from "./fixtures/calendar-insights-routes";

registerCalendarConnectedFixture();

for (const scheme of ["light", "dark"] as const) {
  for (const width of [390, 820, 1200]) {
    test(`Calendar Insights page and sheets at ${width}px in ${scheme}`, async ({ page }) => {
      test.setTimeout(90_000);
      const fixture = await openFixture(page, width, false, "standard", false, true, { beforeOpen: () => routeInsights(page) });
      await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), scheme === "dark");
      await page.getByRole("tab", { name: "Insights", exact: true }).click();
      const shot = (name: string) => page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-page-${scheme}-${width}-${name}.png`), fullPage: name === "page" });

      await expect(page.getByRole("heading", { name: "0 tasks for you" })).toBeVisible();
      await expect(page.getByRole("heading", { name: "Past meetings" })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Weekly review, / })).toBeVisible();
      await expect(page.getByRole("button", { name: "Recordings, 2 meetings" })).toBeVisible();
      await expect(page.getByRole("button", { name: "Notes, 2 meetings" })).toBeVisible();

      // None of the old Insights is left.
      for (const gone of ["This week at a glance", "Schedule health & recent changes", "Past & cancelled meetings"]) {
        await expect(page.getByRole("heading", { name: gone })).toHaveCount(0);
      }
      await expect(page.getByRole("button", { name: /Protect 2h focus/ })).toHaveCount(0);
      await expect(page.getByRole("alert")).toHaveCount(0);

      // The shell stays 880px; nothing scrolls sideways.
      const insights = page.getByRole("region", { name: "Calendar insights" });
      // The new tab becomes visible while its panel is still sliding. Measure only once aligned.
      await expect.poll(() => insights.evaluate(node => {
        const panel = node.closest('[role="tabpanel"]')!;
        const viewport = panel.closest('[data-swipe-views-root="true"]')!;
        return panel.getBoundingClientRect().left - viewport.getBoundingClientRect().left;
      })).toBe(0);
      const shell = (await insights.boundingBox())!;
      expect(shell.width).toBeLessThanOrEqual(880);
      expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1)).toBe(true);

      // Both library tiles share one row below From One at every breakpoint.
      const fromOne = (await page.getByRole("region", { name: "From One" }).boundingBox())!;
      const notes = (await page.getByRole("button", { name: /^Notes, / }).boundingBox())!;
      const recordings = (await page.getByRole("button", { name: /^Recordings, / }).boundingBox())!;
      expect(Math.abs(notes.height - recordings.height)).toBeLessThanOrEqual(1);
      expect(notes.y).toBeGreaterThan(fromOne.y + fromOne.height);
      expect(recordings.x).toBeGreaterThan(notes.x + notes.width - 1);
      expect(Math.abs(recordings.y - notes.y)).toBeLessThanOrEqual(1);
      expect(Math.abs(recordings.width - notes.width)).toBeLessThanOrEqual(1);
      expect(Math.abs(notes.x - fromOne.x)).toBeLessThanOrEqual(1);
      expect(Math.abs(recordings.x + recordings.width - fromOne.x - fromOne.width)).toBeLessThanOrEqual(1);
      // Three sizes only.
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("page");

      // Search narrows the list.
      await page.getByRole("searchbox", { name: "Search meetings" }).fill("Maya");
      await expect(page.getByRole("button", { name: /^Release check, / })).toBeVisible();
      await expect(page.getByRole("button", { name: /^Weekly review, / })).toHaveCount(0);
      await page.getByRole("searchbox", { name: "Search meetings" }).fill("");

      // Notes library.
      await page.getByRole("button", { name: /^Notes, / }).click();
      const notesSheet = page.getByRole("dialog", { name: "Notes" });
      await expect(notesSheet).toBeVisible();
      // Only meetings with a notes file are listed: a saved outcome is not one.
      await expect(notesSheet.getByRole("listitem")).toHaveText([/Weekly review/, /Planning/]);
      await expect(notesSheet.getByRole("searchbox", { name: "Search notes" })).toBeVisible();
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      // A centred dialog at every width, phones included: never a sheet from the bottom edge.
      await expect(async () => {
        const notesBox = (await notesSheet.boundingBox())!;
        const view = page.viewportSize()!;
        if (width >= 768) expect(Math.abs(notesBox.width - 720)).toBeLessThanOrEqual(1);
        expect(Math.abs(notesBox.x + notesBox.width / 2 - width / 2)).toBeLessThanOrEqual(2);
        expect(Math.abs(notesBox.y + notesBox.height / 2 - view.height / 2)).toBeLessThanOrEqual(2);
        expect(view.height - notesBox.y - notesBox.height).toBeGreaterThanOrEqual(8);
      }).toPass({ timeout: 5_000 });
      await shot("notes");
      await notesSheet.getByRole("button", { name: "Close", exact: true }).click();
      await expect(notesSheet).toHaveCount(0);

      // Recordings library.
      await page.getByRole("button", { name: /^Recordings, / }).click();
      const recordingsSheet = page.getByRole("dialog", { name: "Recordings" });
      await expect(recordingsSheet).toBeVisible();
      await expect(recordingsSheet.getByRole("listitem")).toHaveText([/Weekly review/, /Mentor call/]);
      await shot("recordings");
      await recordingsSheet.getByRole("button", { name: "Close", exact: true }).click();

      // This week.
      await page.getByRole("button", { name: /min saved$/ }).click();
      const week = page.getByRole("dialog", { name: "This week" });
      await expect(week).toBeVisible();
      await expect(week.getByText(/Recovery never removes a miss\./)).toBeVisible();
      await expect(week.getByRole("button", { name: "Attendance" })).toBeVisible();
      await shot("week");
      await week.getByRole("button", { name: "Attendance" }).click();
      await shot("week-attendance");
      await week.getByRole("button", { name: "Close", exact: true }).click();

      // A meeting.
      await page.getByRole("button", { name: /^Weekly review, / }).click();
      const detail = page.getByRole("dialog", { name: "Weekly review" });
      await expect(detail).toBeVisible();
      await expect(detail.getByRole("heading", { name: "2 guests" })).toBeVisible();
      await expect(detail.getByText("Manish Rao")).toBeVisible();
      await expect(detail.getByRole("heading", { name: "Notes and recording" })).toBeVisible();
      await expect(detail.getByText(/Tuesday, October 13/)).toBeVisible();
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("meeting");
      await detail.getByRole("button", { name: "Close", exact: true }).click();
      await expect(detail).toHaveCount(0);

      expect(fixture.unexpectedRequests).toEqual([]);
      expect(fixture.errors).toEqual([]);
    });
  }
}
