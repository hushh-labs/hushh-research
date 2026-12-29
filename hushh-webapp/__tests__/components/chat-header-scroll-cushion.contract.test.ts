import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveTopShellGeometryStyle } from "@/components/app-ui/signed-in-shell-content-offset";

const styles = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");

const TOP_BAR = ".ambient-chrome-mask--top::after";
const CHAT = '[data-one-chat-split-section="true"] > .agent-chat-header::before';
const BOTTOM = ".ambient-chrome-mask.ambient-chrome-mask--bottom::after";
const COMPOSER = '[data-one-chat-split-section="true"] [data-agent-chat-composer-form="embedded"]::before';
const SHARED_SELECTOR = `${TOP_BAR},\n${CHAT},\n${BOTTOM},\n${COMPOSER} {`;

function rule(selector: string): string {
  // A standalone rule: at a line start (so `.dark X` never stands in for
  // `X`) and not the tail of a grouped selector list.
  const pattern = new RegExp(`[^,]\\n${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`);
  const start = styles.search(pattern);
  expect(start, `missing rule ${selector}`).toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf("\n}", start));
}

function shared(): string {
  const start = styles.indexOf(SHARED_SELECTOR);
  expect(start, "both edges must share one dissolve definition").toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf("\n}", start));
}

describe("Edge dissolve over scrolled content", () => {
  it("is one curve shared by both edges, in the page color with no tint, blur or mask", () => {
    const block = shared();
    const stops = [...block.matchAll(/var\(--edge-surface\)(?: (\d+)%, transparent\))? (\d+)%/g)].map((m) => [
      Number(m[2]),
      Number(m[1] ?? 100),
    ]);
    expect(stops).toEqual([[0, 100], [24, 88], [50, 52], [76, 14], [100, 0]]);
    expect(block).not.toMatch(/rgba?\(|backdrop-filter|mask-image/);
    expect(block).toContain("height: var(--edge-size);");
    expect(block).toContain("--edge-size: calc(var(--edge-chrome) + var(--edge-dissolve-feather));");
    for (const selector of [TOP_BAR, BOTTOM, COMPOSER]) expect(rule(selector)).not.toContain("background:");
    for (const old of ["--top-veil-dim", "--top-veil-matte", "--top-veil-feather", "--bottom-veil", "--top-chrome-dim", "--bottom-chrome-dim"]) {
      expect(styles).not.toContain(old);
    }
  });

  it("shows nothing at rest and moves with the bars by transform only", () => {
    expect(styles).toContain("opacity: var(--infinity-shell-top-edge, 0);\n  transition: opacity 180ms");
    expect(shared()).toContain("transform: scaleY(");
    expect(rule(BOTTOM)).toContain(
      "--edge-travel: calc(var(--bottom-chrome-progress, 0) * var(--bottom-nav-travel, 0px));",
    );
    expect(rule(COMPOSER)).toContain("opacity: var(--infinity-shell-bottom-edge, 0);");
  });

  it("never restyles a whole scroller while it scrolls near an edge", () => {
    for (const edge of ["top", "bottom"]) {
      expect(styles).toMatch(
        new RegExp(`@property --infinity-${edge}-edge \\{\\s*syntax: "<number>";\\s*inherits: false;`),
      );
    }
  });

  it("ends the app top bar dissolve at the measured chrome bottom, route extensions included", () => {
    const topBar = rule(TOP_BAR);
    expect(topBar).toContain("var(--top-shell-mask-solid-height) + var(--top-chrome-collapse-px, 0px)");
    expect(topBar).toContain("--edge-travel: var(--top-chrome-collapse-px, 0px);");
    // The solid edge includes the measured tabs/search extension at every scope.
    const shell = resolveTopShellGeometryStyle({ hasTabs: false }) as Record<string, string>;
    expect(shell["--top-shell-mask-solid-height"]).toContain("var(--top-shell-extension-h, 0px)");
    expect(
      styles.match(
        /--top-shell-mask-solid-height: calc\(\s*var\(--top-shell-reserved-height\) \+ var\(--top-shell-extension-h, 0px\)/g,
      )?.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("follows the moving pill without restating the shared dissolve", () => {
    expect(rule(CHAT)).toContain(
      "var(--agent-chat-header-safe-top, 0px) + var(--one-chat-top-bar-height, 56px)",
    );
    const centered = rule(
      '[data-one-chat-split-section="true"] > .agent-chat-header[data-one-centered-header="true"]::before',
    );
    expect(centered).toContain("var(--one-header-pill-top, 0px) - var(--one-header-pill-lift, 0px) * var(--one-header-compact, 0)");
    expect(centered).toContain(
      "var(--one-header-pill-height, 0px) * (1 - (1 - var(--one-header-pill-compact-scale, 1)) * var(--one-header-compact, 0))",
    );
    // Only the depth is Chat's own. The fade is the one every other screen uses.
    for (const own of ["background:", "--edge-size", "--edge-surface"]) {
      expect(centered).not.toContain(own);
    }
    // The compaction transform reads the same tokens, so the two cannot drift.
    expect(styles).toContain(
      "transform: translate3d(0, calc(var(--one-header-pill-lift) * -1 * var(--one-header-compact, 0)), 0)",
    );
    expect(styles).not.toContain("calc(-70px * var(--one-header-compact, 0))");
    expect(styles).not.toContain("calc(-26px * var(--one-header-compact, 0))");
  });

  it("keeps scrolled content fully visible at the top edge", () => {
    for (let n = 0; n <= 4; n += 1) expect(styles).toContain(`--infinity-top-cut-${n}: 0;`);
  });

  it("keeps the first message clear of the header", () => {
    expect(styles).toContain(
      "padding-top: calc(var(--one-chat-top-bar-height, 56px) + var(--agent-chat-header-safe-top, 0px) + 20px);",
    );
  });
});
