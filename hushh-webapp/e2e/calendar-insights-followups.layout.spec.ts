import { expect, test } from "@playwright/test";
import path from "node:path";
import { openFixture, registerCalendarConnectedFixture, screenshotDirectory } from "./fixtures/calendar-connected-workspace-harness";
import { fontSizes, routeInsights } from "./fixtures/calendar-insights-routes";

registerCalendarConnectedFixture("e2e/fixtures/calendar-insights-page.tsx");

for (const scheme of ["light", "dark"] as const) {
  for (const width of [390, 820, 1200]) {
    test(`Insights with kept follow-ups at ${width}px in ${scheme}`, async ({ page }) => {
      test.setTimeout(90_000);
      const fixture = await openFixture(page, width, false, "empty", false, true, { beforeOpen: () => routeInsights(page) });
      await page.evaluate(dark => document.documentElement.classList.toggle("dark", dark), scheme === "dark");
      const shot = (name: string) => page.screenshot({ animations: "disabled", path: path.join(screenshotDirectory, `insights-followups-${scheme}-${width}-${name}.png`), fullPage: name === "page" });

      // From One holds the soonest next step, with touch actions on phones and compact actions from 640px.
      const card = page.getByRole("region", { name: "From One" });
      await expect(card.getByText("Send Manish the final test results")).toBeVisible();
      await expect(card.getByText("Weekly review · Due today")).toBeVisible();
      const view = card.getByRole("button", { name: "View request" });
      const done = card.getByRole("button", { name: "Mark done" });
      for (const button of [view, done]) {
        const box = (await button.boundingBox())!;
        expect(box.height).toBe(width < 640 ? 44 : 32);
        await expect(button).toHaveCSS("font-size", "14px");
        await expect(button).toHaveCSS("border-radius", /^\d{3,}px$|^(?:\d+(?:\.\d+)?px)$/);
      }
      await expect(page.getByRole("button", { name: "My actions, 2 open" })).toBeVisible();
      await expect(page.getByRole("button", { name: "0 missed · 1 request resolved · 5 min saved" })).toBeVisible();
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("page");

      // Mark done goes to the owner's own To-do store through the existing action.
      await done.click();
      await expect(page.getByTestId("calendar-action")).toHaveText("done:task-1");

      // Follow-ups sheet.
      await page.getByRole("button", { name: "My actions, 2 open" }).click();
      const sheet = page.getByRole("dialog", { name: "Follow-ups" });
      await expect(sheet.getByText("Share the launch checklist with Chris")).toBeVisible();
      await shot("followups");
      await sheet.getByRole("button", { name: "Close", exact: true }).click();

      // View request opens that one request: where it came from, when it is due and what to do.
      await view.click();
      const request = page.getByRole("dialog", { name: "Send Manish the final test results" });
      await expect(request.getByText("From Weekly review · 13 Oct")).toBeVisible();
      await expect(request.getByText("Send by 14 Oct")).toBeVisible();
      await expect(request.getByRole("button", { name: "Draft mail" })).toBeVisible();
      await expect(request.getByRole("button", { name: "Mark done" })).toBeVisible();
      await expect(request.getByRole("button", { name: "Create task" })).toHaveCount(0);
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("request");

      // The meeting it came from: who was there and what is on file, with nothing to edit.
      await request.getByRole("button", { name: "View meeting notes" }).click();
      const detail = page.getByRole("dialog", { name: "Weekly review" });
      await expect(detail.getByRole("heading", { name: "2 guests" })).toBeVisible();
      await expect(detail.getByText("Manish Rao")).toBeVisible();
      await expect(detail.getByRole("heading", { name: "Notes and recording" })).toBeVisible();
      for (const gone of ["Decision", "Next step", "Summary"]) await expect(detail.getByText(gone, { exact: true })).toHaveCount(0);
      await expect(detail.getByRole("button", { name: /Create task|Add outcome/ })).toHaveCount(0);
      expect(await fontSizes(page)).toEqual(["12px", "14px", "16px"]);
      await shot("meeting");
      await detail.getByRole("button", { name: "Close", exact: true }).click();

      // The meeting card carries the open count. Notes lists each occurrence.
      await expect(page.getByRole("button", { name: /^Weekly review, / }).getByText("2 actions open")).toBeVisible();
      await page.getByRole("button", { name: /^Notes, / }).click();
      const notes = page.getByRole("dialog", { name: "Notes" });
      await expect(notes.getByRole("listitem").filter({ hasText: "Weekly review" })).toContainText("13 Oct");
      await shot("notes");
      await notes.getByRole("button", { name: "Close", exact: true }).click();

      // This week counts the step closed this week.
      await page.getByRole("button", { name: /min saved$/ }).click();
      const week = page.getByRole("dialog", { name: "This week" });
      await expect(week.getByText("Book the launch review room")).toBeVisible();
      await shot("week");

      expect(fixture.unexpectedRequests).toEqual([]);
      expect(fixture.errors).toEqual([]);
    });
  }
}
