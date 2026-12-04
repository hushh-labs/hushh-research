import { describe, expect, it, vi } from "vitest";

import { resolveTopShellRouteProfile } from "@/components/app-ui/top-shell-metrics";
import { resolveTopShellBreadcrumb } from "@/lib/navigation/top-shell-breadcrumbs";
import {
  navigateTopShellBack,
  resolveTopShellBackAction,
} from "@/lib/navigation/top-shell-back";
import { registerBackLayer } from "@/lib/navigation/back-layers";
import { buildKaiImportRoute, ROUTES } from "@/lib/navigation/routes";

describe("top shell back action", () => {
  it.each(["action=active-shares", "action=needs-review", "section=approvals", "view=links"])("returns a Feed result to its preserved search after %s", (query) => {
    expect(resolveTopShellBackAction({ pathname: "/one/location", searchParams: new URLSearchParams(`${query}&from=%2Fone%2Ffeed`) }))
      .toEqual({ href: "/one/feed", mode: query.startsWith("action=") ? "replace" : "push", transitionMode: "full" });
  });
  it("retraces profile, mutuals and directory before leaving the Connect section", () => {
    const mutuals = "/one/connect?tab=all&q=Kushal&mutuals=person-kushal";
    expect(resolveTopShellBackAction({ pathname: "/people/person-manish",
      searchParams: new URLSearchParams({ from: mutuals }), sectionOrigin: "/one/location",
    })).toEqual({ href: mutuals, mode: "push", transitionMode: "full" });
    expect(resolveTopShellBackAction({ pathname: ROUTES.CONNECT,
      searchParams: new URLSearchParams(mutuals.split("?")[1]), sectionOrigin: "/one/location",
    })).toEqual({ href: "/one/connect?tab=all&q=Kushal", mode: "replace", transitionMode: "contextual" });
    expect(resolveTopShellBackAction({ pathname: ROUTES.CONNECT,
      searchParams: new URLSearchParams("tab=all&view=connections&mutuals=person-kushal"), sectionOrigin: "/one/location",
    })?.href).toBe("/one/connect?tab=all");
  });
  it.each(["debate", "summary", "detailed"])("closes the Finance %s selection before leaving Stocks", (view) => {
    expect(resolveTopShellBackAction({
      pathname: "/one/kai", searchParams: new URLSearchParams({ tab: "analysis", view }),
      sectionOrigin: null,
    })).toEqual({ href: ROUTES.KAI_ANALYSIS, mode: "replace", transitionMode: "contextual" });
  });

  it.each([ROUTES.KAI_PORTFOLIO, "/one/kai/portfolio/sources"])("returns a Finance import to its opening screen %s", (from) => {
    const url = new URL(buildKaiImportRoute(from), "https://app.test");
    expect(resolveTopShellBackAction({ pathname: url.pathname, searchParams: url.searchParams })?.href).toBe(from);
    expect(buildKaiImportRoute("https://outside.invalid")).toBe(ROUTES.KAI_IMPORT);
  });
  it("returns from the Messages inbox to One after local Back layers unwind", () => {
    const navigate = vi.fn();
    const closeThread = vi.fn(() => true);
    const unregister = registerBackLayer({ pathname: ROUTES.ONE_MESSAGES, depth: 1, back: closeThread });
    try {
      expect(navigateTopShellBack({ pathname: ROUTES.ONE_MESSAGES, navigate })).toBe(true);
      expect(closeThread).toHaveBeenCalledOnce();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      unregister();
    }
    expect(navigateTopShellBack({ pathname: ROUTES.ONE_MESSAGES, navigate })).toBe(true);
    expect(navigate).toHaveBeenCalledWith({ href: ROUTES.ONE_HOME, mode: "push", transitionMode: "full" });
  });
  it("returns a person profile opened from Messages to Messages", () => {
    expect(resolveTopShellBackAction({
      pathname: "/people/person-maya",
      searchParams: new URLSearchParams({ from: ROUTES.ONE_MESSAGES }),
      sectionOrigin: null,
    })?.href).toBe(ROUTES.ONE_MESSAGES);
  });

  it("returns from AI setup by replacement and keeps a safe deep-link target", () => {
    expect(resolveTopShellBackAction({
      pathname: ROUTES.ONE_SETUP_CONNECTIONS,
      searchParams: new URLSearchParams("return_to=%2Fone%2Fprofile"),
    })).toEqual({
      href: "/one/setup?return_to=%2Fone%2Fprofile",
      mode: "replace",
      transitionMode: "full",
    });
  });

  it("gives Files a shared title and an authored parent at the root", () => {
    expect(resolveTopShellBreadcrumb("/one/files")).toEqual({
      backHref: "/one",
      width: "profile",
      align: "center",
      suppressFallbackTitle: false,
      items: [{ label: "One", href: "/one" }, { label: "Files" }],
    });
    expect(resolveTopShellBackAction({ pathname: "/one/files" })?.href).toBe(
      "/one",
    );
  });

  it.each(["payouts", "request-pricing", "world-model"])("returns %s to Profile while retaining its Feed origin", (panel) => {
    expect(resolveTopShellBackAction({
      pathname: `/one/profile/${panel}`,
      searchParams: new URLSearchParams("from=%2Fone%2Ffeed&documentPayouts=done"),
      sectionOrigin: null,
    })?.href).toBe("/one/profile?from=%2Fone%2Ffeed");
  });

  it("keeps the original request when a setup panel returns through Profile", () => {
    const origin = "/one/consent?tab=pending&requestId=document_share_request%3A11111111-1111-4111-8111-111111111111&requestView=received";
    let href = `/one/profile/payouts?${new URLSearchParams({ from: origin })}`;
    for (let i = 0; i < 2; i++) {
      const url = new URL(href, "https://app.test");
      href = resolveTopShellBackAction({ pathname: url.pathname, searchParams: url.searchParams, sectionOrigin: null })!.href;
    }
    expect(href).toBe(origin);
  });

  it("consumes a non-dismissible top overlay before any feature or route parent", () => {
    const overlay = document.createElement("div");
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("data-state", "open");
    overlay.addEventListener("keydown", (event) => event.preventDefault());
    document.body.appendChild(overlay);
    const feature = vi.fn(() => true);
    const release = registerBackLayer({
      pathname: "/one/pkm",
      depth: 2,
      back: feature,
    });
    const navigate = vi.fn();
    try {
      expect(navigateTopShellBack({ pathname: "/one/pkm", navigate })).toBe(
        true,
      );
      expect(feature).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      overlay.remove();
      release();
    }
  });

  it("unwinds the deepest current layer once and ignores other routes and stale query states", () => {
    const shallow = vi.fn(() => true);
    const deep = vi.fn(() => true);
    const stale = vi.fn(() => true);
    const releases = [
      registerBackLayer({ pathname: "/one/pkm", depth: 1, back: shallow }),
      registerBackLayer({ pathname: "/one/pkm", depth: 3, back: deep }),
      registerBackLayer({ pathname: "/one/location", depth: 100, back: stale }),
      registerBackLayer({
        pathname: "/one/pkm",
        depth: 100,
        query: { action: "old" },
        back: stale,
      }),
    ];
    const navigate = vi.fn();
    try {
      navigateTopShellBack({ pathname: "/one/pkm", navigate });
      expect(deep).toHaveBeenCalledOnce();
      expect(shallow).not.toHaveBeenCalled();
      expect(stale).not.toHaveBeenCalled();
      expect(navigate).not.toHaveBeenCalled();
    } finally {
      releases.forEach((release) => release());
    }
    navigateTopShellBack({ pathname: "/one/pkm", navigate });
    expect(navigate).toHaveBeenCalledOnce();
  });

  it("preserves Profile origin through detail, panel, and root", () => {
    let href = "/one/profile/security/vault?from=%2Fone%2Flocation";
    const parents: string[] = [];
    for (let i = 0; i < 3; i++) {
      const url = new URL(href, "https://app.test");
      href = resolveTopShellBackAction({
        pathname: url.pathname,
        searchParams: url.searchParams,
        sectionOrigin: null,
      })!.href;
      parents.push(href);
    }
    expect(parents).toEqual([
      "/one/profile/security?from=%2Fone%2Flocation",
      "/one/profile?from=%2Fone%2Flocation",
      "/one/location",
    ]);
  });
  it("uses the authored route parent instead of browser history", () => {
    expect(resolveTopShellBackAction({ pathname: "/ria/onboarding" })).toEqual({
      href: "/one",
      mode: "push",
      transitionMode: "full",
    });
  });

  it("uses replace for in-place profile and Location flows", () => {
    expect(
      resolveTopShellBackAction({
        pathname: "/one/profile",
        searchParams: new URLSearchParams("panel=security"),
      }),
    ).toMatchObject({ mode: "replace" });
    expect(
      resolveTopShellBackAction({
        pathname: "/one/location",
        searchParams: new URLSearchParams("action=share"),
      }),
    ).toMatchObject({ mode: "replace" });
  });

  it("returns the profile root to its tagged origin with a push (not replace)", () => {
    // Opening Profile from Location tags ?from=/one/location. Back from the
    // bare profile root pushes to that origin — the reported "back jumps to the
    // dashboard" glitch. No panel/detail is open, so it's a push, not a replace.
    const action = resolveTopShellBackAction({
      pathname: "/one/profile",
      searchParams: new URLSearchParams("from=/one/location"),
    });
    expect(action).toEqual({
      href: "/one/location",
      mode: "push",
      transitionMode: "full",
    });

    // No origin → historic default (One dashboard).
    expect(resolveTopShellBackAction({ pathname: "/one/profile" })).toEqual({
      href: "/one",
      mode: "push",
      transitionMode: "full",
    });
  });

  it("returns a Connect-opened person profile directly to Connect", () => {
    expect(
      resolveTopShellBackAction({
        pathname: "/people/person-ref-scoped",
        searchParams: new URLSearchParams("from=/one/connect"),
      }),
    ).toEqual({
      href: "/one/connect",
      mode: "push",
      transitionMode: "full",
    });
  });

  it("returns a chat-opened person profile to Messages with the correct breadcrumb", () => {
    const pathname = "/people/person-ref-scoped";
    const searchParams = new URLSearchParams({ from: ROUTES.ONE_MESSAGES });
    expect(resolveTopShellBackAction({ pathname, searchParams })).toEqual({
      href: ROUTES.ONE_MESSAGES,
      mode: "push",
      transitionMode: "full",
    });
    expect(resolveTopShellBreadcrumb(pathname, searchParams)?.items).toEqual([
      { label: "Messages", href: ROUTES.ONE_MESSAGES },
      { label: "Profile" },
    ]);
  });

  it("returns the resolved action to the shared transition owner", () => {
    const navigate = vi.fn();
    expect(
      navigateTopShellBack({
        pathname: "/one/location",
        searchParams: new URLSearchParams("action=share"),
        navigate,
      }),
    ).toBe(true);
    expect(navigate).toHaveBeenCalledWith({
      href: "/one/location?view=now",
      mode: "replace",
      transitionMode: "contextual",
    });
  });

  it("commits a same-screen back in place and only crossfades a real screen change", () => {
    // Every Location flow closes back onto /one/location — the same screen with
    // a different query. Crossfading it cost a 300ms exit beat before the
    // router was called, and any navigation arriving inside that window
    // superseded the back and dropped it.
    expect(
      resolveTopShellBackAction({
        pathname: "/one/location",
        searchParams: new URLSearchParams("action=needs-review"),
      }),
    ).toMatchObject({
      href: "/one/location?view=now",
      transitionMode: "contextual",
    });

    expect(
      resolveTopShellBackAction({
        pathname: "/one/profile",
        searchParams: new URLSearchParams("panel=security"),
      }),
    ).toMatchObject({ href: "/one/profile", transitionMode: "contextual" });

    // Your Map is a different route, so it keeps the full crossfade.
    expect(
      resolveTopShellBackAction({ pathname: "/one/location/map" }),
    ).toMatchObject({ href: "/one/location", transitionMode: "full" });
  });

  // Terms and Privacy used to bypass the app shell with a hand-made back chip.
  // They sit in the core shell now: its top bar, its Back, its breadcrumb.
  it.each([
    ["/terms", "Terms of Use"],
    ["/privacy", "Privacy Policy"],
  ])("gives %s the core top bar, with Back to sign-in", (pathname, title) => {
    expect(resolveTopShellRouteProfile(pathname).id).toBe("standard");
    expect(resolveTopShellBreadcrumb(pathname)?.items).toEqual([
      { label: "Legal" },
      { label: title },
    ]);
    expect(resolveTopShellBackAction({ pathname })).toEqual({
      href: "/login",
      mode: "push",
      transitionMode: "full",
    });
  });
});
