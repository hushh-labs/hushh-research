import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import * as bottomBar from "@/components/app-ui/bottom-navigation-surface";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { Navbar } from "@/components/navbar";
import { ROUTES } from "@/lib/navigation/routes";
import { INTERNAL_APP_NAVIGATION_REQUEST_EVENT } from "@/lib/utils/browser-navigation";
import { BOTTOM_NAVIGATION_ICONS } from "@/components/icons";
import definitions from "@/components/icons/bottom-navigation-icons.json";
import { renderNavigationArtwork } from "@/components/icons/native-navigation-artwork.mjs";

const navigationMock = vi.hoisted(() => ({
  pathname: "/one",
  push: vi.fn(),
}));

const notificationMock = vi.hoisted(() => ({
  feedUnreadCount: 0 as number | null,
  pendingConsents: 0 as number | null,
}));

const kaiSessionMock = vi.hoisted(() => {
  const state = {
    busyOperations: {},
    setLastKaiPath: vi.fn(),
    setLastRiaPath: vi.fn(),
    setAgentNavigationContext: vi.fn(),
  };
  const useKaiSession = Object.assign(
    vi.fn((selector?: (value: typeof state) => unknown) =>
      typeof selector === "function" ? selector(state) : state,
    ),
    { getState: vi.fn(() => state) },
  );
  return { useKaiSession, state };
});

vi.mock("next/navigation", () => ({
  usePathname: () => navigationMock.pathname,
  useSearchParams: () => new URLSearchParams("search=1"),
  useRouter: () => ({ push: navigationMock.push }),
}));
vi.mock("@/hooks/use-auth", () => ({
  useAuth: () => ({ isAuthenticated: true }),
}));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true }),
}));
vi.mock("@/lib/consent/use-consent-pending-summary-count", () => ({
  useConsentPendingSummaryCount: () => notificationMock.pendingConsents,
}));
vi.mock("@/lib/feed/use-feed-unread-count", () => ({
  useFeedUnreadCount: () => notificationMock.feedUnreadCount,
}));
vi.mock("@/lib/stores/finance-session-store", () => ({
  useKaiSession: kaiSessionMock.useKaiSession,
}));

describe("Navbar bottom utilities", () => {
  beforeEach(() => {
    navigationMock.pathname = ROUTES.ONE_HOME;
    navigationMock.push.mockReset();
    notificationMock.feedUnreadCount = 0;
    notificationMock.pendingConsents = 0;
  });

  it("projects the actual web glyphs and selected weights into native artwork without cropping", () => {
    function geometry(element: Element): unknown {
      return {
        tag: element.localName,
        attributes: Object.fromEntries(Array.from(element.attributes)
          .filter((attribute) => attribute.name !== "xmlns")
          .map((attribute) => [attribute.name, attribute.value])),
        children: Array.from(element.children).map(geometry),
      };
    }
    for (const key of Object.keys(definitions) as (keyof typeof definitions)[]) {
      for (const selected of [false, true]) {
        const option = BOTTOM_NAVIGATION_ICONS[key];
        const Icon = selected ? option.activeIcon ?? option.icon : option.icon;
        const view = render(<Icon />);
        const svg = view.container.querySelector("svg")!;
        const native = new DOMParser().parseFromString(
          renderNavigationArtwork(definitions[key], selected), "image/svg+xml",
        ).documentElement;
        expect(svg.getAttribute("viewBox")).toBe("0 0 256 256");
        expect(native.getAttribute("viewBox")).toBe(svg.getAttribute("viewBox"));
        // Compare two independent renderers, not a markup snapshot. Registry
        // alias/weight drift must fail even when regenerated assets are fresh.
        expect(Array.from(native.children).map(geometry)).toEqual(Array.from(svg.children).map(geometry));
        view.unmount();
      }
    }
  });

  it("retires route navigation while the owning shell hides it", () => {
    const { rerender } = render(<Navbar shellNavigationHidden />);
    expect(screen.queryByRole("radiogroup", { name: "Route navigation" })).toBeNull();
    rerender(<Navbar shellNavigationHidden={false} />);
    expect(screen.getByRole("radiogroup", { name: "Route navigation" })).toBeInTheDocument();
  });

  it.each([
    ROUTES.ONE_HOME,
    ROUTES.GMAIL,
    ROUTES.KAI_ANALYSIS,
    ROUTES.RIA_PICKS,
    ROUTES.PROFILE,
  ])("keeps the primary bottom group stable on %s", (pathname) => {
    navigationMock.pathname = pathname;
    const { unmount } = render(<Navbar />);
    const routeNav = screen.getByRole("radiogroup", {
      name: "Route navigation",
    });

    expect(
      within(routeNav)
        .getAllByRole("radio")
        .map((radio) => radio.textContent?.trim()),
    ).toEqual(["One", "Dashboard", "Connect", "Feed"]);
    expect(screen.queryByRole("radio", { name: "Profile" })).toBeNull();
    expect(screen.queryByRole("radio", { name: "Search" })).toBeNull();
    unmount();
  });

  it("retains the SVG component when the selected glyph has the same weight", () => {
    for (const key of Object.keys(definitions) as Array<keyof typeof definitions>) {
      if (definitions[key].weight !== definitions[key].selectedWeight) continue;
      const { icon, activeIcon } = BOTTOM_NAVIGATION_ICONS[key];
      expect(activeIcon).toBe(icon);
    }
  });

  it("marks no tab in Mail, which has none", () => {
    navigationMock.pathname = ROUTES.GMAIL;
    const { container } = render(<Navbar />);
    for (const tab of screen.getAllByRole("radio")) expect(tab).toHaveAttribute("aria-checked", "false");
    expect(container.querySelector("[data-segment-indicator]")).not.toBeVisible();
  });

  it("keeps Dashboard selected inside Profile and routes the primary utilities", () => {
    navigationMock.pathname = ROUTES.PROFILE;
    render(<Navbar />);
    const onNavigationRequest = vi.fn();
    window.addEventListener(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      onNavigationRequest,
    );

    expect(
      screen.getByRole("radio", { name: "Dashboard" }).getAttribute("aria-checked"),
    ).toBe("true");
    expect(
      screen
        .getByRole("radio", { name: "Dashboard" })
        .querySelector('[data-segment-icon-variant="active"]'),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("radio", { name: "Connect" })
        .querySelector('[data-segment-icon-variant="default"]'),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("radio", { name: "Dashboard" }));
    expect(onNavigationRequest).toHaveBeenCalledTimes(1);
    expect(
      (onNavigationRequest.mock.calls[0][0] as CustomEvent).detail,
    ).toMatchObject({
      href: ROUTES.ONE_HOME,
      source: "tap",
    });
    window.removeEventListener(
      INTERNAL_APP_NAVIGATION_REQUEST_EVENT,
      onNavigationRequest,
    );
  });

  it.each([
    [ROUTES.HOME, "One"],
    [ROUTES.ONE_HOME, "Dashboard"],
    [ROUTES.ONE_MESSAGES, "Dashboard"],
    [`${ROUTES.ONE_MESSAGES}/`, "Dashboard"],
    [`${ROUTES.ONE_MESSAGES}?conversation=synthetic-thread`, "Dashboard"],
    [`${ROUTES.ONE_MESSAGES}?tab=circles&circle=synthetic-circle`, "Dashboard"],
  ])("selects %s under the %s primary tab", (pathname, activeLabel) => {
    navigationMock.pathname = pathname;
    render(<Navbar />);
    expect(screen.getByRole("radio", { name: activeLabel })).toHaveAttribute("aria-checked", "true");
    expect(screen.getByRole("radio", { name: activeLabel === "Dashboard" ? "One" : "Dashboard" })).toHaveAttribute("aria-checked", "false");
  });

  it("selects on touch and does not redraw the pill when the same route commits and settles", () => {
    const draws = vi.spyOn(bottomBar, "BottomNavigationSurface");
    let intentId = "";
    const begin = (event: Event) => {
      const { href } = (event as CustomEvent).detail;
      intentId = appInteractionCoordinator.requestNavigation({
        target: href, source: "tap", start: () => () => {},
      }).id;
      appInteractionCoordinator.markNavigationCommitting(intentId);
    };
    window.addEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, begin);
    try {
      const view = render(<Navbar layout="slot" />);
      const chat = screen.getByRole("radio", { name: "One" });
      draws.mockClear();
      fireEvent.pointerDown(chat, { pointerType: "touch", pointerId: 1, isPrimary: true });
      expect(chat).toHaveAttribute("aria-checked", "true");
      expect(draws).toHaveBeenCalledTimes(1);

      navigationMock.pathname = ROUTES.HOME;
      view.rerender(<Navbar layout="slot" />);
      const afterRoute = draws.mock.calls.length;
      act(() => appInteractionCoordinator.settleNavigation(intentId));
      expect([afterRoute, draws.mock.calls.length]).toEqual([1, 1]);

      notificationMock.feedUnreadCount = 3;
      view.rerender(<Navbar layout="slot" />);
      expect(screen.getByRole("radio", { name: "Feed, 3 unread" })).toBeInTheDocument();
    } finally {
      window.removeEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, begin);
      if (intentId) act(() => appInteractionCoordinator.settleNavigation(intentId));
      draws.mockRestore();
    }
  });

  it("opens the root One workspace from the Dashboard", () => {
    render(<Navbar />);
    const onNavigationRequest = vi.fn();
    window.addEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onNavigationRequest);
    try {
      fireEvent.click(screen.getByRole("radio", { name: "One" }));
      expect(onNavigationRequest).toHaveBeenCalledTimes(1);
      expect((onNavigationRequest.mock.calls[0][0] as CustomEvent).detail).toMatchObject({
        href: ROUTES.HOME,
        source: "tap",
      });
    } finally {
      window.removeEventListener(INTERNAL_APP_NAVIGATION_REQUEST_EVENT, onNavigationRequest);
    }
  });

  it("keeps Finance workspace navigation out of the bottom bar", () => {
    navigationMock.pathname = ROUTES.KAI_ANALYSIS;
    render(<Navbar />);
    expect(
      within(screen.getByRole("radiogroup", { name: "Route navigation" }))
        .getAllByRole("radio")
        .map((radio) => radio.textContent?.trim()),
    ).toEqual(["One", "Dashboard", "Connect", "Feed"]);
    expect(
      screen.queryByRole("radiogroup", { name: "Workspace navigation" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("radiogroup", { name: "Route navigation" })
        .getAttribute("style"),
    ).toContain("grid-template-columns: repeat(4, minmax(0, 1fr))");
    expect(screen.getByTestId("app-bottom-nav-frame").className).toContain(
      "max-w-[var(--app-bottom-shell-max-width)]",
    );
    expect(screen.getByTestId("app-bottom-nav-frame").className).toContain(
      "justify-center",
    );
  });

  // Regression: a `lg:hidden` was added to the nav root in a chrome-polish pass,
  // which removed the primary navigation entirely above 1024px. Nothing renders
  // One / Connect / Feed at desktop widths, so the bar must never be
  // gated behind a viewport breakpoint.
  it.each(["fixed", "slot"] as const)(
    "renders the %s bottom nav at every viewport width",
    (layout) => {
      const { container } = render(<Navbar layout={layout} />);
      const nav = container.querySelector("[data-app-bottom-nav]");

      expect(nav).not.toBeNull();
      expect(nav?.className).not.toMatch(/(^|\s|:)hidden(\s|$)/);
    },
  );

  it.each([
    { pending: 0, unread: 3, shown: "3", name: "Feed, 3 unread" },
    { pending: 1, unread: 0, shown: "1", name: "Feed, 1 request needs you" },
    { pending: 2, unread: 3, shown: "3", name: "Feed, 2 requests need you, 3 unread" },
    { pending: 5, unread: 1, shown: "5", name: "Feed, 5 requests need you, 1 unread" },
    { pending: 0, unread: 99, shown: "99", name: "Feed, 99 unread" },
    { pending: 0, unread: 240, shown: "99+", name: "Feed, 240 unread" },
    // The other source is still loading: only what is known is said.
    { pending: null, unread: 2, shown: "2", name: "Feed, 2 unread" },
    { pending: 4, unread: null, shown: "4", name: "Feed, 4 requests need you" },
  ])("shows $shown on Feed for $pending requests and $unread unread", ({ pending, unread, shown, name }) => {
    notificationMock.pendingConsents = pending;
    notificationMock.feedUnreadCount = unread;
    render(<Navbar />);

    const feed = screen.getByRole("radio", { name });
    expect(within(feed).getByText(shown)).toBeInTheDocument();
    expect(screen.queryByText("New activity")).toBeNull();
    // The two sets overlap, so their sum is never shown.
    if (pending && unread) expect(screen.queryByText(String(pending + unread))).toBeNull();
  });

  it.each([
    { pending: 0, unread: 0 },
    { pending: null, unread: null },
    { pending: null, unread: 0 },
  ])("shows no badge on Feed for $pending requests and $unread unread", ({ pending, unread }) => {
    notificationMock.pendingConsents = pending;
    notificationMock.feedUnreadCount = unread;
    render(<Navbar />);

    expect(screen.getByRole("radio", { name: "Feed" })).toHaveTextContent(/^Feed$/);
  });

  it("uses the ChatCircle glyph (never Sparkle) for the One orchestrator bottom tab", () => {
    expect(definitions.chat).toEqual({
      glyph: "ChatCircle",
      weight: "fill",
      selectedWeight: "fill",
    });
    expect(renderNavigationArtwork(definitions.chat, false)).toContain("<svg");
    expect(renderNavigationArtwork(definitions.chat, true)).toContain("<svg");
  });
});
