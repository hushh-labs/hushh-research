export interface TopShellTab {
  value: string;
  label: string;
  /** Optional tighter visual label rendered below `sm` while preserving full accessible label. */
  compactLabel?: string;
  /** Optional numeric badge count (e.g. pending invitations) rendered beside the tab label. */
  badge?: number;
  href: string;
  voiceControlId?: string;
}

import { buildKaiMarketRoute, ROUTES } from "@/lib/navigation/routes";
import {
  activeRiaRouteTabFromPath,
  RIA_ROUTE_TABS,
} from "@/lib/navigation/ria-route-tabs";

export type TopShellTabSetId =
  "location" | "connect" | "finance" | "memory" | "consent" | "ria" | "public";

export interface TopShellTabDefinition {
  id: TopShellTabSetId;
  label: string;
  queryParam: "view" | "tab" | null;
  defaultValue: string;
  tabs: readonly TopShellTab[];
}

export interface TopShellTabSet {
  /** Signed-in hubs share one canonical TopShellTabs primitive and local controlled pagers. */
  id: TopShellTabSetId | "wallet" | "vault" | "calendar" | "connect-views" | "files" | "gmail-workspace" | "feed" | "goals";
  label: string;
  queryParam: "view" | "tab" | null;
  activeValue: string;
  tabs: readonly TopShellTab[];
}

/** Local Connect views share labels/identity across DOM and native controls. */
export function connectViewTabs(activeValue: string, connectionsLabel = "My connections"): TopShellTabSet {
  const compactConnectionsLabel = connectionsLabel.replace(/^My connections\b/i, "Connections");
  return { id: "connect-views", label: "Connection views", queryParam: null, activeValue, tabs: [
    {
      value: "connections",
      label: connectionsLabel,
      compactLabel: compactConnectionsLabel !== connectionsLabel ? compactConnectionsLabel : undefined,
      href: ROUTES.CONNECT,
      voiceControlId: "one-connect-connections",
    },
    { value: "discover", label: "Find people", href: ROUTES.CONNECT, voiceControlId: "one-connect-discovery" },
  ] };
}

/** Unified web Connect top-level switcher: Connections, Find people, and Circles in one bar. */
export function connectUnifiedTabs(activeValue: string, connectionsLabel = "Connections"): TopShellTabSet {
  const views = connectViewTabs(activeValue, connectionsLabel);
  return {
    ...views,
    tabs: [
      ...views.tabs,
      { value: "circles", label: "Circles", href: `${ROUTES.CONNECT}?tab=circles`, voiceControlId: "one-connect-circles" },
    ],
  };
}

const RIA_TOP_SHELL_TABS: readonly TopShellTab[] = RIA_ROUTE_TABS.map(
  ({ id, label, href }) => ({ value: id, label, href }),
);

/**
 * Returns the preceding route-owned tab, if the current tab has one. This is
 * intentionally derived from the shared tab registry rather than browser
 * history so a deep-linked workspace still has deterministic back behavior.
 */
export type PublicKnowledgeTab = "research" | "blog" | "developers";
export type MemoryTab = "files" | "vault" | "sharing";

export function buildMemoryTabRoute(tab: MemoryTab, searchParams?: Pick<URLSearchParams, "toString">): string {
  const params = new URLSearchParams(searchParams?.toString());
  params.set("tab", tab);
  params.delete("category");
  if (params.get("panel") === "my-data") params.delete("panel");
  if (params.get("detail") === "sharing") params.delete("detail");
  return `${ROUTES.PKM}?${params.toString()}`;
}

export type ConsentCenterTab =
  "requests" | "active" | "history" | "connections";

export function buildPublicKnowledgeRoute(tab: PublicKnowledgeTab): string {
  return `${ROUTES.WELCOME}?tab=${tab}`;
}

/**
 * A Consent Center tab switch deliberately drops list/search/detail state.
 * Keep only the route-owned advisor context and a verified in-app return link.
 */
export function buildConsentCenterTabRoute(
  tab: ConsentCenterTab,
  searchParams: URLSearchParams,
): string {
  const params = new URLSearchParams({ tab });
  if (
    searchParams.get("actor") === "ria" &&
    searchParams.get("view") === "outgoing"
  ) {
    params.set("actor", "ria");
    params.set("view", "outgoing");
  }
  const from = searchParams.get("from");
  if (from?.startsWith("/") && !from.startsWith("//")) {
    params.set("from", from);
  }
  return `${ROUTES.CONSENTS}?${params.toString()}`;
}

/**
 * The only authored contextual-tab registry. The fixed top shell and the
 * corresponding route bodies consume these same definitions so labels,
 * values, query parameters, and destinations cannot drift apart.
 */
export const TOP_SHELL_TAB_REGISTRY = {
  location: {
    id: "location",
    label: "Location",
    queryParam: "view",
    defaultValue: "now",
    tabs: [
      // Keep the authored value `now` so existing links and Kai's
      // `location.open_now` action continue resolving.
      { value: "now", label: "Now", href: "/one/location" },
      {
        value: "people",
        label: "People",
        href: "/one/location?view=people",
      },
      { value: "links", label: "Links", href: "/one/location?view=links" },
    ],
  },
  connect: {
    id: "connect",
    label: "Connect",
    queryParam: "tab",
    defaultValue: "all",
    tabs: [
      { value: "all", label: "Connections", href: "/one/connect?tab=all" },
      {
        value: "circles",
        label: "Circles",
        href: "/one/connect?tab=circles",
      },
    ],
  },
  finance: {
    id: "finance",
    label: "Finance",
    queryParam: "tab",
    defaultValue: "market",
    tabs: [
      {
        value: "market",
        label: "Market",
        href: buildKaiMarketRoute("market"),
      },
      {
        value: "portfolio",
        label: "Portfolio",
        href: buildKaiMarketRoute("portfolio"),
      },
      {
        value: "analysis",
        label: "Stocks",
        href: buildKaiMarketRoute("analysis"),
      },
    ],
  },
  memory: {
    id: "memory",
    label: "Memory",
    queryParam: "tab",
    defaultValue: "files",
    tabs: [
      { value: "files", label: "Files", href: buildMemoryTabRoute("files") },
      { value: "vault", label: "Vault & Secrets", compactLabel: "Vault", href: buildMemoryTabRoute("vault") },
      { value: "sharing", label: "Sharing", href: buildMemoryTabRoute("sharing") },
    ],
  },
  consent: {
    id: "consent",
    label: "Access",
    queryParam: "tab",
    defaultValue: "requests",
    tabs: [
      {
        value: "requests",
        label: "Requests",
        href: `${ROUTES.CONSENTS}?tab=requests`,
      },
      {
        value: "active",
        label: "Shared",
        href: `${ROUTES.CONSENTS}?tab=active`,
      },
      {
        value: "history",
        label: "History",
        href: `${ROUTES.CONSENTS}?tab=history`,
      },
    ],
  },
  ria: {
    id: "ria",
    label: "RIA workspace",
    queryParam: null,
    // `/ria` is a compatibility redirect; Profile is the actual first tab.
    defaultValue: "profile",
    tabs: RIA_TOP_SHELL_TABS,
  },
  public: {
    id: "public",
    label: "Explore",
    queryParam: "tab",
    defaultValue: "research",
    tabs: [
      {
        value: "research",
        label: "Research",
        href: buildPublicKnowledgeRoute("research"),
      },
      { value: "blog", label: "Blog", href: buildPublicKnowledgeRoute("blog") },
      {
        value: "developers",
        label: "Developers",
        href: buildPublicKnowledgeRoute("developers"),
      },
    ],
  },
} as const satisfies Record<TopShellTabSetId, TopShellTabDefinition>;

export function resolveRegisteredTopShellTabValue(
  definition: TopShellTabDefinition,
  value: string | null | undefined,
): string {
  const normalized =
    definition.id === "finance" && value === "stocks" ? "analysis" : (value ?? null);
  return resolveSelection(
    definition.tabs,
    normalized,
    definition.defaultValue,
  );
}

function splitRouteKey(routeKey: string): {
  pathname: string;
  searchParams: URLSearchParams;
} {
  const [pathnameWithHash, query = ""] = String(routeKey ?? "").split("?", 2);
  const rawPathname = (pathnameWithHash ?? "").split("#", 1)[0] || "/";
  // Capacitor's static export serves directory routes with a trailing slash.
  // Normalize before matching the authored registry so iOS/Android resolve the
  // same fixed tab shell as Next's non-static web router.
  const pathname =
    rawPathname === "/" ? "/" : rawPathname.replace(/\/+$/, "") || "/";
  return {
    pathname,
    searchParams: new URLSearchParams(query.split("#", 1)[0]),
  };
}

function resolveSelection(
  tabs: readonly TopShellTab[],
  value: string | null,
  fallback: string,
): string {
  return tabs.some((tab) => tab.value === value) ? (value as string) : fallback;
}

/**
 * Resolves the contextual tab group that remains in the fixed top shell.
 * Location, Connect, Finance, Consent Center, and RIA render their registered
 * tabs in their route bodies beneath their module headers so the local
 * hierarchy stays intact while retaining shared tab/swipe state.
 */
export function resolveTopShellTabSet(routeKey: string): TopShellTabSet | null {
  return resolvePublicKnowledgeTopShellTabSet(routeKey);
}

export interface RiaRouteTabSetOptions {
  /**
   * Picks is an RIA-only surface. Navigation that knows the person is not a
   * verified advisor passes `false` so the tab is not offered at all.
   */
  includePicks?: boolean;
}

/**
 * The one place the RIA tab options apply. The visible tab strip and the
 * shell's swipe model both go through it, so a tab that is not offered can be
 * neither seen nor swiped into. A person already on Picks (a link, Search or
 * One) still sees where they are; the page's verification gate explains the
 * lock. Other tab sets pass through unchanged.
 */
export function applyRiaTabOptions(
  tabSet: TopShellTabSet,
  options: RiaRouteTabSetOptions = {},
): TopShellTabSet {
  if (
    tabSet.id !== TOP_SHELL_TAB_REGISTRY.ria.id ||
    (options.includePicks ?? true) ||
    tabSet.activeValue === "picks"
  ) {
    return tabSet;
  }
  return { ...tabSet, tabs: tabSet.tabs.filter((tab) => tab.value !== "picks") };
}

export function resolveRiaRouteTabSet(
  routeKey: string,
  options: RiaRouteTabSetOptions = {},
): TopShellTabSet | null {
  const { pathname } = splitRouteKey(routeKey);

  if (
    pathname === ROUTES.RIA_HOME ||
    pathname === ROUTES.RIA_PROFILE ||
    pathname.startsWith(`${ROUTES.RIA_CLIENTS}/`) ||
    pathname === ROUTES.RIA_CLIENTS ||
    pathname.startsWith(`${ROUTES.RIA_PICKS}/`) ||
    pathname === ROUTES.RIA_PICKS
  ) {
    const definition = TOP_SHELL_TAB_REGISTRY.ria;
    return applyRiaTabOptions(
      { ...definition, activeValue: activeRiaRouteTabFromPath(pathname) },
      options,
    );
  }

  return null;
}

/**
 * Public knowledge routes use the same fixed AppTopShell tab contract as
 * Location and Finance. Their standalone route policy still suppresses the
 * signed-in bottom shell; this only gives the top tab row one owner.
 */
export function resolvePublicKnowledgeTopShellTabSet(
  routeKey: string,
): TopShellTabSet | null {
  const { pathname: normalizedPathname, searchParams } =
    splitRouteKey(routeKey);
  const definition = TOP_SHELL_TAB_REGISTRY.public;
  const requestedHomeTab = searchParams.get(definition.queryParam);
  const activeValue =
    normalizedPathname === ROUTES.WELCOME &&
    definition.tabs.some((tab) => tab.value === requestedHomeTab)
      ? requestedHomeTab
      : normalizedPathname === ROUTES.RESEARCH
        ? "research"
        : normalizedPathname === ROUTES.BLOG
          ? "blog"
          : normalizedPathname === ROUTES.DEVELOPERS
            ? "developers"
            : null;

  return activeValue ? { ...definition, activeValue } : null;
}
