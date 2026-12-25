import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const CALENDAR_SWITCHER_CSS = path.resolve(
  process.cwd(),
  "components/calendar/calendar-account-switcher.module.css",
);

describe("mobile top-bar account switcher clearance contract", () => {
  it("caps the Calendar account chip width on narrow viewports so it never overlaps the Calendar breadcrumb", () => {
    const css = readFileSync(CALENDAR_SWITCHER_CSS, "utf8");
    expect(css).toMatch(
      /@media \(max-width: 620px\)[\s\S]*\.pill\.pill\[data-testid="calendar-account-chip"\][\s\S]*max-width:\s*min\(172px,\s*calc\(100vw - 224px\)\)/,
    );
  });
});
