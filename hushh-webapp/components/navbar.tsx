// components/navbar.tsx
// Bottom pill navigation + onboarding theme control.

"use client";

import React, { useCallback, useEffect, useMemo, type CSSProperties } from "react";
import { usePathname, useRouter, useSearchParams } from "next/navigation";
import {
  BOTTOM_NAVIGATION_ICONS,
  Briefcase,
  BarChart3 as ChartBar,
  ChartColumnIncreasing as ChartLineUp,
  Database,
  Mail as EnvelopeSimple,
  FolderSearch as FolderSimple,
  MapPin,
  ShieldCheck,
  Store as Storefront,
  Table,
  UserRound as UserCircle,
  UsersRound as UsersThree,
  Wallet,
} from "@/components/icons";

import { clearFeedSearch } from "@/lib/feed/feed-search-memory";
import { resetFeedSearchView } from "@/lib/feed/feed-search-events";
import { useAuth } from "@/hooks/use-auth";
import { prefetchInternalRoute, requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { useSessionChromeSuppressed } from "@/lib/auth/use-session-chrome-suppression";
import { useConsentPendingSummaryCount } from "@/lib/consent/use-consent-pending-summary-count";
import { useFeedUnreadCount } from "@/lib/feed/use-feed-unread-count";
import { useKaiSession } from "@/lib/stores/finance-session-store";
import { getKaiChromeState } from "@/lib/navigation/finance-chrome-state";
import type { SegmentedPillOption } from "@hushh/morphy/ui";
import { BottomNavigationSurface } from "@/components/app-ui/bottom-navigation-surface";
import { KAI_MARKET_PATH, ROUTES } from "@/lib/navigation/routes";
import { cn } from "@/lib/utils";
import {
  BOTTOM_CHROME_COLUMN_CLASSNAME,
  BOTTOM_CHROME_INSET_CLASSNAME,
} from "@/components/app-ui/bottom-chrome-column";
import { useNativeNavigationColumn } from "@/lib/capacitor/native-navigation-column";
import { morphyToast as toast } from "@hushh/morphy/ui/morphy";
import { useVault } from "@/lib/vault/vault-context";
import {
  normalizeBottomNavPathname,
  resolveBottomNavActiveKey,
  resolveBottomNavAction,
  resolveBottomNavigationScope,
  resolveBottomNavOptionKeys,
  resolveBottomNavSpecialistOptionKeys,
  type AppBottomNavKey,
} from "@/lib/navigation/app-bottom-nav";
import { resolveAgentNavigationContextForPath } from "@/lib/navigation/agent-sections";
import { usePendingNavigationTarget } from "@/lib/interaction/interaction-intent-coordinator";
import { useNativeControlAppearance } from "@/lib/capacitor/native-control-appearance";
import { useNativeNavigation, NATIVE_NAVIGATION_TABS, type NativeNavigationTab } from "@/lib/capacitor/native-navigation";
import { useVoiceSurfaceMetadata } from "@/lib/finance/actions/voice-surface-metadata";

const BOTTOM_GAP_PX = 4;
const primaryTabs = resolveBottomNavOptionKeys(null, "one");

const BOTTOM_NAV_OPTION_META: Record<
  AppBottomNavKey,
  Omit<SegmentedPillOption, "badge">
> = {
  dashboard: {
    value: "dashboard",
    label: "Dashboard",
    ...BOTTOM_NAVIGATION_ICONS.dashboard,
    dataTourId: "nav-one-dashboard",
  },
  chat: {
    value: "chat",
    label: "One",
    ...BOTTOM_NAVIGATION_ICONS.chat,
    dataTourId: "nav-chat",
  },
  finance: {
    value: "finance",
    label: "Market",
    icon: ChartBar,
    dataTourId: "nav-market",
  },
  portfolio: {
    value: "portfolio",
    label: "Portfolio",
    icon: Wallet,
    dataTourId: "nav-portfolio",
  },
  analysis: {
    value: "analysis",
    label: "Analysis",
    icon: ChartLineUp,
    dataTourId: "nav-analysis",
  },
  connect: {
    value: "connect",
    label: "Connect",
    ...BOTTOM_NAVIGATION_ICONS.connect,
    dataTourId: "nav-connect",
  },
  "ria-home": {
    value: "ria-home",
    label: "Advisor",
    icon: Briefcase,
    dataTourId: "nav-ria-home",
  },
  clients: {
    value: "clients",
    label: "Clients",
    icon: UsersThree,
    dataTourId: "nav-ria-clients",
  },
  picks: {
    value: "picks",
    label: "Picks",
    icon: Table,
    dataTourId: "nav-ria-picks",
  },
  gmail: {
    value: "gmail",
    label: "Mail",
    icon: EnvelopeSimple,
    dataTourId: "nav-one-gmail",
  },
  email: {
    value: "email",
    label: "KYC",
    icon: ShieldCheck,
    dataTourId: "nav-one-email",
  },
  location: {
    value: "location",
    label: "Location",
    icon: MapPin,
    dataTourId: "nav-one-location",
  },
  guardian: {
    value: "guardian",
    label: "Access",
    icon: ShieldCheck,
    dataTourId: "nav-one-consent",
  },
  feed: {
    value: "feed",
    label: "Feed",
    ...BOTTOM_NAVIGATION_ICONS.feed,
    dataTourId: "nav-one-feed",
  },
  pkm: {
    value: "pkm",
    label: "Memory",
    icon: FolderSimple,
    dataTourId: "nav-one-pkm",
  },
  marketplace: {
    value: "marketplace",
    label: "Market",
    icon: Storefront,
    dataTourId: "nav-one-marketplace",
  },
  connected: {
    value: "connected",
    label: "Systems",
    icon: Database,
    dataTourId: "nav-one-systems",
  },
  profile: {
    value: "profile",
    label: "Profile",
    icon: UserCircle,
    dataTourId: "nav-profile",
  },
};

// Tab routes already warmed this session (see the prefetch effect).
const prefetchedTabHrefs = new Set<string>();

function navOptionForKey(
  key: AppBottomNavKey,
  pendingConsents: number | null,
  feedUnreadCount: number | null,
): SegmentedPillOption {
  const option = BOTTOM_NAV_OPTION_META[key];
  // Feed is the single notification home in the persistent navigation. Its
  // "Needs you" requests and unread feed_events overlap for several domains
  // but not all of them. Counts alone cannot calculate that union exactly, so
  // show the larger of the two: at least that many things wait, and nothing is
  // counted twice. The spoken name says each part. An unknown count adds nothing.
  if (key !== "feed") return option;
  const requests = pendingConsents ?? 0;
  const unread = feedUnreadCount ?? 0;
  const badge = Math.max(requests, unread);
  if (badge <= 0) return option;
  const badgeLabel = [
    requests > 0 ? `${requests} ${requests === 1 ? "request needs" : "requests need"} you` : null,
    unread > 0 ? `${unread} unread` : null,
  ].filter(Boolean).join(", ");
  return { ...option, badge, badgeLabel, badgeMax: 99 };
}

export const Navbar = ({
  shellNavigationHidden = false,
  layout = "fixed",
}: {
  /** Route-derived shell state; keeps route chrome out of individual pages. */
  shellNavigationHidden?: boolean;
  /** AppBottomShell owns positioning and motion for the persistent slot. */
  layout?: "fixed" | "slot";
}) => {
  const pathname = usePathname();
  const searchParams = useSearchParams();
  const router = useRouter();
  const pendingTarget = usePendingNavigationTarget();
  const { isAuthenticated } = useAuth();
  const { isVaultUnlocked } = useVault();
  const surface = useVoiceSurfaceMetadata();
  const nativeAppearance = useNativeControlAppearance();
  const pillRef = React.useRef<HTMLDivElement | null>(null);
  const bottomChromeVarsRef = React.useRef({
    fixedUi: "",
    routeGroupWidth: "",
  });
  const chromeState = useMemo(() => getKaiChromeState(pathname), [pathname]);
  const useOnboardingChrome = chromeState.useOnboardingChrome;
  // The persistent navigation is hidden while the session/setup shell is
  // deciding. Keep its presentation-only badge requests idle during that
  // interval so they cannot consume the connection pool needed by the gate.
  const chromeSuppressed = useSessionChromeSuppressed();
  const badgesAreVisible = !useOnboardingChrome && !chromeSuppressed;
  const pendingConsents = useConsentPendingSummaryCount({ enabled: badgesAreVisible });
  const feedUnreadCount = useFeedUnreadCount({ enabled: badgesAreVisible });

  const busyOperations = useKaiSession((s) => s.busyOperations);
  const setAgentNavigationContext = useKaiSession(
    (s) => s.setAgentNavigationContext,
  );
  const normalizedPathname = normalizeBottomNavPathname(pathname);
  const retainedTabRouteSet = useMemo(
    () =>
      new Set<string>([
        ROUTES.HOME,
        ROUTES.ONE_HOME,
        ROUTES.CONNECT,
        ROUTES.ONE_FEED,
      ]),
    [],
  );
  const onRetainedPrimaryTab =
    !useOnboardingChrome &&
    retainedTabRouteSet.has(normalizedPathname);

  useEffect(() => {
    if (!pathname) return;
    const agentContext = resolveAgentNavigationContextForPath(pathname);
    if (agentContext) {
      setAgentNavigationContext(agentContext);
    }
    if (
      pathname.startsWith(KAI_MARKET_PATH) ||
      pathname.startsWith(ROUTES.LEGACY_KAI_HOME)
    ) {
      useKaiSession.getState().setLastKaiPath(pathname);
      return;
    }
    if (pathname.startsWith("/ria")) {
      // Never record the onboarding wizard as the RIA entry path — otherwise an
      // established advisor who opens onboarding once (e.g. via profile "Edit
      // licence") gets sent back into the wizard on every later RIA open,
      // overriding the correct riaEntryRoute (switch → RIA_PROFILE) and causing the
      // onboarding→profile flash.
      const isOnboardingRoute =
        pathname === ROUTES.RIA_ONBOARDING ||
        pathname.startsWith(`${ROUTES.RIA_ONBOARDING}/`);
      if (!isOnboardingRoute) {
        useKaiSession.getState().setLastRiaPath(pathname);
      }
    }
  }, [pathname, setAgentNavigationContext]);
  const portfolioImportSurfaceActive = Boolean(
    busyOperations["portfolio_import_surface"],
  );
  const hideNavbar =
    portfolioImportSurfaceActive ||
    pathname?.startsWith(ROUTES.PHONE_MANDATE) ||
    pathname === ROUTES.DEVELOPERS ||
    pathname === ROUTES.RESEARCH ||
    Boolean(pathname?.startsWith(`${ROUTES.RESEARCH}/`)) ||
    pathname === ROUTES.BLOG ||
    Boolean(pathname?.startsWith(`${ROUTES.BLOG}/`));

  const bottomNavScope = useMemo(
    () => resolveBottomNavigationScope(normalizedPathname, null),
    [normalizedPathname],
  );

  const navOptions = useMemo<SegmentedPillOption[]>(() => {
    return primaryTabs.map((key) =>
      navOptionForKey(key, pendingConsents, feedUnreadCount),
    );
  }, [pendingConsents, feedUnreadCount]);

  // Warm every tab's route once the shell is up, so a tap resolves in about a
  // frame instead of showing the loading boundary while the segment loads.
  // Idle time only, once per destination.
  const tabHrefs = useMemo(
    () =>
      primaryTabs
        .map((key) => resolveBottomNavAction(key, bottomNavScope))
        .flatMap((action) => (action.type === "route" ? [action.href] : [])),
    [bottomNavScope],
  );
  useEffect(() => {
    if (!isVaultUnlocked || typeof window === "undefined") return;
    const pending = tabHrefs.filter(
      (href) =>
        !prefetchedTabHrefs.has(href) &&
        !(onRetainedPrimaryTab && retainedTabRouteSet.has(href)),
    );
    if (pending.length === 0) return;
    const run = () => {
      for (const href of pending) {
        prefetchedTabHrefs.add(href);
        prefetchInternalRoute(router, href);
      }
    };
    const idle = (window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    });
    if (idle.requestIdleCallback) {
      const id = idle.requestIdleCallback(run, { timeout: 1500 });
      return () => idle.cancelIdleCallback?.(id);
    }
    const id = window.setTimeout(run, 300);
    return () => window.clearTimeout(id);
  }, [isVaultUnlocked, onRetainedPrimaryTab, retainedTabRouteSet, router, tabHrefs]);

  React.useLayoutEffect(() => {
    const root = document.documentElement;
    const setBottomChromeVars = (fixedUi: string, routeGroupWidth: string) => {
      const previous = bottomChromeVarsRef.current;
      if (previous.fixedUi !== fixedUi) {
        root.style.setProperty("--app-bottom-fixed-ui", fixedUi);
        previous.fixedUi = fixedUi;
      }
      if (previous.routeGroupWidth !== routeGroupWidth) {
        root.style.setProperty(
          "--app-bottom-route-group-width",
          routeGroupWidth,
        );
        previous.routeGroupWidth = routeGroupWidth;
      }
    };

    // When the bottom nav is genuinely gone for this context (unauthenticated,
    // onboarding chrome, no nav options, or explicitly hidden by the shell),
    // collapse the reserved height to 0.
    if (
      !isAuthenticated ||
      useOnboardingChrome ||
      navOptions.length === 0 ||
      shellNavigationHidden ||
      hideNavbar
    ) {
      setBottomChromeVars("0px", "58px");
      return;
    }

    const el = pillRef.current;
    if (!el) {
      // The navbar can be temporarily unmounted while the shell changes context,
      // which also hides the agent bar that consumes --app-bottom-fixed-ui. Do NOT
      // zero the reserved height here: when the navbar remounts this effect's
      // other deps may be unchanged, so it would not
      // re-measure and the stale 0px would collapse the agent bar onto the nav.
      // Preserve the last measured value until a real measurement runs.
      return;
    }

    const update = () => {
      const rect = el.getBoundingClientRect();
      const height = Math.max(0, rect.height);
      const px = Math.round(height + BOTTOM_GAP_PX);
      setBottomChromeVars(`${px}px`, `${Math.round(rect.width)}px`);
    };

    update();
    const ro =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(() => update())
        : null;
    ro?.observe(el);

    window.addEventListener("resize", update, { passive: true });
    return () => {
      ro?.disconnect();
      window.removeEventListener("resize", update);
    };
  }, [
    isAuthenticated,
    navOptions.length,
    useOnboardingChrome,
    hideNavbar,
    shellNavigationHidden,
  ]);

  const routeActiveNav = resolveBottomNavActiveKey(
    normalizedPathname,
    bottomNavScope,
    searchParams,
  );
  const optimisticNav = useMemo(() => {
    if (!pendingTarget) return null;
    const target = new URL(pendingTarget, "https://app.invalid");
    const pendingKey = resolveBottomNavActiveKey(
      target.pathname,
      bottomNavScope,
      target.searchParams,
    );
    return navOptions.some((option) => option.value === pendingKey)
      ? pendingKey
      : null;
  }, [bottomNavScope, pendingTarget, navOptions]);
  const activeNav = (optimisticNav ?? routeActiveNav) as AppBottomNavKey;

  // Tabs that are already mounted swap on touch-down. Anything that loads a
  // route or may ask a question first waits for the completed tap.
  const saving = Boolean(busyOperations["portfolio_save"]);
  const reviewing = Boolean(busyOperations["portfolio_review_active"]);
  const reviewDirty = reviewing && Boolean(busyOperations["portfolio_review_dirty"]);
  const swapsOnPress = useCallback((value: string) => {
    if (!onRetainedPrimaryTab || saving || reviewing) return false;
    const action = resolveBottomNavAction(value as AppBottomNavKey, "one");
    return action.type === "route" && retainedTabRouteSet.has(action.href);
  }, [onRetainedPrimaryTab, saving, reviewing, retainedTabRouteSet]);

  const navigateTo = useCallback((value: string) => {
    if (saving) {
      toast.info("Saving to vault. Please wait until encryption completes.");
      return;
    }

    if (
      reviewDirty &&
      !window.confirm(
        "You have unsaved portfolio changes. Leaving now will discard them.",
      )
    ) {
      return;
    }

    const key = value as AppBottomNavKey;
    const action = resolveBottomNavAction(
      key,
      resolveBottomNavSpecialistOptionKeys(bottomNavScope).includes(key)
        ? bottomNavScope
        : "one",
    );
    if (action.type === "route") {
      if(action.href === "/one/feed"){clearFeedSearch();resetFeedSearchView();}
      const nextAgentContext = resolveAgentNavigationContextForPath(
        action.href,
      );
      if (nextAgentContext) {
        setAgentNavigationContext(nextAgentContext);
      }
      // Tab switches swap in place immediately: no fade out,
      // no fade in. The full envelope faded the old screen out at once and
      // left an empty page (the null loading boundary) until the new route
      // resolved: 180 to 621 ms before the next tab was readable on a Galaxy
      // S24 Ultra, 2026-09-22. The routes are prefetched below, so the new
      // screen is ready by the time the tap lands.
      requestInternalAppNavigation({
        href: action.href,
        scroll: false,
        source: "tap",
        transitionMode: "contextual",
        ...(key !== activeNav ? { feedback: "selection" as const } : {}),
      });
    }
  }, [activeNav, bottomNavScope, reviewDirty, saving, setAgentNavigationContext]);

  const nativeColumn = useNativeNavigationColumn(pillRef,
    layout === "slot" && nativeAppearance !== null && isAuthenticated && !hideNavbar && !useOnboardingChrome && !shellNavigationHidden);
  const { ready, reserved, height } = useNativeNavigation({
    column: nativeColumn,
    enabled: layout === "slot" && nativeAppearance !== null,
    visible: isAuthenticated && isVaultUnlocked && !useOnboardingChrome &&
      !hideNavbar && !shellNavigationHidden && !chromeSuppressed,
    interactionEnabled: !surface?.interactionLayer?.blocksUnderlyingActions,
    selected: NATIVE_NAVIGATION_TABS.includes(activeNav as NativeNavigationTab)
      ? activeNav as NativeNavigationTab : "none",
    feedAttention: (pendingConsents ?? 0) > 0 || (feedUnreadCount ?? 0) > 0,
    appearance: nativeAppearance?.appearance ?? "light",
    accentHex: nativeAppearance?.accentHex ?? "",
    foregroundHex: nativeAppearance?.foregroundHex ?? "",
    onSelect: navigateTo,
  });

  const pill = useMemo(() => (
    <BottomNavigationSurface
      native={{ ready, reserved, height }}
      value={activeNav}
      options={navOptions}
      onValueChange={navigateTo}
      selectOnPress={swapsOnPress}
    />
  ), [ready, reserved, height, activeNav, navOptions, navigateTo, swapsOnPress]);

  if (shellNavigationHidden || hideNavbar || useOnboardingChrome || !isAuthenticated || navOptions.length === 0) {
    return null;
  }

  return (
    <nav
      data-app-bottom-nav
      data-ui-role="bottom-tab-bar"
      data-ambient-chrome-ignore
      className={cn(
        layout === "slot"
          ? "flex w-full justify-center"
          : cn(
              "fixed inset-x-0 flex justify-center transform-gpu",
              BOTTOM_CHROME_INSET_CLASSNAME,
            ),
        layout === "fixed" && (isVaultUnlocked ? "z-[120]" : "z-[505]"),
        // No breakpoint gate here. The bottom pill IS the primary navigation on
        // every viewport — there is no desktop/sidebar nav that takes over at
        // `lg`, so hiding it above 1024px leaves signed-in users with no way to
        // reach One / Connect / Feed at all.
        "pointer-events-none",
      )}
      style={
        layout === "fixed"
          ? ({
              bottom:
                "calc(max(var(--app-safe-area-bottom-effective), 0.625rem) + var(--app-bottom-chrome-lift, 0px))",
            } as CSSProperties)
          : undefined
      }
    >
      {/* The shared bottom chrome column: the pill fills it edge to edge, so
          it and the "Talk to One" bar above it share both edges. No route or
          viewport arithmetic here; the shell owns the width. */}
      <div
        data-testid="app-bottom-nav-frame"
        className={cn(
          "pointer-events-none mx-auto flex justify-center",
          BOTTOM_CHROME_COLUMN_CLASSNAME,
        )}
      >
        <div
          className={cn(
            "relative flex w-full items-stretch justify-center gap-2",
            "pointer-events-none",
          )}
          ref={pillRef}
        >
          {pill}
        </div>
      </div>
    </nav>
  );
};
