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

  it("paints the chat's own opaque base through the safe area and header row", () => {
    expect(cushion).toMatch(
      /var\(--one-chat-canvas, var\(--app-layout-surface\)\)\s+max\(var\(--agent-chat-header-safe-top, 0px\), calc\(100% - var\(--one-chat-top-fade-span, 44px\)\)\)/,
    );
    expect(cushion).toContain("transparent 100%");
  });

  it("is not a see-through dim that lets messages show behind the header", () => {
    expect(cushion).not.toMatch(/rgb\(0 0 0/);
    expect(styles).not.toContain("--chat-header-dim");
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
