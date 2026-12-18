import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

import { resolveTopShellGeometryStyle } from "@/components/app-ui/signed-in-shell-content-offset";

const styles = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");

const TOP_BAR_DIM = ".ambient-chrome-mask--top::after";
const CHAT_DIM = '[data-one-chat-split-section="true"] > .agent-chat-header::before';
const SHARED_SELECTOR = `${TOP_BAR_DIM},\n${CHAT_DIM} {`;

function rule(selector: string): string {
  // A standalone rule: at a line start (so `.dark X` never stands in for
  // `X`) and not the tail of a grouped selector list.
  const pattern = new RegExp(`[^,]\\n${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} \\{`);
  const start = styles.search(pattern);
  expect(start, `missing rule ${selector}`).toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf("\n}", start));
}

function sharedDim(): string {
  const start = styles.indexOf(SHARED_SELECTOR);
  expect(start, "app top bar and Agent Chat must share one top-dim definition").toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf("\n}", start));
}

type Stop = { strength: number; at: number };

/**
 * Stop position as a fraction of the feather past the chrome bottom:
 * `var(--top-veil-chrome-bottom)` is 0, `+ feather * k` is k, `+ feather` is 1.
 * Anything else (a percentage of the box, a fixed px) is not anchored to the
 * chrome and returns NaN, which fails the anchoring assertions.
 */
function featherOffset(position: string): number {
  const p = position.trim();
  if (p === "0px" || p === "0%") return -Infinity;
  if (p === "var(--top-veil-chrome-bottom)") return 0;
  const scaled = p.match(/^calc\(var\(--top-veil-chrome-bottom\) \+ var\(--top-veil-feather\) \* ([\d.]+)\)$/);
  if (scaled) return Number(scaled[1]);
  if (p === "calc(var(--top-veil-chrome-bottom) + var(--top-veil-feather))") return 1;
  return Number.NaN;
}

/** Color stops of one gradient layer, one per line as the stylesheet writes them. */
function stopLines(block: string, marker: string): string[] {
  const layer = block.split("linear-gradient(").slice(1).find((g) => g.includes(marker));
  expect(layer, `missing gradient layer ${marker}`).toBeDefined();
  return layer!
    .split("\n")
    .map((line) => line.trim().replace(/,$/, ""))
    .filter((line) => line && line !== "to bottom" && !/^\)+;?$/.test(line));
}

function dimStops(block: string): Stop[] {
  return stopLines(block, "rgb(0 0 0 /").map((line) => {
    const scaled = line.match(/^rgb\(0 0 0 \/ calc\(var\(--top-chrome-dim\) \* ([\d.]+)\)\) (.+)$/);
    if (scaled) return { strength: Number(scaled[1]), at: featherOffset(scaled[2]) };
    const full = line.match(/^rgb\(0 0 0 \/ var\(--top-chrome-dim\)\) (.+)$/);
    if (full) return { strength: 1, at: featherOffset(full[1]) };
    const clear = line.match(/^rgb\(0 0 0 \/ 0\) (.+)$/);
    if (clear) return { strength: 0, at: featherOffset(clear[1]) };
    // Fractional box positions (the old 76% / 90% / 100%) land here.
    const other = line.match(/^rgb\(0 0 0 \/ calc\(var\(--top-chrome-dim\) \* ([\d.]+)\)\)|^rgb\(0 0 0 \/ var\(--top-chrome-dim\)\)/);
    return { strength: other?.[1] ? Number(other[1]) : 1, at: Number.NaN };
  });
}

function matteStops(block: string): Stop[] {
  return stopLines(block, "--top-veil-matte-color").map((line) => {
    const mixed = line.match(/^color-mix\(in srgb, var\(--top-veil-matte-color\) (\d+)%, transparent\) (.+)$/);
    if (mixed) return { strength: Number(mixed[1]) / 100, at: featherOffset(mixed[2]) };
    const full = line.match(/^var\(--top-veil-matte-color\) (.+)$/);
    if (full) return { strength: 1, at: featherOffset(full[1]) };
    const clear = line.match(/^transparent (.+)$/);
    if (clear) return { strength: 0, at: featherOffset(clear[1]) };
    return { strength: Number.NaN, at: Number.NaN };
  });
}

function expectEasedTail(stops: Stop[], layer: string) {
  // Full strength holds down to the chrome bottom, never a percentage of the box.
  const hold = stops.find((s) => s.at === 0);
  expect(hold?.strength, `${layer}: full strength must reach the chrome bottom`).toBe(1);
  const tail = stops.filter((s) => !(s.at < 0));
  expect(tail.every((s) => Number.isFinite(s.at)), `${layer}: every tail stop is anchored to the chrome bottom`).toBe(true);
  // At least 8 eased steps after the chrome bottom, ending fully clear at the feather.
  expect(tail.length, `${layer}: tail stops`).toBeGreaterThanOrEqual(9);
  expect(tail.at(-1)).toEqual({ strength: 0, at: 1 });
  for (let i = 1; i < tail.length; i += 1) {
    const drop = tail[i - 1].strength - tail[i].strength;
    const span = tail[i].at - tail[i - 1].at;
    expect(drop, `${layer}: the tail never brightens`).toBeGreaterThanOrEqual(0);
    // No step drops more than 20% of full strength, and none within less than
    // an eighth of the feather (>= 4px at the 32px minimum feather).
    expect(drop, `${layer}: step ${i} drops ${drop}`).toBeLessThanOrEqual(0.2);
    expect(span, `${layer}: step ${i} spans ${span} of the feather`).toBeGreaterThanOrEqual(0.125 - 1e-9);
  }
  // Eased, not linear: the first and last steps are gentler than the steepest.
  const drops = tail.slice(1).map((s, i) => tail[i].strength - s.strength);
  expect(drops[0]).toBeLessThan(Math.max(...drops));
  expect(drops.at(-1)!).toBeLessThan(Math.max(...drops));
}

describe("Top dim over scrolled content (app top bar and Agent Chat)", () => {
  it("is one definition shared by the app top bar and Agent Chat", () => {
    expect(sharedDim()).toContain("background:");
    // Neither surface restates the gradient on its own.
    for (const selector of [TOP_BAR_DIM, CHAT_DIM]) {
      expect(rule(selector)).not.toContain("background:");
    }
    expect(styles).not.toContain("--chat-header-dim");
    expect(styles).not.toContain("--chat-header-matte");
  });

  it("holds the approved matte dim under the chrome, with no solid band, blur or mask", () => {
    const shared = sharedDim();
    expect(styles).toContain("--top-veil-dim: 0.16;");
    expect(styles).toContain("--top-veil-dim-dark: 0.38;");
    expect(styles).toContain("--top-veil-matte: 50%;");
    expect(styles).toContain("--top-veil-matte-dark: 40%;");
    expect(styles).not.toContain("--top-veil-blur");
    expect(shared).not.toContain("backdrop-filter");
    expect(shared).not.toContain("mask-image");
    expect(shared).toContain("opacity: var(--infinity-shell-top-edge, 0);");
    expect(shared).toContain("transition: opacity 180ms");
    expect(rule(`.dark ${TOP_BAR_DIM},\n.dark ${CHAT_DIM}`)).toContain(
      "--top-chrome-dim: var(--top-veil-dim-dark, 0.38);",
    );
  });

  it("eases out over a feather past the chrome bottom instead of a flat-then-cliff edge", () => {
    const shared = sharedDim();
    expectEasedTail(dimStops(shared), "dim");
    expectEasedTail(matteStops(shared), "matte");
  });

  it("sizes the feather from the chrome, 32 to 40px", () => {
    const shared = sharedDim();
    expect(shared).toContain("height: calc(var(--top-veil-chrome-bottom) + var(--top-veil-feather));");
    expect(shared).toMatch(
      /--top-veil-feather: clamp\(\s*var\(--top-veil-feather-min, 32px\),\s*calc\(var\(--top-veil-chrome-bottom\) \* 0\.35\),\s*var\(--top-veil-feather-max, 40px\)\s*\);/,
    );
    expect(styles).toContain("--top-veil-feather-min: 32px;");
    expect(styles).toContain("--top-veil-feather-max: 40px;");
  });

  it("ends the app top bar dim at the measured chrome bottom, route extensions included", () => {
    const topBar = rule(TOP_BAR_DIM);
    expect(topBar).toContain("var(--top-shell-mask-solid-height) + var(--top-chrome-collapse-px, 0px)");
    // Collapse lifts the veil with a transform; it never resizes it.
    expect(topBar).toContain("--top-veil-lift: var(--top-chrome-collapse-px, 0px);");
    expect(sharedDim()).toContain("transform: translate3d(0, calc(var(--top-veil-lift, 0px) * -1), 0);");
    // The solid edge includes the measured tabs/search extension at every scope.
    const shell = resolveTopShellGeometryStyle({ hasTabs: false }) as Record<string, string>;
    expect(shell["--top-shell-mask-solid-height"]).toContain("var(--top-shell-extension-h, 0px)");
    expect(
      styles.match(
        /--top-shell-mask-solid-height: calc\(\s*var\(--top-shell-reserved-height\) \+ var\(--top-shell-extension-h, 0px\)/g,
      )?.length,
    ).toBeGreaterThanOrEqual(2);
  });

  it("ends the One portrait dim at the compacted identity pill, from the shared lift tokens", () => {
    expect(rule(CHAT_DIM)).toContain(
      "var(--agent-chat-header-safe-top, 0px) + var(--one-chat-top-bar-height, 56px)",
    );
    const centered = rule(
      '[data-one-chat-split-section="true"] > .agent-chat-header[data-one-centered-header="true"]::before',
    );
    expect(centered).toContain("var(--one-header-pill-top, 0px) - var(--one-header-pill-lift, 0px)");
    expect(centered).toContain("var(--one-header-pill-height, 0px) * var(--one-header-pill-compact-scale, 1)");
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
