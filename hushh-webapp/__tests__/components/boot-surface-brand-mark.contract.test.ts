import { readFileSync } from "node:fs";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

describe("boot surface brand mark", () => {
  it("hands off from the native splash with the canonical mark at the same size", () => {
    const source = readFileSync(
      join(process.cwd(), "components/app-ui/boot-surface.tsx"),
      "utf8",
    );
    const css = readFileSync(join(process.cwd(), "app/globals.css"), "utf8");
    const glyphRule = css.match(/\.boot-mark-glyph\s*\{([^}]*)\}/)?.[1] ?? "";

    // The mark comes from the stylesheet that blocks the first paint, never
    // from a request that the rings could be painted ahead of.
    const mark = readFileSync(join(process.cwd(), "app/boot-mark.css"), "utf8");
    const layout = readFileSync(join(process.cwd(), "app/layout.tsx"), "utf8");
    expect(mark).toMatch(/\.boot-mark-glyph \{\s*background: url\("data:image\/svg\+xml,/);
    expect(layout).toContain('import "./boot-mark.css"');
    expect(source).toContain('className="boot-mark-glyph"');
    expect(source).not.toContain("🤫");
    expect(glyphRule).toContain("inset: 0");
    expect(glyphRule).not.toContain("font-size");
    expect(glyphRule).not.toContain("translate");
  });
});
