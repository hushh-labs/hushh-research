import { expect, test } from "@playwright/test";
import path from "node:path";
import { openFixture, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";
import { fontSizes, routeInsights } from "./fixtures/calendar-insights-routes";

registerCalendarConnectedFixture("e2e/fixtures/calendar-insights-page.tsx");

for (const scheme of ["light", "dark"] as const) {
  for (const width of [390, 820, 1200]) {
    test(`Insights with kept follow-ups at ${width}px in ${scheme}`, async ({ page }) => {
      test.setTimeout(90_000);
      const fixture = await openFixture(page, width, false, "empty", false, true);
      await routeInsights(page);
      await page.evaluate(() => document.documentElement.classList.remove("dark"));
      if (scheme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
      await page.reload();
      if (scheme === "dark") await page.evaluate(() => document.documentElement.classList.add("dark"));
      const shot = (name: string) => page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-followups-${scheme}-${width}-${name}.png`), fullPage: name === "page" });

      // From One holds the soonest next step, with both actions at a real touch size.
      const card = page.getByRole("region", { name: "From One" });
      await expect(card.getByText("Send Manish the final test results")).toBeVisible();
      await expect(card.getByText("Weekly review · Due today")).toBeVisible();
      const view = card.getByRole("button", { name: "View request" });
      const done = card.getByRole("button", { name: "Mark done" });
      for (const button of [view, done]) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBeGreaterThanOrEqual(40);
        await expect(button).toHaveCSS("font-size", "14px");
        await expect(button).toHaveCSS("border-radius", /^\d{3,}px$|^(?:\d+(?:\.\d+)?px)$/);
      }
      expect(await page.getByRole("button", { name: "Follow-ups, 2 open" }).isVisible()).toBe(true);
      await expect(page.getByRole("button", { name: /^This week, \d+ missed, 1 waiting closed, 5 min saved\. Details$/ })).toBeVisible();
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("page");

      // Mark done goes to the owner's own To-do store through the existing action.
      await done.click();
      await expect(page.getByTestId("calendar-action")).toHaveText("done:task-1");

      // Follow-ups sheet.
      await page.getByRole("button", { name: "Follow-ups, 2 open" }).click();
      const sheet = page.getByRole("dialog", { name: "Follow-ups" });
      await expect(sheet.getByText("Share the launch checklist with Chris")).toBeVisible();
      await shot("followups");
      await sheet.getByRole("button", { name: "Close", exact: true }).click();

      // The meeting a request came from: Decision, Next step and the three actions.
      await view.click();
      const detail = page.getByRole("dialog", { name: "Weekly review" });
      await expect(detail.getByText("Decision", { exact: true })).toBeVisible();
      await expect(detail.getByText("Launch moves to Friday after the test results.")).toBeVisible();
      await expect(detail.getByText("Next step").first()).toBeVisible();
      await expect(detail.getByRole("button", { name: "Draft mail" }).first()).toBeVisible();
      await expect(detail.getByRole("button", { name: "Create task" })).toBeVisible();
      await expect(detail.getByText("Summary", { exact: true })).toBeVisible();
      const label = (await detail.getByText("Decision", { exact: true }).evaluate(node => getComputedStyle(node).color));
      expect(label).toMatch(scheme === "light" ? /^rgb\(91, 33, 182\)$/ : /^rgb\(196, 181, 253\)$/);
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("meeting");
      await detail.getByRole("button", { name: "Create task" }).click();
      await expect(page.getByTestId("calendar-action")).toHaveText("track:calendar_followup_customer-update");
      await detail.getByRole("button", { name: "Close", exact: true }).click();

      // Notes shows the open step in amber on its series.
      await page.getByRole("button", { name: /^Notes, / }).click();
      const notes = page.getByRole("dialog", { name: "Notes" });
      await expect(notes.getByText("2 actions open")).toBeVisible();
      await shot("notes");
      await notes.getByRole("button", { name: "Close", exact: true }).click();

      // This week counts the step closed this week.
      await page.getByRole("button", { name: /^This week, / }).click();
      const week = page.getByRole("dialog", { name: "This week" });
      await expect(week.getByText("Book the launch review room")).toBeVisible();
      await shot("week");

      expect(fixture.unexpectedRequests).toEqual([]);
      expect(fixture.errors).toEqual([]);
    });
  }
}
