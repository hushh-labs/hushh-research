// @vitest-environment jsdom

import { act, render, screen, waitFor } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";

import {
  RetainedPrimaryTabDeck,
  resolveRetainedDeckAdmission,
  resolveRetainedPrimaryTabSlot,
} from "@/components/app-ui/retained-primary-tab-deck";
import { requestInfinityScrollScan } from "@hushh/morphy/ui/infinity-scroll-edge";
import { runCompositorTransformSpring } from "@hushh/morphy/physics/closed-form-spring";
import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { appInteractionCoordinator } from "@/lib/interaction/interaction-intent-coordinator";
import { stripTransientOverlaySearchString } from "@/lib/navigation/route-query-without-overlays";

const mountCounts = vi.hoisted(() => ({
  chatMounts: 0,
  chatUnmounts: 0,
  oneMounts: 0,
  connectMounts: 0,
  feedMounts: 0,
  throwFeed: false,
  pendingConnect: null as Promise<void> | null,
  protectedEntryReturnTos: [] as Array<string | null>,
}));

vi.mock("@/lib/referral/use-redeem-referral-attribution", () => ({
  useRedeemReferralAttribution: () => undefined,
}));
vi.mock("@/components/onboarding/onboarding-journey-guard", () => ({
  OnboardingJourneyGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/onboarding/protected-chat-entry", () => ({
  ProtectedChatEntry: ({
    children,
    returnTo,
  }: {
    children: ReactNode;
    returnTo: string | null;
  }) => {
    mountCounts.protectedEntryReturnTos.push(returnTo);
    return <>{children}</>;
  },
}));
vi.mock("@/components/vault/vault-lock-guard", () => ({
  VaultLockGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/auth/phone-mandate-guard", () => ({
  PhoneMandateGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock("@/components/app-ui/native-test-beacon", () => ({
  NativeTestBeacon: () => null,
}));
vi.mock("@/components/connections/hussh-pods-cloud-card", () => ({
  SandboxCutoverStatusPill: () => null,
}));
vi.mock("@/components/feed/feed-push-prompt", () => ({
  OneNotificationPermissionDialog: ({ pathname }: { pathname: string }) => (
    <span data-testid="notification" data-pathname={pathname} />
  ),
}));
vi.mock("@/components/observability/location-funnel-observer", () => ({
  LocationFunnelObserver: () => null,
  LocationVaultUnlockedObserver: () => null,
}));

vi.mock("@/components/agent/agent-chat-workspace", async () => {
  const React = await import("react");
  return {
    AgentChatWorkspace: ({ retainedCanonicalRoot }: { retainedCanonicalRoot?: boolean }) => {
      const [draft, setDraft] = useState("initial-draft");
      React.useEffect(() => {
        mountCounts.chatMounts += 1;
        return () => {
          mountCounts.chatUnmounts += 1;
        };
      }, []);
      return (
        <div
          data-testid="retained-chat-surface"
          data-retained-root={String(Boolean(retainedCanonicalRoot))}
        >
          <button type="button" onClick={() => setDraft("edited-draft")}>
            Mutate draft
          </button>
          <span>{draft}</span>
        </div>
      );
    },
  };
});

vi.mock("@/app/one/page", () => ({
  default: () => {
    mountCounts.oneMounts += 1;
    return <div data-testid="retained-one-surface">One Dashboard</div>;
  },
}));

vi.mock("@/app/connect/page-client", () => ({
  default: () => {
    if (mountCounts.pendingConnect) throw mountCounts.pendingConnect;
    mountCounts.connectMounts += 1;
    return <div data-testid="retained-connect-surface">Connect Workspace</div>;
  },
}));

vi.mock("@/components/feed/feed-funding-detail", () => ({
  FeedWithRecordDetail: () => {
    mountCounts.feedMounts += 1;
    if (mountCounts.throwFeed) {
      throw new Error("synthetic feed render crash with secret payload");
    }
    return <div data-testid="retained-feed-surface">Feed Workspace</div>;
  },
}));

vi.mock("@hushh/morphy/ui/infinity-scroll-edge", () => ({
  requestInfinityScrollScan: vi.fn(),
}));

describe("RetainedPrimaryTabDeck & compositor shell contracts", () => {
  it("keeps the active shell switchable while a cold workspace suspends", async () => {
    const deck = (activeSlot: "connect" | "chat") => (
      <RetainedPrimaryTabDeck
        enabled
        activeSlot={activeSlot}
        showNotificationPermissionDialog={false}
      />
    );
    let release!: () => void;
    mountCounts.pendingConnect = new Promise<void>((resolve) => { release = resolve; });
    try {
      const view = render(deck("connect"));
      expect(screen.getByText("Loading Connect")).toBeVisible();
      expect(view.container.querySelector('[data-app-scroll-root="true"]'))
        .toHaveAttribute("data-app-scroll-mode", "standard");
      view.rerender(deck("chat"));
      expect(await screen.findByTestId("retained-chat-surface")).toBeVisible();
      expect(screen.queryByTestId("retained-connect-surface")).toBeNull();
      view.rerender(deck("connect"));
      expect(screen.getByText("Loading Connect")).toBeVisible();
      vi.mocked(requestInfinityScrollScan).mockClear();
      await waitFor(() => expect(requestInfinityScrollScan).toHaveBeenCalled());
      vi.mocked(requestInfinityScrollScan).mockClear();
      await act(async () => {
        mountCounts.pendingConnect = null;
        release();
      });
      expect(await screen.findByTestId("retained-connect-surface")).toBeVisible();
      expect(screen.queryByText("Loading Connect")).toBeNull();
      await waitFor(() => expect(requestInfinityScrollScan).toHaveBeenCalled());
    } finally {
      mountCounts.pendingConnect = null;
      release();
    }
  });

  it("stacks hidden peers without collapsing them and yields the viewport to other routes", async () => {
    const deck = (activeSlot: "chat" | "feed" | null) => (
      <RetainedPrimaryTabDeck
        enabled
        activeSlot={activeSlot}
        showNotificationPermissionDialog={false}
      />
    );
    const view = render(deck("chat"));
    const chat = (await screen.findByTestId("retained-chat-surface")).closest("[data-retained-tab-pane]");
    view.rerender(deck("feed"));
    const feed = (await screen.findByTestId("retained-feed-surface")).closest("[data-retained-tab-pane]");
    expect(chat).toHaveStyle({
      position: "absolute",
      display: "flex",
      visibility: "hidden",
      contentVisibility: "hidden",
      pointerEvents: "none",
      contain: "strict",
    });
    for (const attr of ["hidden", "aria-hidden"]) {
      expect(chat).toHaveAttribute(attr);
      expect(feed).not.toHaveAttribute(attr);
    }
    expect(chat).toHaveAttribute("aria-hidden", "true");
    expect(feed).toHaveStyle({
      display: "flex",
      visibility: "visible",
      contentVisibility: "visible",
      pointerEvents: "auto",
      contain: "layout style",
    });
    expect(screen.queryByRole("button", { name: "Mutate draft" })).toBeNull();
    view.rerender(deck(null));
    expect(view.container.querySelector("[data-app-scroll-root]")).toBeNull();
    expect(feed?.parentElement).toHaveStyle({ flexGrow: "0" });
    view.rerender(deck("chat"));
    expect(chat?.parentElement).toHaveStyle({ flexGrow: "1" });
    expect(screen.getByRole("button", { name: "Mutate draft" })).toBeVisible();
  });

  it("keeps sleeping tabs out of keyboard traversal without rewriting inert on warm returns", async () => {
    const deck = (activeSlot: "chat" | "dashboard" | "feed" | null) => (
      <RetainedPrimaryTabDeck enabled activeSlot={activeSlot} showNotificationPermissionDialog={false} />
    );
    const view = render(deck("chat"));
    const draft = await screen.findByRole("button", { name: "Mutate draft" });
    view.rerender(deck("dashboard"));
    await screen.findByTestId("retained-one-surface");
    view.rerender(deck("feed"));
    const feed = await screen.findByTestId("retained-feed-surface");
    feed.tabIndex = 0;
    const changes: MutationRecord[] = [];
    const observer = new MutationObserver((records) => changes.push(...records));
    observer.observe(view.container, { subtree: true, attributeFilter: ["inert"] });
    try {
      for (const slot of ["chat", "dashboard", null] as const) {
        view.rerender(deck(slot));
        view.rerender(deck("feed"));
        expect(draft.closest("[data-retained-tab-sheet]")).toHaveStyle({ display: "none" });
        feed.focus();
        act(() => { feed.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true })); });
        expect(feed).toHaveFocus();
      }
      expect(changes.length + observer.takeRecords().length).toBe(0);
      act(() => draft.focus());
      expect(draft).not.toHaveFocus();
    } finally {
      observer.disconnect();
    }
  });

  it("covers a departing tab and blocks keyboard focus before traversal", async () => {
    const real = window.matchMedia;
    window.matchMedia = ((query: string) => ({
      matches: query.includes("max-width"), media: query, addEventListener() {}, removeEventListener() {},
    })) as unknown as typeof window.matchMedia;
    const deck = (activeSlot: "chat" | "feed") => (
      <RetainedPrimaryTabDeck enabled activeSlot={activeSlot} showNotificationPermissionDialog={false} />
    );
    try {
      const view = render(deck("chat"));
      const chat = (await screen.findByTestId("retained-chat-surface")).closest("[data-retained-tab-pane]")!;
      const draft = screen.getByRole("button", { name: "Mutate draft" });
      draft.focus();
      view.rerender(deck("feed"));
      const shield = chat.querySelector<HTMLElement>(":scope > [data-retained-tab-shield]")!;
      expect(shield.style.display).toBe("block");
      expect(chat).toHaveAttribute("aria-hidden", "true");
      expect(chat).not.toHaveAttribute("inert");
      expect(document.activeElement).not.toBe(draft);
      act(() => draft.focus());
      expect(document.activeElement).not.toBe(draft);
      const arriving = screen.getByTestId("retained-feed-surface");
      arriving.tabIndex = 0;
      arriving.focus();
      const back = new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true });
      act(() => { arriving.dispatchEvent(back); });
      expect(back.defaultPrevented).toBe(false);
      expect(chat).toHaveAttribute("inert");
      expect(arriving).toHaveFocus();
      await waitFor(() => expect(shield.style.display).toBe("none"), { timeout: 3000 });
      view.rerender(deck("chat"));
      expect(chat).not.toHaveAttribute("inert");
    } finally { window.matchMedia = real; }
  });

  it("keeps a hidden tab drawn beside the screen on iPhone, and puts it away under a full page", async () => {
    document.documentElement.classList.add("native-ios");
    const deck = (activeSlot: "chat" | "feed" | null) => (
      <RetainedPrimaryTabDeck enabled activeSlot={activeSlot} showNotificationPermissionDialog={false} />
    );
    try {
      const view = render(deck("chat"));
      const chat = (await screen.findByTestId("retained-chat-surface")).closest<HTMLElement>("[data-retained-tab-pane]")!;
      const sheet = chat.querySelector<HTMLElement>("[data-retained-tab-sheet]")!;
      view.rerender(deck("feed"));
      await waitFor(() => expect(chat.style.getPropertyValue("--kb-height")).toBe("0px"));
      expect(chat).toHaveAttribute("hidden");
      expect(chat).toHaveAttribute("aria-hidden", "true");
      expect(chat).not.toHaveAttribute("inert");
      expect(sheet.style.display).toBe("");
      // React hides it again after its background pass.
      sheet.style.setProperty("display", "none", "important");
      await waitFor(() => expect(sheet.style.display).toBe(""));
      // A hardware keyboard: closed to Tab before the browser moves focus.
      document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      expect(chat).toHaveAttribute("inert");
      view.rerender(deck("chat"));
      expect(chat).not.toHaveAttribute("inert");
      view.rerender(deck("feed"));
      await waitFor(() => expect(chat.style.getPropertyValue("--kb-height")).toBe("0px"));
      expect(chat).not.toHaveAttribute("inert");
      view.rerender(deck(null));
      expect(sheet.style.display).toBe("none");
      expect(sheet.style.getPropertyPriority("display")).toBe("important");
      expect(chat).not.toHaveAttribute("inert");
      view.rerender(deck("chat"));
      expect(sheet.style.display).toBe("");
      expect(chat.style.getPropertyValue("--kb-height")).toBe("");
    } finally { document.documentElement.classList.remove("native-ios"); }
  });

  it.each(["native-ios", "native-android"] as const)(
    "isolates keyboard focus only on the pane revealed beneath Finance on %s",
    async (platformClass) => {
      document.documentElement.classList.add(platformClass);
      const deck = (activeSlot: "chat" | "dashboard" | null) => (
        <RetainedPrimaryTabDeck
          enabled
          activeSlot={activeSlot}
          showNotificationPermissionDialog={false}
        />
      );
      try {
        const view = render(deck("chat"));
        const chat = (await screen.findByTestId("retained-chat-surface")).closest<HTMLElement>(
          "[data-retained-tab-pane]",
        )!;
        const draft = screen.getByRole("button", { name: "Mutate draft" });
        view.rerender(deck("dashboard"));
        const dashboard = (await screen.findByTestId("retained-one-surface")).closest<HTMLElement>(
          "[data-retained-tab-pane]",
        )!;
        const dashboardFocusTarget = screen.getByTestId("retained-one-surface");
        dashboardFocusTarget.tabIndex = 0;
        dashboardFocusTarget.focus();
        expect(dashboardFocusTarget).toHaveFocus();
        expect(dashboard).not.toHaveAttribute("inert");

        // Navigate to a full-page route like /one/finance (activeSlot = null):
        // the suspended Dashboard tab stays hidden and blurs focus without
        // toggling inert (eliminating the WebKit/Blink inert removal walk on Back).
        view.rerender(deck(null));
        expect(dashboard).toHaveAttribute("hidden");
        expect(dashboard).toHaveAttribute("aria-hidden", "true");
        expect(dashboard).not.toHaveAttribute("inert");
        expect(document.activeElement).not.toBe(dashboardFocusTarget);
        act(() => dashboardFocusTarget.focus());
        expect(document.activeElement).not.toBe(dashboardFocusTarget);
        expect(chat).not.toHaveAttribute("inert");
        view.rerender(deck("dashboard"));
        expect(dashboard).not.toHaveAttribute("inert");
        expect(dashboard).not.toHaveAttribute("hidden");

        view.rerender(deck(null));
        // page-slide.ts can reveal a different tab without a React commit.
        chat.dataset.pageSlideUnder = "chat";
        act(() => {
          document.body.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
        });
        expect(chat).toHaveAttribute("inert");
        expect(dashboard).not.toHaveAttribute("inert");
        delete chat.dataset.pageSlideUnder;
        view.rerender(deck("chat"));
        expect(chat).not.toHaveAttribute("inert");
        expect(draft).toBeInTheDocument();
        view.unmount();
      } finally {
        document.documentElement.classList.remove(platformClass);
      }
    },
  );

  it("updates only the active prompt without re-rendering warmed workspaces on Android", async () => {
    const deck = (activeSlot: "dashboard" | "feed", prompts = true) => (
      <RetainedPrimaryTabDeck
        enabled
        activeSlot={activeSlot}
        showNotificationPermissionDialog={prompts}
      />
    );
    document.documentElement.classList.add("native-android");
    try {
      const view = render(deck("dashboard"));
      await screen.findByTestId("retained-one-surface");
      const dashboardRenders = mountCounts.oneMounts;
      expect(screen.getByTestId("notification")).toHaveAttribute("data-pathname", "/one");
      view.rerender(deck("feed"));
      expect(view.container.querySelector("[data-retained-tab-glide]")).toBeNull();
      await screen.findByTestId("retained-feed-surface");
      expect(screen.getByTestId("notification")).toHaveAttribute("data-pathname", "/one/feed");
      const feedRenders = mountCounts.feedMounts;
      view.rerender(deck("dashboard"));
      expect(screen.getByTestId("notification")).toHaveAttribute("data-pathname", "/one");
      view.rerender(deck("feed", false));
      expect(screen.queryByTestId("notification")).toBeNull();
      expect(mountCounts.oneMounts).toBe(dashboardRenders);
      expect(mountCounts.feedMounts).toBe(feedRenders);
    } finally {
      document.documentElement.classList.remove("native-android");
    }
  });

  it("preserves workspace state across primary tab switches and tears down immediately on vault lock (negative security control)", async () => {
    mountCounts.chatMounts = 0;
    mountCounts.chatUnmounts = 0;

    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        showNotificationPermissionDialog={false}
      />,
    );

    const chatNode = await screen.findByTestId("retained-chat-surface");
    expect(chatNode).toHaveAttribute("data-retained-root", "true");
    act(() => {
      screen.getByRole("button", { name: "Mutate draft" }).click();
    });
    expect(screen.getByText("edited-draft")).toBeInTheDocument();

    // Switch to One (/one): Chat must stay in the DOM inside <Activity mode="hidden">
    // with its draft state intact, and exactly one active scroll root may exist.
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="dashboard"
        showNotificationPermissionDialog={false}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("retained-one-surface")).toBeVisible(),
    );
    expect(
      view.container.querySelectorAll('[data-app-scroll-root="true"]'),
    ).toHaveLength(1);
    expect(
      view.container.querySelectorAll('[data-app-shell-content="true"]'),
    ).toHaveLength(1);

    // Return to Chat: exact same DOM node and in-memory state survive without remount.
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        showNotificationPermissionDialog={false}
      />,
    );
    expect(screen.getByTestId("retained-chat-surface")).toBe(chatNode);
    expect(screen.getByText("edited-draft")).toBeInTheDocument();

    // Negative security control: vault lock (`enabled = false`) must immediately
    // destroy all retained private workspace DOM.
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled={false}
        activeSlot={null}
        showNotificationPermissionDialog={false}
      />,
    );
    expect(screen.queryByTestId("retained-chat-surface")).toBeNull();
    expect(screen.queryByTestId("retained-one-surface")).toBeNull();
  });

  it("excludes public knowledge, invitation, and explicit redirect root entries from the retained Chat slot", () => {
    expect(
      resolveRetainedPrimaryTabSlot("/", {
        enabled: true,
        isPublicKnowledgeWorkspace: false,
        hasExplicitRootRedirect: false,
        isOneInvitation: false,
      }),
    ).toBe("chat");
    expect(
      resolveRetainedPrimaryTabSlot("/", {
        enabled: true,
        isPublicKnowledgeWorkspace: false,
        hasExplicitRootRedirect: true,
        isOneInvitation: false,
      }),
    ).toBeNull();
    expect(
      resolveRetainedPrimaryTabSlot("/", {
        enabled: true,
        isPublicKnowledgeWorkspace: false,
        hasExplicitRootRedirect: false,
        isOneInvitation: true,
      }),
    ).toBeNull();
    expect(
      resolveRetainedPrimaryTabSlot("/one/kai", {
        enabled: true,
        isPublicKnowledgeWorkspace: false,
        hasExplicitRootRedirect: false,
        isOneInvitation: false,
      }),
    ).toBeNull();
  });

  it("strips transient Profile overlay params without disturbing route-owned query params", () => {
    expect(
      stripTransientOverlaySearchString(
        "tab=portfolio&profile_pane=1&profile_panel=security&profile_detail=vault",
      ),
    ).toBe("tab=portfolio");
    expect(stripTransientOverlaySearchString("profile_pane=1")).toBe("");
    expect(stripTransientOverlaySearchString("view=people&action=share")).toBe(
      "view=people&action=share",
    );
  });

  it("drives WAAPI compositor transform springs and preserves mid-flight state on cancel", () => {
    const el = document.createElement("div");
    let capturedKeyframes: Keyframe[] = [];
    const cancelSpy = vi.fn();
    el.animate = vi.fn((keyframes) => {
      capturedKeyframes = keyframes as Keyframe[];
      return {
        currentTime: 80,
        onfinish: null,
        cancel: cancelSpy,
      } as unknown as Animation;
    });

    let latestVel = 0;
    const handle = runCompositorTransformSpring({
      element: el,
      from: 0,
      to: 2,
      options: { visualDuration: 0.24, bounce: 0.06 },
      formatTransform: (pos) => `translate3d(${pos * 100}%, 0, 0)`,
      onUpdate: (_pos, vel) => {
        latestVel = vel;
      },
    });

    expect(el.animate).toHaveBeenCalledOnce();
    expect(capturedKeyframes.length).toBeGreaterThan(20);
    expect(capturedKeyframes.at(-1)?.transform).toBe("translate3d(200%, 0, 0)");

    const mid = handle.getState();
    expect(mid.running).toBe(true);
    expect(mid.value).toBeGreaterThan(0);
    expect(mid.value).toBeLessThan(2);

    handle.cancel();
    expect(cancelSpy).toHaveBeenCalledOnce();
    expect(Math.abs(latestVel)).toBeGreaterThan(0);
  });

  it("isolates a render crash in one retained tab without unmounting sibling workspaces or leaking error text", async () => {
    const errorSpy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    try {
      mountCounts.throwFeed = false;
      const view = render(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="chat"
          showNotificationPermissionDialog={false}
        />,
      );

      const chatNode = await screen.findByTestId("retained-chat-surface");
      act(() => {
        screen.getByRole("button", { name: "Mutate draft" }).click();
      });
      expect(screen.getByText("edited-draft")).toBeInTheDocument();

      mountCounts.throwFeed = true;
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="feed"
          showNotificationPermissionDialog={false}
        />,
      );

      expect(
        await screen.findByTestId("workspace-surface-error-tab-feed"),
      ).toBeVisible();

      // Sibling Chat workspace and its in-memory state remain alive without remount:
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="chat"
          showNotificationPermissionDialog={false}
        />,
      );
      expect(screen.getByTestId("retained-chat-surface")).toBe(chatNode);
      expect(screen.getByText("edited-draft")).toBeInTheDocument();

      // Recovery inside Feed succeeds on Try again once the error clears:
      mountCounts.throwFeed = false;
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="feed"
          showNotificationPermissionDialog={false}
        />,
      );
      act(() => {
        screen.getByRole("button", { name: "Try again" }).click();
      });
      expect(await screen.findByTestId("retained-feed-surface")).toBeVisible();
    } finally {
      mountCounts.throwFeed = false;
      errorSpy.mockRestore();
    }
  });

  it("resumes background tab prewarming once an in-flight navigation settles", async () => {
    vi.useFakeTimers();
    let activeIntentId: string | null = null;
    try {
      appInteractionCoordinator.requestNavigation({
        target: "/one/connect",
        source: "tap",
        transitionMode: "contextual",
        start: (intent) => {
          activeIntentId = intent.id;
          appInteractionCoordinator.markNavigationCommitting(intent.id);
          return () => undefined;
        },
      });

      const view = render(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="chat"
          showNotificationPermissionDialog={false}
        />,
      );

      // Initial quiet delay fires while navigation is in flight: prewarm defers.
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
        await vi.dynamicImportSettled();
      });
      expect(screen.queryByTestId("retained-one-surface")).toBeNull();

      // Settling the navigation resumes prewarming automatically.
      act(() => {
        if (activeIntentId) {
          appInteractionCoordinator.settleNavigation(activeIntentId, "test_settled");
          activeIntentId = null;
        }
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1200);
        await vi.dynamicImportSettled();
      });
      expect(screen.getByTestId("retained-one-surface")).toBeInTheDocument();

      view.unmount();
    } finally {
      if (activeIntentId) {
        appInteractionCoordinator.cancelNavigation(activeIntentId, "test_cleanup");
      }
      vi.useRealTimers();
    }
  });

  it("never mounts or draws a hidden tab while something moves", async () => {
    vi.useFakeTimers();
    document.documentElement.classList.add("native-ios");
    let end = beginMotion();
    const pass = (ms: number) => act(async () => {
      await vi.advanceTimersByTimeAsync(ms);
      await vi.dynamicImportSettled();
    });
    const drawn = () => document.querySelector<HTMLElement>('[data-retained-tab-pane="dashboard"]')
      ?.style.getPropertyValue("--kb-height") === "0px";
    try {
      const view = render(<RetainedPrimaryTabDeck enabled activeSlot="chat" showNotificationPermissionDialog={false} />);
      await pass(5000);
      expect(screen.queryByTestId("retained-one-surface")).toBeNull();
      end();
      for (let i = 0; i < 40 && !screen.queryByTestId("retained-one-surface"); i += 1) await pass(100);
      expect(screen.getByTestId("retained-one-surface")).toBeInTheDocument();
      end = beginMotion();
      await pass(3000);
      expect(drawn()).toBe(false);
      end();
      await pass(3000);
      expect(drawn()).toBe(true);
      view.unmount();
    } finally {
      end();
      document.documentElement.classList.remove("native-ios");
      vi.useRealTimers();
    }
  });

  it("applies subtle directional peer-tab glide on retained tab swaps and disables it under prefers-reduced-motion", async () => {
    const originalMatchMedia = window.matchMedia;
    let reduced = false;
    window.matchMedia = vi.fn().mockImplementation((query: string) => ({
      matches: query === "(prefers-reduced-motion: reduce)" ? reduced : false,
      media: query,
      onchange: null,
      addListener: vi.fn(),
      removeListener: vi.fn(),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
      dispatchEvent: vi.fn(),
    }));

    try {
      const view = render(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="chat"
          showNotificationPermissionDialog={false}
        />,
      );

      // Forward swap: chat (0) -> connect (2)
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="connect"
          showNotificationPermissionDialog={false}
        />,
      );
      const connectContent = view.container.querySelector<HTMLElement>(
        '[data-retained-tab-pane="connect"] [data-app-shell-content="true"]',
      );
      expect(connectContent?.dataset.retainedTabGlide).toBe("forward");

      // Backward swap: connect (2) -> dashboard (1)
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="dashboard"
          showNotificationPermissionDialog={false}
        />,
      );
      const dashboardContent = view.container.querySelector<HTMLElement>(
        '[data-retained-tab-pane="dashboard"] [data-app-shell-content="true"]',
      );
      expect(dashboardContent?.dataset.retainedTabGlide).toBe("back");

      // Reduced motion: instant 0ms swap with zero glide attribute.
      reduced = true;
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot="feed"
          showNotificationPermissionDialog={false}
        />,
      );
      const feedContent = view.container.querySelector<HTMLElement>(
        '[data-retained-tab-pane="feed"] [data-app-shell-content="true"]',
      );
      expect(feedContent?.dataset.retainedTabGlide).toBeUndefined();

      view.unmount();
    } finally {
      window.matchMedia = originalMatchMedia;
    }
  });

  it("resets warmed peer slots after vault lock so re-unlock mounts only the active tab first", async () => {
    mountCounts.chatMounts = 0;
    mountCounts.oneMounts = 0;
    mountCounts.connectMounts = 0;
    mountCounts.feedMounts = 0;

    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        showNotificationPermissionDialog={false}
      />,
    );
    await screen.findByTestId("retained-chat-surface");

    // Visit Dashboard, Connect, and Feed so all four slots are warmed.
    for (const slot of ["dashboard", "connect", "feed", "chat"] as const) {
      view.rerender(
        <RetainedPrimaryTabDeck
          enabled
          activeSlot={slot}
          showNotificationPermissionDialog={false}
        />,
      );
      await screen.findByTestId(`retained-${slot === "dashboard" ? "one" : slot}-surface`);
    }
    expect(screen.getByTestId("retained-one-surface")).toBeInTheDocument();
    expect(screen.getByTestId("retained-connect-surface")).toBeInTheDocument();
    expect(screen.getByTestId("retained-feed-surface")).toBeInTheDocument();

    // Actual vault lock tears down the admitted inner deck.
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled={false}
        activeSlot={null}
        showNotificationPermissionDialog={false}
      />,
    );

    // Re-unlock on Chat: ONLY Chat may mount on the first unlocked render
    // (zero four-tab simultaneous recreation storm).
    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        showNotificationPermissionDialog={false}
      />,
    );
    expect(screen.getByTestId("retained-chat-surface")).toBeInTheDocument();
    expect(screen.queryByTestId("retained-one-surface")).toBeNull();
    expect(screen.queryByTestId("retained-connect-surface")).toBeNull();
    expect(screen.queryByTestId("retained-feed-surface")).toBeNull();
    view.unmount();
  });

  it("mounts ProtectedChatEntry inside the retained Chat slot with chatReturnTo only when Chat is active", async () => {
    mountCounts.protectedEntryReturnTos = [];
    const view = render(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="chat"
        ownerId="owner-a"
        chatReturnTo="/one"
        showNotificationPermissionDialog={false}
      />,
    );
    await screen.findByTestId("retained-chat-surface");
    expect(mountCounts.protectedEntryReturnTos.at(-1)).toBe("/one");

    view.rerender(
      <RetainedPrimaryTabDeck
        enabled
        activeSlot="dashboard"
        ownerId="owner-a"
        chatReturnTo="/one"
        showNotificationPermissionDialog={false}
      />,
    );
    await screen.findByTestId("retained-one-surface");
    expect(mountCounts.protectedEntryReturnTos.at(-1)).toBeNull();
    view.unmount();
  });
});

describe("retained deck admission across a session recheck", () => {
  const settled = {
    featureEnabled: true,
    nativePresentation: false,
    isVaultUnlocked: true,
    userId: "owner-a",
    isAuthenticated: true,
    authLoading: false,
    sessionVerificationRequired: false,
    admittedOwner: null,
  };

  it("admits a settled, unlocked owner", () => {
    expect(resolveRetainedDeckAdmission(settled)).toEqual({ enabled: true, admittedOwner: "owner-a" });
  });

  it("keeps the deck mounted while the same owner's session is rechecked", () => {
    const admitted = resolveRetainedDeckAdmission(settled).admittedOwner;
    expect(resolveRetainedDeckAdmission({ ...settled, authLoading: true, admittedOwner: admitted }).enabled).toBe(true);
    expect(
      resolveRetainedDeckAdmission({ ...settled, sessionVerificationRequired: true, admittedOwner: admitted }).enabled,
    ).toBe(true);
  });

  it("never admits during a recheck that no settled session preceded", () => {
    expect(resolveRetainedDeckAdmission({ ...settled, authLoading: true })).toEqual({ enabled: false, admittedOwner: null });
  });

  it("tears down on vault lock, sign-out, another owner, or native presentation", () => {
    const base = { ...settled, admittedOwner: "owner-a" };
    expect(resolveRetainedDeckAdmission({ ...base, isVaultUnlocked: false, authLoading: true }).enabled).toBe(false);
    expect(resolveRetainedDeckAdmission({ ...base, isAuthenticated: false }).enabled).toBe(false);
    expect(resolveRetainedDeckAdmission({ ...base, userId: "owner-b", authLoading: true }).enabled).toBe(false);
    expect(resolveRetainedDeckAdmission({ ...base, userId: null, authLoading: true }).enabled).toBe(false);
    expect(resolveRetainedDeckAdmission({ ...base, nativePresentation: true }).enabled).toBe(false);
    expect(resolveRetainedDeckAdmission({ ...base, featureEnabled: false }).enabled).toBe(false);
  });
});
