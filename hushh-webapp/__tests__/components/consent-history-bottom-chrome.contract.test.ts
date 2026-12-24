import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

/**
 * QA C12 (consent report, 18 Dec): on Consent History the bottom rows sat
 * behind the Talk to One bar and the navigation, and "Page 1 of 2" was hidden
 * below the fold.
 *
 * The page scroll root already reserves the measured bottom chrome
 * (`--app-scroll-bottom-pad`), so the last row clears it at the end of the
 * list. What was missing is the pager: it sat after every row, reachable only
 * at the very end. It now sticks above the bottom chrome while the list is on
 * screen, using the one shared sticky inset
 * (`--app-sticky-bottom-offset` = the chrome the scroll root does not already
 * reserve). A browser honours a scroller's padding for sticky offsets, so the
 * pager needs no bar geometry of its own.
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

describe("Consent list pagination clears the bottom chrome (C12)", () => {
  it("pins every pane's pager above the Talk to One bar with the shared sticky inset", () => {
    const pager = classNameOf(listSection, 'data-consent-pagination="sticky"').split(/\s+/);
    expect(pager).toContain("sticky");
    expect(pager).toContain("bottom-[var(--app-sticky-bottom-offset,0px)]");
    // Opaque, so rows scrolling underneath never show through the pager.
    expect(pager).toContain("bg-[color:var(--app-card-surface-default-solid)]");
    expect(pager).toContain("z-10");
    // No per-screen bar geometry: the inset is the shell's, not a literal.
    expect(pager.join(" ")).not.toMatch(/bottom-\[\d|bottom-\d|safe-area|--app-bottom-shell-height/);
  });

  it("keeps the pager the list's last child, after the rows it pages", () => {
    const rowsEnd = listSection.indexOf('data-consent-list-scroll="true"');
    const pager = listSection.indexOf('data-consent-pagination="sticky"');
    expect(rowsEnd).toBeGreaterThan(-1);
    expect(pager).toBeGreaterThan(rowsEnd);
    expect(listSection.slice(pager)).toContain("<PaginatedListFooter");
  });

  it("clips the manager card instead of hiding overflow, so the card is not the pager's scroll container", () => {
    const managerStart = consent.indexOf('<section data-testid="consent-manager-list">');
    const manager = consent.slice(managerStart, managerStart + 800);
    const shell = manager.match(/shellClassName="([^"]+)"/)?.[1] ?? "";
    expect(shell.split(/\s+/)).toContain("supports-[overflow:clip]:overflow-clip");
    // The shared group shell still rounds and clips by default.
    expect(read("components/app-ui/settings-ui.tsx")).toContain(
      '"relative isolate overflow-hidden rounded-[var(--settings-group-radius)]"',
    );
  });

  it("resolves the sticky inset from the same chrome the scroll root reserves", () => {
    const providers = read("app/providers.tsx");
    expect(providers).toContain('"--app-sticky-bottom-offset":');
    expect(providers).toContain(
      '"max(0px, calc(var(--bottom-chrome-stack-height) - var(--app-scroll-bottom-pad)))"',
    );
    expect(providers).toMatch(/pb-\[var\(--app-scroll-bottom-pad,var\(--app-bottom-content-clearance\)\)\]/);
  });
});
