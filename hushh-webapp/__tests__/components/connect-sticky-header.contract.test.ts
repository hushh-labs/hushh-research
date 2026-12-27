import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function read(relativePath: string) {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

/** The value of a `const NAME = "...";` class string, by name. */
function classNameConstant(source: string, name: string): string {
  const declared = source.indexOf(`const ${name} =`);
  if (declared < 0) throw new Error(`${name} is not declared`);
  const opens = source.indexOf('"', declared);
  const closes = source.indexOf('";', opens + 1);
  if (opens < 0 || closes < 0) {
    throw new Error(`${name} is not a single string constant`);
  }
  return source.slice(opens + 1, closes);
}

describe("connect sticky header contract", () => {
  const source = read("app/connect/page-client.tsx");

  it("attaches the unified Connect switcher and active search directly into the layout-level TopBarRouteExtension slot", () => {
    expect(source).toContain('<TopBarRouteExtension width="connect" className="pb-0">');
    expect(source).toContain('data-testid="connect-sticky-header"');
    expect(source).toContain('data-testid="connect-search-row"');
    expect(classNameConstant(source, "CONNECT_STICKY_HEADER_CLASSNAME")).not.toContain(
      "sticky ",
    );
    expect(classNameConstant(source, "CONNECT_STICKY_SEARCH_CLASSNAME")).not.toContain(
      "sticky ",
    );
  });

  it("measures the tab header rather than assuming a responsive height", () => {
    expect(source).toContain("--connect-sticky-header-height");
    expect(source).toContain("new ResizeObserver(publish)");
  });

  it("delegates the opaque top curtain to AppTopShell's edge-to-edge mask without translucent per-route hacks", () => {
    for (const name of [
      "CONNECT_STICKY_HEADER_CLASSNAME",
      "CONNECT_STICKY_SEARCH_CLASSNAME",
    ]) {
      expect(classNameConstant(source, name)).not.toMatch(/bg-background\//);
    }
    const hostSource = read("components/app-ui/top-bar-route-extension.tsx");
    expect(hostSource).toContain("--top-shell-extension-h");
    expect(hostSource).toContain("topShellHasExtension");
  });

  it("uses the tab surface itself as the fade-tail cover without a JS race", () => {
    expect(
      classNameConstant(source, "CONNECT_STICKY_HEADER_CLASSNAME"),
    ).not.toContain("before:");
    expect(source).not.toContain("stickyPinSentinelRef");
    expect(source).not.toContain('data-pinned="false"');
  });
});
