import { describe, expect, it } from "vitest";

import {
  resolveTopShellBreadcrumb,
  resolveTopShellTitleSlot,
} from "@/lib/navigation/top-shell-breadcrumbs";

describe("first-run /one/setup/cloud top shell breadcrumb suppression", () => {
  it("suppresses back arrow, trail items, and fallback scroll title during first-run setup", () => {
    const bare = resolveTopShellBreadcrumb("/one/setup/cloud");
    expect(bare).toMatchObject({
      hideBack: true,
      items: [],
      suppressFallbackTitle: true,
    });
    expect(resolveTopShellTitleSlot(bare, { label: "Cloud" })).toEqual({
      kind: "none",
    });

    const guardRedirect = resolveTopShellBreadcrumb(
      "/one/setup/cloud",
      new URLSearchParams("return_to=%2Fone"),
      { setupDismissed: false },
    );
    expect(guardRedirect).toMatchObject({
      hideBack: true,
      items: [],
      suppressFallbackTitle: true,
    });

    const fromSetupHub = resolveTopShellBreadcrumb(
      "/one/setup/cloud",
      new URLSearchParams("from=%2Fone%2Fsetup"),
    );
    expect(fromSetupHub).toMatchObject({
      hideBack: true,
      items: [],
      suppressFallbackTitle: true,
    });
  });

  it("preserves back button and Hosting breadcrumb trail when opened from Profile Hosting settings", () => {
    const fromProfileHosting = resolveTopShellBreadcrumb(
      "/one/setup/cloud",
      new URLSearchParams("from=%2Fone%2Fprofile%2Fhosting"),
      { setupDismissed: true },
    );
    expect(fromProfileHosting).toMatchObject({
      backHref: "/one/profile/hosting",
      hideBack: false,
      items: [
        { label: "Dashboard", href: "/one" },
        { label: "Hosting", href: "/one/profile/hosting" },
        { label: "Cloud" },
      ],
    });

    const returnToHosting = resolveTopShellBreadcrumb(
      "/one/setup/cloud",
      new URLSearchParams("return_to=%2Fone%2Fprofile%2Fhosting"),
      { setupDismissed: true },
    );
    expect(returnToHosting).toMatchObject({
      backHref: "/one/profile/hosting",
      hideBack: false,
    });

    const paneReturn = resolveTopShellBreadcrumb(
      "/one/setup/cloud",
      new URLSearchParams("return_to=%2Fone%3Fprofile_panel%3Dhosting"),
      { setupDismissed: true },
    );
    expect(paneReturn).toMatchObject({
      backHref: "/one?profile_panel=hosting",
      hideBack: false,
    });
  });
});
