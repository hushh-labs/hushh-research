import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

import { resolveTopShellBreadcrumb } from "@/lib/navigation/top-shell-breadcrumbs";
import { ROUTES } from "@/lib/navigation/routes";

/**
 * The Calendar tab strip lives in the fixed top bar and the Schedule cards live in the page.
 * Both take their measure from a width token, so they only line up while the two agree.
 * "profile" gave the top bar the reading measure, then 54rem (864px), against the page's 55rem agent
 * measure (880px): the strip and header sat 16px narrower than the hero card.
 */
describe("Calendar top bar measure", () => {
  it("uses the same width token as the Calendar page shell", () => {
    const board = fs.readFileSync(path.join(process.cwd(), "components/calendar/calendar-account-board.tsx"), "utf8");
    const pageWidth = /<AppPageShell[^>]*\bwidth="(\w+)"/.exec(board)?.[1];
    expect(pageWidth).toBe("agent");
    expect(resolveTopShellBreadcrumb(ROUTES.CALENDAR)?.width).toBe(pageWidth);
  });
});
