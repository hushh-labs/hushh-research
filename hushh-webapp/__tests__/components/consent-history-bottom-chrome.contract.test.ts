import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * QA C12 + Wave 56 visual verification: on grouped Consent lists (such as
 * History with Today, This week, and Earlier cards), a sticky pager floats
 * directly on top of the Earlier section row above the floating bottom dock.
 *
 * The pager instead sits in normal document flow after all list section cards,
 * matching the grouped card surface so it never overlaps any row at any scroll
 * position. The page scroll root reserves the measured bottom chrome
 * (`--app-scroll-bottom-pad`) and `.app-page-shell` adds the reading gap, so
 * the pager and trailing actions clear the floating bottom dock cleanly at the
 * end of the list without per-screen bar geometry.
 */
const root = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");

const consent = read("components/consent/consent-center-page.tsx");
const listSection = consent.slice(
  consent.indexOf("function ConsentSurfaceListSection("),
  consent.indexOf("export function ConsentCenterPage("),
);

function classNameOf(source: string, marker: string): string {
  const start = source.indexOf(marker);
  if (start < 0) throw new Error(`${marker} not found`);
  const match = source.slice(start).match(/className="([^"]+)"/);
  if (!match) throw new Error(`no className after ${marker}`);
  return match[1];
}

describe("Consent list pagination clears rows and bottom chrome (C12)", () => {
  it("renders the pager in normal flow as a grouped card so it never overlaps list rows", () => {
    const pager = classNameOf(listSection, 'data-consent-pagination="flow"').split(/\s+/);
    expect(pager).not.toContain("sticky");
    expect(pager).not.toContain("fixed");
    expect(pager).toContain("bg-[color:var(--app-card-surface-default-solid)]");
    expect(listSection).toContain('data-ui-role="grouped-card"');
    expect(listSection).toContain("shouldRenderPaginatedListFooter(pagination)");
    // No per-screen bar geometry: the scroll root owns bottom chrome clearance.
    expect(pager.join(" ")).not.toMatch(/bottom-\[\d|bottom-\d|safe-area|--app-bottom-shell-height/);
  });

  it("keeps the pager after the list rows and outside every SettingsGroup card", () => {
    const rowsEnd = listSection.indexOf('data-consent-list-rows="true"');
    const pager = listSection.indexOf('data-consent-pagination="flow"');
    expect(rowsEnd).toBeGreaterThan(-1);
    expect(pager).toBeGreaterThan(rowsEnd);
    expect(listSection.slice(pager)).toContain("<PaginatedListFooter");
    expect(listSection.slice(pager)).toContain('className="border-t-0"');
  });

  it("leaves the page as the only scroller, so neither a card nor the list traps scrolling", () => {
    // A list that scrolls itself traps the swipe and the scroll that start on it.
    expect(listSection).not.toMatch(/overflow-y-(?:auto|scroll)|overscroll-contain/);
    const pager = listSection.indexOf('data-consent-pagination="flow"');
    expect(listSection.lastIndexOf("</SettingsGroup>", pager)).toBeGreaterThan(-1);
    expect(listSection.slice(pager)).not.toContain("</SettingsGroup>");
    const managerStart = consent.indexOf('data-testid="consent-manager-list"');
    const manager = consent.slice(managerStart, consent.indexOf("</section>", managerStart));
    expect(manager).toContain('viewportMinHeight="fill"');
    expect(manager.slice(0, manager.indexOf("<SwipeViews"))).not.toContain("<SettingsGroup");
  });

  it("reserves bottom chrome clearance on the page scroll root so the normal-flow pager clears the dock", () => {
    const providers = read("app/providers.tsx");
    expect(providers).toContain('"--app-scroll-bottom-pad":');
    expect(providers).toMatch(/pb-\[var\(--app-scroll-bottom-pad,var\(--app-bottom-content-clearance\)\)\]/);
  });
});
