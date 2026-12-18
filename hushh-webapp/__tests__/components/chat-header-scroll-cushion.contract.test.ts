import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const styles = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");

function rule(selector: string): string {
  const start = styles.indexOf(`${selector} {`);
  expect(start).toBeGreaterThan(-1);
  return styles.slice(start, styles.indexOf("\n}", start));
}

describe("Chat header over scrolled messages", () => {
  const cushion = rule('[data-one-chat-split-section="true"] > .agent-chat-header::before');

  it("keeps the status-bar band nearly solid so system icons never sit on moving text", () => {
    expect(cushion).toMatch(
      /color-mix\(in srgb, var\(--one-chat-canvas, var\(--app-layout-surface\)\) 88%, transparent\)\s+var\(--agent-chat-header-safe-top, 0px\)/,
    );
  });

  it("dims and blurs scrolled messages under the controls lightly, then ends below the bar", () => {
    expect(cushion).toContain("rgb(0 0 0 / var(--chat-header-dim)) 0%");
    expect(cushion).toContain("rgb(0 0 0 / 0) 100%");
    expect(cushion).toContain("backdrop-filter: blur(var(--top-veil-blur, 8px));");
    expect(styles).toContain("--top-veil-dim: 0.12;");
    expect(styles).toContain("--top-veil-dim-dark: 0.32;");
    expect(styles).toContain("--one-chat-top-fade-skirt: var(--top-veil-skirt, 12px);");
  });

  it("is invisible at rest and only appears once the transcript scrolls", () => {
    expect(cushion).toContain("opacity: var(--infinity-shell-top-edge, 0);");
  });

  it("keeps the first message clear of the header", () => {
    expect(styles).toContain(
      "padding-top: calc(var(--one-chat-top-bar-height, 56px) + var(--agent-chat-header-safe-top, 0px) + 20px);",
    );
  });
});
