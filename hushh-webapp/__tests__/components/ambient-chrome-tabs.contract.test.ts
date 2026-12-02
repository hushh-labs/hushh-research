import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { resolveTopShellGeometryStyle } from "@/components/app-ui/signed-in-shell-content-offset";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function read(relativePath: string) {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

describe("tabbed ambient chrome contract", () => {
  it("uses one resolved top-edge mask for tabbed and plain shells", () => {
    const topShell = read("components/app-ui/top-app-bar.tsx");
    const styles = read("app/globals.css");
    const providers = read("app/providers.tsx");

    expect(topShell).toContain("ambient-chrome-mask--top-with-tabs");
    expect(topShell).toContain('"var(--top-shell-mask-visible-height)"');
    expect(styles).toContain(".ambient-chrome-mask--top-with-tabs");
    expect(styles).toContain(".ambient-chrome-mask--top {");
    expect(styles).toContain("--top-shell-live-height");
    expect(styles).toContain("--top-shell-mask-tabs-gap");
    expect(styles).toContain("--top-shell-mask-solid-height");
    expect(styles).toContain("--top-shell-mask-visible-height");
    expect(styles).toContain("--ambient-chrome-top-solid-height");
    expect(styles).toContain("var(--top-chrome-collapse-px, 0px)");
    // The top edge stays 100% opaque across the entire interactive bar
    // (--ambient-chrome-top-fade-start derived from --ambient-chrome-top-solid-height)
    // so scrolled headings never bleed through on web, iOS WKWebView, or
    // blur-free Android WebView while [data-app-scroll-root="true"] stays
    // unmasked, then feathers softly along the raised-cosine curve below the bar.
    const topRuleStart = styles.indexOf(".ambient-chrome-mask--top {");
    const topRule = styles.slice(
      topRuleStart,
      styles.indexOf("}", topRuleStart),
    );
    expect(topRule).toContain("--ambient-chrome-top-solid-height");
    expect(topRule).toContain("--ambient-chrome-top-fade-start");
    expect(topRule).toContain("--ambient-chrome-top-fade-span");
    expect(topRule).toContain("backdrop-filter: blur(20px) saturate(180%)");
    expect(topRule).toContain("#000 var(--ambient-chrome-top-fade-start)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.97)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.88)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.71)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.5)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.28)");
    expect(topRule).toContain("rgba(0, 0, 0, 0.1)");
    expect(topRule).toContain(
      "color-mix(in srgb, var(--ambient-chrome-bg) var(--ambient-chrome-wash), transparent)",
    );
    expect(topRule).not.toContain("#000 0%,");
    expect(topRule).not.toContain(
      "color-mix(in srgb, var(--ambient-chrome-bg) 50%, transparent) 52%",
    );
    const uncommentedStyles = styles.replace(/\/\*[\s\S]*?\*\//g, "");
    expect(uncommentedStyles).not.toMatch(
      /\[data-app-scroll-root="true"\][^{]*\{[^}]*mask-image/,
    );
    expect(styles).toContain(
      "--ambient-chrome-wash: var(--ambient-chrome-fade-solid)",
    );
    expect(styles).toContain("var(--top-fade-active)");
    expect(providers).toContain('"--top-ambient-tab-tail-midpoint": "8px"');
    expect(styles).not.toContain(
      "calc(var(--top-shell-reserved-height) + 50px)",
    );

    // The derived geometry moved out of this file into one exported function
    // so the layout contract can build the same shell (safe-changes R22).
    // Assert the resolved values rather than the source text: a grep for a
    // literal line breaks on any refactor while proving nothing about output.
    expect(providers).toContain("resolveTopShellGeometryStyle({");

    const plain = resolveTopShellGeometryStyle({ hasTabs: false });
    const tabbed = resolveTopShellGeometryStyle({ hasTabs: true });

    expect(plain["--top-fade-active"]).toBe("22px");
    expect(tabbed["--top-fade-active"]).toBe("20px");
    expect(plain["--top-tabs-total"]).toBe("0px");
    expect(tabbed["--top-tabs-total"]).toBe(
      "calc(var(--top-tabs-h) + var(--top-tabs-gap))",
    );
    for (const token of [
      "--top-shell-reserved-height",
      "--top-shell-visual-height",
      "--top-shell-live-height",
      "--top-shell-mask-tabs-gap",
      "--top-shell-mask-visible-height",
    ]) {
      expect(plain[token], `${token} must be declared at route-shell scope`)
        .toBeTruthy();
    }
  });

  it("keeps the Consent bounded manager clear of the tab-mask tail", () => {
    const routeLayout = JSON.parse(
      read("lib/navigation/app-route-layout.contract.json"),
    ) as Array<{ route?: string; pageTopLocalOffset?: string }>;
    const consentRoute = routeLayout.find(
      (entry) => entry.route === "/one/consent",
    );

    expect(consentRoute?.pageTopLocalOffset).toBe("16px");
  });

  it("samples past the content-facing mask edge instead of sampling chrome", () => {
    const ambient = read("lib/morphy-ux/ambient-chrome.ts");

    expect(ambient).toContain(
      'const contentEdge = edge === "top" ? rect.bottom : rect.top',
    );
    expect(ambient).toContain("sampleSurfaceAcrossMask");
    expect(ambient).toContain("AMBIENT_SAMPLE_COLUMNS");
    expect(ambient).toContain("AMBIENT_CHROME_FULL_BLEED_ATTR");
    expect(ambient).toContain(
      'observer.observe(root, { attributes: true, attributeFilter: ["class"] });',
    );
  });

  it("keeps the bottom feather tokens while leaving the bottom navigation unmasked", () => {
    const styles = read("app/globals.css");
    const mask = read("components/app-ui/ambient-chrome-mask.tsx");

    expect(mask).toContain('"ambient-chrome-mask"');
    expect(styles).toContain("--ambient-chrome-mask-blur");
    expect(styles).toContain("--app-shared-chrome-mask-blur");
    expect(styles).toContain("--ambient-chrome-backdrop-filter");
    expect(styles).toContain(
      "backdrop-filter: var(--ambient-chrome-backdrop-filter)",
    );
    expect(styles).toContain("--ambient-chrome-fade-solid: 100%");
    expect(styles).toContain("--ambient-chrome-fade-dense: 91%");
    expect(styles).toContain("--ambient-chrome-fade-mid: 72%");
    expect(styles).toContain("--ambient-chrome-fade-soft: 38%");
    expect(styles).toContain("--ambient-chrome-fade-trace: 12%");
    expect(styles).toContain("var(--ambient-chrome-fade-mask-mid)");
    expect(styles).toContain("var(--ambient-chrome-fade-mask-soft)");
    expect(styles).toContain("var(--ambient-chrome-fade-mask-trace)");
    expect(read("components/app-ui/app-bottom-shell.tsx")).not.toContain("<AmbientChromeMask");
  });

  it("drives top-shell collapse directly from the shared scroll progress", () => {
    const topShell = read("components/app-ui/top-app-bar.tsx");

    expect(topShell).toContain("--top-chrome-collapse-px");
    expect(topShell).toContain("--top-chrome-progress");
    expect(topShell).not.toContain(
      "transition-[max-height,opacity,transform,padding]",
    );
    expect(topShell).not.toContain("transition-[height,padding]");
  });

  it("keeps neutral theme foreground authoritative for text and icons", () => {
    const styles = read("app/globals.css");

    expect(styles).toContain(
      "[data-app-top-bar] .top-shell-ambient-ink .text-foreground",
    );
    expect(styles).toContain("color: currentColor;");
    expect(styles).toContain(
      "--ambient-chrome-material-bg: var(--app-layout-surface, var(--background))",
    );
    expect(styles).toContain("--ambient-chrome-material-fg: var(--foreground)");
    // The top chrome paints --app-layout-surface, so it must be the page's own
    // base in every theme. A dark-only 8% accent mix painted a visible band
    // (#1c1a18 over a #0e0e10 page with the gold accent, 2026-09-27).
    const layoutSurfaceDeclarations = [
      ...styles.matchAll(/--app-layout-surface:([^;]*);/g),
    ].map((match) => match[1].trim());
    expect(layoutSurfaceDeclarations.length).toBeGreaterThanOrEqual(2);
    for (const value of layoutSurfaceDeclarations) {
      expect(value).toBe("var(--app-grouped-background)");
    }
    expect(styles).not.toContain("color: var(--ambient-chrome-top-fg");
    expect(styles).not.toContain("ambient-chrome-bottom-base");
    expect(styles).not.toContain("--lucide-stroke-width");
  });

  it("keeps both chrome edges on the one live token contract", () => {
    const ambient = read("lib/morphy-ux/ambient-chrome.ts");

    expect(ambient).not.toContain("baseBackground");
    expect(ambient).not.toContain("writeBottomBase");
    expect(ambient).toContain('background: "--ambient-chrome-bottom-bg"');
    expect(ambient).toContain('foreground: "--ambient-chrome-bottom-fg"');
  });

  it("contracts the bottom navigation with the scroll-hidden slot", () => {
    const bottomShell = read("components/app-ui/app-bottom-shell.tsx");

    expect(bottomShell).toContain("var(--bottom-chrome-progress, 0)");
    expect(bottomShell).toContain("var(--bottom-nav-travel, 0px)");
    expect(bottomShell).not.toContain("<AmbientChromeMask");
  });
});
