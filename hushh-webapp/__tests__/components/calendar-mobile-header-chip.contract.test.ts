import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const MAIL_BRIEF_CSS = path.resolve(
  process.cwd(),
  "components/gmail/mail-brief.module.css",
);
const CALENDAR_SWITCHER_CSS = path.resolve(
  process.cwd(),
  "components/calendar/calendar-account-switcher.module.css",
);

describe("mobile top-bar account switcher clearance contract", () => {
  it("clamps .accessory .chipEmail inside the <=620px media query so it cannot lose specificity to desktop 44vw", () => {
    const css = readFileSync(MAIL_BRIEF_CSS, "utf8");
    const mobileBlock = css.slice(css.indexOf("@media (max-width: 620px)"));
    expect(mobileBlock).toContain(".accessory { max-width: calc(100vw - 210px); }");
    expect(mobileBlock).toContain(".accessory .chipEmail");
    expect(mobileBlock).toContain("calc(100vw - 252px)");
  });

  it("caps the Calendar account chip width on narrow viewports so it never overlaps the Calendar breadcrumb", () => {
    const css = readFileSync(CALENDAR_SWITCHER_CSS, "utf8");
    expect(css).toMatch(
      /@media \(max-width: 620px\)[\s\S]*\.pill\.pill\[data-testid="calendar-account-chip"\][\s\S]*max-width:\s*min\(172px,\s*calc\(100vw - 224px\)\)/,
    );
  });
});
