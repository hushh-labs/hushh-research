import { readFile } from "node:fs/promises";
import { Children, isValidElement } from "react";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("next/font/google", () => ({
  Geist: () => ({ variable: "geist-sans" }),
  Geist_Mono: () => ({ variable: "geist-mono" }),
  Inter: () => ({ variable: "inter" }),
}));

vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "x-nonce": "test-csp-nonce" }),
}));

import { metadata } from "@/app/layout";
import { metadata as inviteMetadata } from "@/app/r/[slug]/page";

function scriptIn(tree: unknown, id: string): Record<string, unknown> | undefined {
  if (!isValidElement<Record<string, unknown>>(tree)) return undefined;
  if (tree.props.id === id) return tree.props;
  for (const child of Children.toArray(tree.props.children as React.ReactNode)) {
    const found = scriptIn(child, id);
    if (found) return found;
  }
  return undefined;
}

describe("root layout metadata", () => {
  afterEach(() => { vi.unstubAllEnvs(); });
  it.each([
    ["local", "development", "[LOCAL]"],
    ["dev", "uat", "[DEV]"],
    ["", "development", "[DEV]"],
    ["uat", "uat", "[UAT]"],
    ["prod", "production", ""],
    ["", "production", ""],
  ])("sets the tab title for profile %j and app %j", async (profile, app, prefix) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("APP_RUNTIME_PROFILE", profile);
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", app);
    vi.resetModules();
    const { metadata: root } = await import("@/app/layout");
    expect(root.title).toEqual(prefix
      ? { default: `${prefix} hussh One`, template: `${prefix} %s` }
      : "hussh One");
    expect(root.metadataBase?.toString()).toBe("https://one.hussh.si/");
    expect(root.openGraph?.title).toBe("hussh One");
    expect(root.twitter?.title).toBe("hussh One");
    expect(root.robots).toBeUndefined();
  });

  it("publishes OpenGraph and Twitter image metadata", () => {
    expect(metadata.openGraph?.siteName).toBe("hussh One");
    expect(metadata.openGraph?.url).toBe("https://one.hussh.si");
    expect(metadata.twitter?.card).toBe("summary_large_image");
  });

  it.each([
    ["hussh One", metadata],
    ["You're invited to hussh One", inviteMetadata],
  ] as const)("shares one brand and an aspect-correct card for %s", async (title, page) => {
    const image = { url: "/brand/share-card.png", width: 1200, height: 630, alt: "hussh One" };

    expect(page.description).toContain("private personal agent");
    const copy = { title, description: page.description, images: [image] };
    expect(page.openGraph).toMatchObject({ ...copy, siteName: "hussh One" });
    expect(page.twitter).toMatchObject({ ...copy, card: "summary_large_image" });
    const file = await sharp(await readFile(`public${image.url}`)).metadata();
    expect([file.width, file.height]).toEqual([image.width, image.height]);
  });

  it("keeps invite metadata independent of the sender and referral URL", () => {
    expect(inviteMetadata.title).toBe("You're invited to hussh One");
    expect(inviteMetadata.openGraph?.url).toBeUndefined();
    expect(inviteMetadata.description).not.toBe(metadata.description);
  });

  it.each(["G-H1KGXGZTCF", ""])("configures protected defaults before loaders with measurement ID '%s'", async (measurementId) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("CAPACITOR_BUILD", "false");
    vi.stubEnv("NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID", measurementId);
    vi.stubEnv("NEXT_PUBLIC_GTM_ID", "GTM-ABC1234");
    vi.resetModules();
    const { default: RootLayout } = await import("@/app/layout");
    const tree = await RootLayout({ children: null });
    const base = scriptIn(tree, "ga-base");
    expect(scriptIn(tree, "page-marks")?.nonce).toBe("test-csp-nonce");
    expect(base?.nonce).toBe("test-csp-nonce");
    expect(base?.strategy).toBe("beforeInteractive");
    expect(scriptIn(tree, measurementId ? "ga-loader" : "gtm-base")?.strategy).toBe("afterInteractive");
    const gtag = vi.fn();
    const location = "https://one.hussh.si/one/documents/open?ref=synthetic-ref#private";
    const html = (base?.dangerouslySetInnerHTML as { __html: string }).__html;
    new Function("window", "document", html)({ location: { href: location }, gtag }, { referrer: location });
    expect(gtag).toHaveBeenCalledWith("set", {
      page_location: "https://one.hussh.si/one/documents/open",
      page_referrer: "https://one.hussh.si/one/documents/open",
    });
    if (measurementId) expect(gtag).toHaveBeenCalledWith("config", measurementId, {
      send_page_view: false,
      page_location: "https://one.hussh.si/one/documents/open",
      page_referrer: "https://one.hussh.si/one/documents/open",
    });
    else expect(gtag.mock.calls.some(([command]) => command === "config")).toBe(false);
    if (!measurementId) expect(scriptIn(tree, "ga-loader")).toBeUndefined();
    expect(JSON.stringify(gtag.mock.calls)).not.toContain("synthetic-ref");
  });
});
