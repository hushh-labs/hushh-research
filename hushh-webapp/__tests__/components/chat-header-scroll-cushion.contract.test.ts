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

  it("lets messages scroll to the screen edge under a matte dim, with no solid band or blur", () => {
    expect(cushion).toContain("var(--chat-header-matte)");
    expect(cushion).not.toContain("backdrop-filter");
    expect(cushion).not.toContain("mask-image");
    expect(cushion).toContain("rgb(0 0 0 / var(--chat-header-dim)) 0%");
    expect(cushion).toContain("rgb(0 0 0 / 0) 100%");
    expect(styles).toContain("--top-veil-dim: 0.16;");
    expect(styles).toContain("--top-veil-dim-dark: 0.38;");
    expect(styles).toContain("--one-chat-top-fade-skirt: var(--top-veil-skirt, 12px);");
    expect(styles).not.toContain("--top-veil-blur");
    expect(styles).toContain("--top-veil-matte: 50%;");
    expect(styles).toContain("--top-veil-matte-dark: 40%;");
  });

  it("keeps scrolled content fully visible at the top edge", () => {
    for (let n = 0; n <= 4; n += 1) expect(styles).toContain(`--infinity-top-cut-${n}: 0;`);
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
