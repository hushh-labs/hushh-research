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
    // Plain, tabbed, and native shells keep AmbientChromeMask as a zero-paint
    // status-bar contrast sentinel (background-image: none; backdrop-filter: none)
    // while [data-infinity-scroll-stage="route"], [data-one-transcript-viewport="true"],
    // and [data-infinity-scroll-self="true"] dissolve scrolled content directly
    // to transparent at 0px and 100% via symmetric alpha mask-image.
    const topRuleStart = styles.indexOf(".ambient-chrome-mask--top {");
    const topRule = styles.slice(
      topRuleStart,
      styles.indexOf("}", topRuleStart),
    );
    expect(topRule).toContain("--ambient-chrome-top-solid-height");
    expect(topRule).toContain("--ambient-chrome-top-fade-start");
    expect(topRule).toContain("--ambient-chrome-top-fade-span");
    expect(topRule).toContain("background-image: none;");
    expect(topRule).toContain("backdrop-filter: none;");
    expect(topRule).toContain("mask-image: none;");
    expect(topRule).not.toContain("#000 44%");
    expect(styles).not.toContain(".ambient-chrome-mask.ambient-chrome-mask--top {");
    expect(styles).not.toContain(
      'html[data-top-shell-has-extension="true"] .ambient-chrome-mask.ambient-chrome-mask--top',
    );
    expect(styles).toContain("html.native-android .ambient-chrome-mask--top {");
    expect(styles).toContain(
      '[data-one-chat-split-section="true"] > .agent-chat-header::before',
    );
    expect(styles).not.toContain(
      '.agent-chat-header[data-one-centered-header="true"]::after',
    );
    expect(styles).toContain("--one-chat-top-fade-skirt: 22px;");
    expect(styles).toContain("--one-chat-top-fade-span: 44px;");
    expect(styles).toContain('[data-infinity-scroll-stage="route"][data-infinity-scroll-active="true"]');
    expect(styles).toContain('[data-one-transcript-viewport="true"][data-infinity-scroll-active="true"]');
    expect(styles).toContain('[data-infinity-scroll-self="true"][data-infinity-scroll-active="true"]');
    expect(styles).toContain("--infinity-mask-top-edge: var(--infinity-top-edge, 0);");
    expect(styles).toContain("rgba(0, 0, 0, calc(1 - var(--infinity-mask-top-edge))) 0px");
    expect(styles).toContain('--infinity-mask-top-edge: 0;');
    expect(styles).toContain("rgba(0, 0, 0, calc(1 - var(--infinity-bottom-edge, 0))) 100%");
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
    expect(tabbed["--top-fade-active"]).toBe("22px");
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
    expect(styles).toContain("--ambient-chrome-dissolve-span: 44px");
    expect(styles).toContain("--ambient-chrome-bottom-fade-start:");
    expect(styles).toContain("var(--ambient-chrome-bottom-fade-span)");
    expect(styles).toContain("--infinity-bottom-span:");
    expect(styles).toContain(
      "html.native-android .ambient-chrome-mask.ambient-chrome-mask--bottom",
    );
    expect(styles).not.toContain(
      "html.native-ios .ambient-chrome-mask.ambient-chrome-mask--bottom",
    );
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
    // A route that changes the base below :root must restate the surface too:
    // an inherited custom property keeps the value it resolved to on :root.
    const calendarBase = styles.match(
      /html:not\(\.dark\) \[data-app-shell-root="true"\]:has\(\[data-calendar-account-board\]\) \{([^}]*)\}/,
    )?.[1];
    expect(calendarBase).toContain("--app-grouped-background:");
    expect(calendarBase).toContain("--app-layout-surface: var(--app-grouped-background);");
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
