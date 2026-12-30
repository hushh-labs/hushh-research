import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

const WEBAPP_ROOT = path.resolve(__dirname, "../..");

function read(relativePath: string) {
  return fs.readFileSync(path.join(WEBAPP_ROOT, relativePath), "utf8");
}

describe("Top app bar responsive contract", () => {
  it("keeps the persona pill affordances visible on mobile and tablet", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain("TOP_SHELL_TITLE_PILL_CLASSNAME");
    expect(source).not.toContain("hidden shrink-0 text-current sm:inline-flex");
    expect(source).not.toContain(
      "hidden h-1.5 w-1.5 shrink-0 rounded-full sm:inline-block",
    );
    expect(source).not.toContain(
      "hidden h-4 w-4 shrink-0 text-current/70 transition-colors group-hover:text-current sm:inline-block",
    );
    expect(source).toContain('className="shrink-0 text-current"');
    expect(source).toContain(
      'className="h-4 w-4 shrink-0 text-current/70 transition-colors group-hover:text-current"',
    );
  });

  it("keeps persona switching scoped to canonical Kai routes", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const switcherScope = source.slice(
      source.indexOf("function isPersonaSwitchTopBarRoute"),
      source.indexOf("function normalizeTopBarPathname"),
    );

    expect(source).toContain("function normalizeTopBarPathname");
    expect(switcherScope).toContain("normalized === KAI_MARKET_PATH");
    expect(switcherScope).toContain(
      "normalized.startsWith(`${KAI_MARKET_PATH}/`)",
    );
    expect(switcherScope).not.toContain("LEGACY_KAI_HOME");
    expect(switcherScope).not.toContain("RIA_HOME");
    expect(source).not.toContain("isProfileTopBarRoute(normalized)");
    expect(source).toContain("function isProfileTopBarRoute");
    expect(source).toContain(
      "centerTitle.interactive && canShowPersonaSwitcher",
    );
    expect(source).toContain("function roleSwitcherLabel");
    expect(source).toContain('label: "Profile"');
    expect(source).toContain("icon: UserRound");
    expect(source).toContain(
      'pathname === ROUTES.RIA_ONBOARDING && target === "investor"',
    );
    expect(source).toContain("openPersonaRoute(nextRoute);");
    expect(source).not.toContain("router.push(");
  });

  it("owns route-provided tabs inside the single AppTopShell", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const tabs = read("components/app-ui/top-shell-tabs.tsx");
    const providers = read("app/providers.tsx");

    expect(source).not.toContain("AgentSectionDropdown");
    expect(source).not.toContain("WorkspaceTopTabs");
    expect(source).not.toContain('data-testid="top-app-bar-ria-cluster"');
    expect(source).not.toContain("const isRiaOnboardingScope");
    expect(source).not.toContain("const isRiaScope");
    expect(source).not.toContain("useKaiBottomChromeVisibility");
    expect(source).not.toContain("bottom-chrome-progress");
    expect(source).not.toContain("topChromeHideProgress");
    expect(source).not.toContain("topChromeTransform");
    expect(source).not.toContain("topShellHeaderTransform");
    expect(source).not.toContain("topShellTabsTransform");
    expect(source).toContain('data-testid="top-app-bar-header"');
    expect(source).toContain('data-testid="top-app-bar-tabs"');
    expect(source).toContain("export function AppTopShell");
    expect(source).toContain("<AmbientChromeMask");
    expect(source).toContain('edge="top"');
    expect(source).toContain("data-ambient-chrome-ignore");
    expect(source).not.toContain("bar-glass bar-glass-top");
    expect(source).toContain("ambient-chrome-top-foreground");
    expect(source).toContain("top-shell-ambient-ink");
    expect(source).toContain("<TopShellTabs tabSet={model.tabs} />");
    expect(source).not.toContain("resolveTopShellTabSet(");
    expect(tabs).toContain('role="tablist"');
    expect(tabs).toContain('role="tab"');
    expect(tabs).toContain(
      'tabSet.id === "ria" ? `ria_route_tab_${tab.value}`',
    );
    expect(tabs).toContain("aria-controls={topShellTabDomId");
    expect(tabs).toContain('event.key === "ArrowRight"');
    expect(tabs).toContain('event.key === "Home"');
    expect(tabs).toContain(
      "setTopShellTabSwipeState(tabSet.id, index, false);",
    );
    expect(tabs).toContain(
      "calc(var(${topShellTabSwipePositionVariable(tabSet.id)}, ${activeIndex}) * 100%)",
    );
    expect(tabs).not.toContain(": `translate3d(${activeIndex * 100}%, 0, 0)`");
    expect(source).not.toContain("topChromeHideDistance");
    expect(source).toContain('data-testid="app-top-shell-layout"');
    expect(source).not.toContain("max-xl:hidden");
    expect(source).not.toContain('aria-label="Search or ask One"');
    expect(source).toContain(
      '"calc(var(--top-inset) + var(--top-systembar-row-gap))"',
    );
    expect(source).not.toContain('height: "var(--top-shell-reserved-height)"');
    expect(source).not.toContain(
      '"pointer-events-none relative flex h-full w-full flex-col justify-end"',
    );
    expect(providers).toContain(
      "Keep persistent top chrome outside the route Suspense",
    );
    const mounts = [...providers.matchAll(/<AppTopShell\b[^>]*\/>/g)];
    expect(mounts).toHaveLength(1);
    const [mount] = mounts;
    expect(mount[0]).toContain("model={topShellModel}");
    expect(mount[0]).toContain("key={interfaceRevision}");
    const shellRoot = providers.indexOf('data-app-shell-root="true"');
    expect(shellRoot).toBeGreaterThan(-1);
    expect(mount.index).toBeGreaterThan(shellRoot);
    expect(mount.index).toBeLessThan(providers.indexOf("<Suspense", shellRoot));
    expect(providers).not.toContain("KaiCommandBarGlobal");
    expect(providers).toContain("const topShellScrollResetKey =");
    expect(providers).toContain("topShellModel.tabs.activeValue");
    expect(providers).toContain("useScrollReset(topShellScrollResetKey");
    expect(providers).toContain("useRevealBottomChromeOnNavigation(topShellScrollResetKey, profilePaneOpen);");
    expect(providers).not.toContain("<TopAppBar />");
  });

  it("renders signed-in hubs and public knowledge tabs as one segmented strip", () => {
    // Finance used to take the underline arm while Connect and Consent took
    // the segmented pill; one signed-in shell, one tab style.
    const tabs = read("components/app-ui/top-shell-tabs.tsx");
    const branch = tabs.slice(
      tabs.indexOf("const usesModuleSegmentedTabs ="),
      tabs.indexOf("const usesCompactLabels"),
    );
    for (const id of ["location", "connect", "consent", "finance", "ria", "public"]) {
      expect(branch).toContain(`tabSet.id === "${id}"`);
    }
  });

  it("keeps the top-shell scroll lifecycle stable across route swaps", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const effectStart = source.indexOf("const hasBackControlRef");
    const effectEnd = source.indexOf(
      "  useEffect(() => {",
      source.indexOf("  }, []);", effectStart) + 1,
    );
    const scrollLifecycle = source.slice(effectStart, effectEnd);

    expect(scrollLifecycle).toContain("[data-app-shell-root=\"true\"]");
    expect(scrollLifecycle).toContain("nextScrollRoot");
    expect(scrollLifecycle).toContain("attach();");
    expect(scrollLifecycle).toContain("  }, []);");
    expect(scrollLifecycle).not.toContain("}, [model.mode, pathname]);");
  });

  it("does not duplicate Location tabs inside the route body", () => {
    const locationHub = read(
      "components/one-location/redesign/location-redesign-hub.tsx",
    );

    expect(locationHub).not.toContain("<LocationLocalTabs");
    expect(locationHub).toContain("LOCATION_HUB_TAB_PARAM");
    expect(locationHub).toContain("<SwipeViews");
  });

  it("uses deterministic breadcrumb parents instead of browser history for top-bar back", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const back = read("lib/navigation/top-shell-back.ts");
    const edgeBack = read("components/app-ui/app-edge-back-gesture.tsx");

    expect(source).toContain("import { navigateTopShellBack }");
    expect(source).toContain("const handleTopShellBack");
    expect(source).toContain("onBack={handleTopShellBack}");
    expect(read("components/app-ui/native-shell-back.tsx")).toContain("onClick={onBack}");
    expect(back).toContain("resolveTopShellBreadcrumb");
    // In-place closes are exercised in top-shell-back.test.ts. Keep both
    // callers delegated to that owner without copying its branch conditions.
    expect(back).toContain('return action(breadcrumb.backHref, "replace")');
    expect(back).toContain("params.navigate(gone ?");
    expect(source).toContain('replace: action.mode === "replace"');
    expect(source).toContain('source: "back"');
    // The resolver owns whether back is a screen change or an in-place close.
    // Both call sites pass its answer through; neither hardcodes a mode.
    expect(back).toContain('? "contextual"');
    expect(source).toContain("transitionMode: action.transitionMode");
    expect(edgeBack).toContain("requestInternalAppNavigation({");
    expect(edgeBack).toContain('source: "native_back"');
    expect(edgeBack).toContain("transitionMode: action.transitionMode");
    expect(source).not.toContain("router.back();");
  });

  it("never clips the back button's circle at the header's left edge", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    // The entire target stays inside the authored content frame. Collapse
    // clips vertically only, preserving focus/pressed paint at its edge.
    expect(read("components/app-ui/native-shell-back.tsx")).not.toContain("-ml-3.5");
    const headerStart = source.indexOf('data-testid="top-app-bar-header"');
    const headerOpen = source.slice(headerStart, source.indexOf(">", source.indexOf("}}", headerStart)));
    expect(headerOpen).toContain('overflowX: "visible"');
    expect(headerOpen).toContain('overflowY: "clip"');
  });

  it("preserves the reserved back slot without duplicating agent navigation", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain('data-testid="top-app-bar-nav-slot"');
    expect(source).toContain("resolveCommonRouteBreadcrumb");
    expect(source).not.toContain("AgentSectionDropdown");
  });

  it("uses the shared Back visibility policy", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain("showsTopShellBackArrow(normalizedPathname, topShellBreadcrumb)");
    expect(source).toContain("{showBackArrow ? (");
    expect(source).not.toContain("{topShellBreadcrumb && !topShellBreadcrumb.hideBack ? (");
  });

  it("renders the One home brand in the left slot without duplicating navigation", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain("const showOneHomeBrand");
    expect(source).toContain('model.brand === "one"');
    expect(source).toContain('data-testid="top-app-bar-one-brand"');
    expect(source).toContain('aria-label="One."');
    expect(source).toContain("app-accent-hero-from");
    expect(source).toContain("text-current");
    expect(source).not.toContain("AgentSectionDropdown");
    expect(source).not.toContain("<ActivityInbox");
    expect(source).not.toContain("<ConsentInboxDropdown");
    expect(source).not.toContain("<DebateTaskCenter");
  });

  it("keeps Search in the shared bottom navigation instead of the top bar", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).not.toContain('aria-label="Search"');
    expect(source).not.toContain("Search 🔍");
  });

  it("keeps the rightmost signed-in Profile action in the shared top bar", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const profileAction = read("components/app-ui/open-profile-action.tsx");

    expect(source).not.toContain("WorkspaceTopTabs");
    expect(source).toContain("<OpenProfileAction");
    expect(profileAction).toContain('aria-label="Open Profile"');
    expect(profileAction).toContain('requestProfilePaneOpen("tap", event.currentTarget)');
    // The avatar opens the shared right-side pane. The dedicated Profile route
    // remains available for deep links and nested settings, but shell entry is
    // an in-place presentation so the owner can return with the same gesture.
    expect(source).not.toContain("href: profileOpenHref");
    expect(source).not.toContain("const profileOpenHref");
    expect(source).not.toContain("onClick={() => router.push(ROUTES.PROFILE)}");

    expect(profileAction).toContain("<AvatarImage");
    expect(profileAction).toContain("<AvatarFallback");
    expect(source).not.toContain('aria-label="Open Connect"');
  });

  it("uses primary header visibility for top-bar title handoff", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain("primaryHeaderOutOfView");
    expect(source).toContain(
      '[data-slot="page-header"][data-page-primary="true"]',
    );
    expect(source).toContain("function isPrimaryHeaderOutOfView");
    expect(source).toContain(
      "header.getBoundingClientRect().bottom <= readTopShellReservedHeight()",
    );
    expect(source).toContain("'[data-testid=\"app-top-shell-layout\"]'");
    expect(source).toContain("shell?.getBoundingClientRect().height");
    expect(source).not.toContain(
      'getPropertyValue("--top-shell-reserved-height");\n  const value = Number.parseFloat(raw);',
    );
    expect(source).toContain("new MutationObserver(scheduleHeaderRefresh)");
    expect(source).toContain("getScrolledRouteTitle(pathname)");
    expect(source).toContain('label: "One"');
    expect(source).not.toContain('label: "Location", icon: MapPin');
    expect(source).toContain("const tabsOnlyChrome");
    expect(source).toContain("topChromeFullyCollapsed");
    expect(source).toContain("resolveTopChromeScrollProgress({");
    expect(source).toContain("previousY: lastScrollY");
    expect(source).not.toContain(
      'model.mode === "bar-with-tabs" && primaryHeaderOutOfView;',
    );
    expect(source).toContain(
      "data-top-app-bar-tabs-only={tabsOnlyChrome || undefined}",
    );
    expect(source).toContain('"calc(var(--top-inset) + var(--top-tabs-h))"');
    expect(source).toContain(
      'paddingTop: tabsOnlyChrome ? "var(--top-inset)" : "0px"',
    );
  });

  it("never swaps a nested route's trail for the scroll-collapsed chip", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const scrolledTitles = source.slice(
      source.indexOf("function getScrolledRouteTitle"),
      source.indexOf("function routeForPersona"),
    );

    // The trail decides first; the chip only fills a bar without one.
    expect(source).toContain("resolveTopShellTitleSlot(");
    expect(source).toContain('const hasBreadcrumbTrail = titleSlot.kind === "trail";');
    expect(source).not.toContain(
      "const hasBreadcrumbTrail = !centerTitle && breadcrumbTrailItems.length > 0;",
    );
    // Memory's folder chip and Mail's envelope chip are gone for good.
    for (const route of [
      "ROUTES.PKM",
      "ROUTES.GMAIL",
      "ROUTES.CONNECTED_SYSTEMS",
      "ROUTES.CONSENTS",
      "ROUTES.ONE_KYC",
    ]) {
      expect(scrolledTitles).not.toContain(`pathname === ${route}`);
    }
    expect(scrolledTitles).not.toContain("FolderSearch");
  });

  it("keeps Memory's accessible heading and Mail's shared-shell workspace title", () => {
    expect(read("app/one/pkm/page.tsx")).toContain(
      '<PkmSettingsShell title="Memory" titleRole="agent" titleVisuallyHidden shellWidth="agent">',
    );
    const recentMemory = read("app/one/pkm/recent/page.tsx");
    expect(recentMemory).toContain("<ClientRedirect to={ROUTES.PKM} />");
    expect(recentMemory).not.toContain("Recently learned");
    expect(read("components/profile/pkm-settings-shell.tsx")).toContain(
      "titleVisuallyHidden={titleVisuallyHidden}",
    );
    expect(read("components/profile/pkm-settings-shell.tsx")).toContain(
      "titleRole={titleRole}",
    );
    const gmailSource = read("components/gmail/gmail-receipts-page.tsx");
    expect(gmailSource).toContain(
      'titleRole={journeyVariant === "workspace" ? "agent" : "page"}',
    );
    expect(gmailSource).toContain(
      'titleVisuallyHidden={journeyVariant === "workspace"}',
    );
    for (const file of ["app/one/gmail/page.tsx", "app/one/gmail/gmail-page-client.tsx"]) {
      expect(read(file)).toContain("<GmailWorkspaceSkeleton titleVisuallyHidden />");
    }
  });

  it("keeps background activity visible and adds locked-vault unlock action", () => {
    const source = read("components/app-ui/top-app-bar.tsx");

    expect(source).toContain("showVaultUnlockAction");
    expect(source).toContain("VaultService.checkVault(userId)");
    expect(source).toContain('aria-label="Unlock vault"');
    expect(source).toContain("<AccentedKeyIcon");
    expect(source).not.toContain(
      "Notifications unavailable until your vault is unlocked",
    );
  });


  it("keeps onboarding chrome canonical and shell-sized", () => {
    const topBar = read("components/app-ui/top-app-bar.tsx");
    const source = topBar + "\n" + read("components/onboarding/onboarding-route-actions.tsx");
    expect(topBar).toContain('import { OnboardingRouteActions }');
    expect(topBar).toContain("<OnboardingRouteActions");
    expect(topBar).not.toContain("function OnboardingRouteActions()");
    const signOutItemStart = source.indexOf(
      "onClick={() => void handleSignOut()}",
    );
    const signOutItemSource = source.slice(
      signOutItemStart,
      source.indexOf("</DropdownMenuItem>", signOutItemStart),
    );
    const deleteItemStart = source.indexOf('variant="destructive"');
    const deleteItemSource = source.slice(
      deleteItemStart,
      source.indexOf("</DropdownMenuItem>", deleteItemStart),
    );

    expect(source).not.toContain(
      'return { label: "Set up One", interactive: false as const };',
    );
    expect(source).not.toContain("ThemeToggleCompact");
    expect(source).toContain(
      '<ShellActionSurface variant="icon" aria-label="Account actions">',
    );
    expect(source).toContain('variant="destructive"');
    expect(source).toContain('className="overflow-hidden rounded-[14px] p-1"');
    expect(signOutItemSource).toContain("cursor-pointer");
    expect(signOutItemSource).toContain("rounded-[10px]");
    expect(signOutItemSource).toContain("hover:!bg-[color:var(--app-accent)]");
    expect(signOutItemSource).toContain(
      "hover:!text-[color:var(--app-accent-fg)]",
    );
    expect(signOutItemSource).toContain(
      "hover:[&_svg]:!stroke-[color:var(--app-accent-fg)]",
    );
    expect(deleteItemSource).toContain("cursor-pointer");
    expect(deleteItemSource).toContain("rounded-[10px]");
    expect(deleteItemSource).toContain(
      "hover:!bg-[color:var(--app-destructive-tint)]",
    );
    expect(deleteItemSource).toContain(
      "hover:!text-destructive",
    );
    expect(deleteItemSource).not.toContain(
      "hover:[&_svg]:!stroke-[color:var(--app-destructive-fg)]",
    );
    expect(deleteItemSource).not.toContain(
      "hover:[&_svg]:!text-[color:var(--app-destructive-fg)]",
    );
    expect(deleteItemSource).not.toContain(
      "data-[variant=destructive]:focus:bg-popover",
    );
    expect(signOutItemSource).toContain("focus-visible:ring-inset");
    expect(deleteItemSource).toContain("focus-visible:ring-inset");
    expect(source).not.toContain('className="text-red-600 focus:text-red-600"');
    expect(source).not.toContain(
      'return { label: "Get started", interactive: false as const };',
    );
    expect(source).not.toContain('className="h-9 w-9 rounded-full"');
  });
  it("preserves deterministic breadcrumb navigation contracts", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const back = read("lib/navigation/top-shell-back.ts");
    const breadcrumbs = read("lib/navigation/top-shell-breadcrumbs.ts");
    // The per-route Back resolution (including Location's no-action breadcrumb
    // below) lives in the declarative graph top-shell-breadcrumbs.ts walks,
    // not in top-shell-breadcrumbs.ts itself.
    const backGraph = read("lib/navigation/back-navigation-graph.ts");

    expect(source).toContain("breadcrumb: topShellBreadcrumb");
    // The bar trims the trail through the title-slot resolver, which is the
    // one place that decides between trail and scroll chip.
    expect(source).toContain("resolveTopShellTitleSlot(");
    expect(breadcrumbs).toContain(
      "visibleTopShellBreadcrumbItems(breadcrumb?.items ?? [])",
    );
    expect(source).toContain("navigateTopShellBack({");
    expect(back).toContain("navigate: (action: TopShellBackAction) => void;");
    expect(back).toContain("params.navigate(gone ?");
    expect(backGraph).toContain(
      'items: [{ label: "Location" }],',
    );
    expect(source).not.toContain("history.back()");
  });

  it("keeps parent breadcrumb labels readable instead of crushing them beside long page titles", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const trail = source.slice(
      source.indexOf("function TopShellBreadcrumbTrail("),
      source.indexOf("/* ── AppTopShell"),
    );

    expect(trail).toContain("const hasParent = items.length > 1;");
    expect(trail).toContain('"min-w-0 flex-1"');
    expect(trail).toContain('"min-w-0 truncate font-semibold text-current"');
    expect(trail).toContain(
      'className="max-w-[9rem] shrink-0 truncate whitespace-nowrap text-[color:var(--app-secondary-label)] transition-colors hover:text-current"',
    );
  });

  it("keeps setup back as navigation and root completion explicit", () => {
    const topBar = read("components/app-ui/top-app-bar.tsx");
    const back = read("lib/navigation/top-shell-back.ts");
    const setupHub = read("components/onboarding/protected-chat-entry.tsx");
    const exitService = read("lib/services/one-setup-exit-service.ts");

    expect(topBar).not.toContain("acknowledgeOneSetupExit({");
    expect(topBar).toContain("navigateTopShellBack({");
    expect(back).toContain("resolveTopShellBackAction");
    expect(setupHub).toContain("primeOneSetupResolved({");
    expect(exitService).toContain("export function acknowledgeOneSetupExit");
    expect(exitService).toContain("primeOneSetupResolved({");
    expect(exitService).toContain(
      "writeOneSetupCompletionHint(params.userId, true);",
    );
    expect(exitService).toContain(
      "PreVaultUserStateService.primeSetupResolved",
    );
  });

  it("uses shared mobile-width chrome for top-shell dropdowns", () => {
    const chrome = read("components/app-ui/top-shell-dropdown.tsx");
    const shellActionSurface = read(
      "components/app-ui/shell-action-surface-base.tsx",
    );

    expect(chrome).toContain("export function TopShellDropdownContent");
    expect(chrome).toContain("export function TopShellPopoverContent");
    expect(chrome).toContain("centeredMobileAlignOffset");
    expect(chrome).toContain(
      '\'[data-slot="dropdown-menu-trigger"][data-state="open"]\'',
    );
    expect(chrome).toContain(
      '\'[data-slot="popover-trigger"][data-state="open"]\'',
    );
    expect(chrome).toContain("max-md:w-[calc(100vw-1.5rem)]");
    expect(chrome).toContain("max-md:min-w-[calc(100vw-1.5rem)]");
    expect(chrome).toContain("max-md:max-w-[calc(100vw-1.5rem)]");
    expect(chrome).toContain("TOP_SHELL_DROPDOWN_COLLISION_PADDING = 12");
    // Lean header treatment: icon controls have no background chip and carry
    // the muted eyebrow tone on the stroke; only the pill variant keeps the
    // translucent track. The blue ripple stays shared across both, glass by
    // default; a solid-fill control (Send) opts into the fill tint.
    expect(shellActionSurface).toContain("text-muted-foreground");
    expect(shellActionSurface).toContain("hover:text-foreground");
    expect(shellActionSurface).toContain("bg-black/[0.05]");
    expect(shellActionSurface).toMatch(
      /<MaterialRipple\s+variant="blue"\s+effect=\{rippleEffect\}/,
    );
    expect(shellActionSurface).toContain('rippleEffect = "glass"');
  });

  it("clears every selection-driving consent detail param when the panel closes", () => {
    const source = read("components/consent/consent-center-page.tsx");

    expect(source).toContain("onOpenChange={(open) =>");
    expect(source).toContain("if (!open)");
    expect(source).toContain("requestId: null");
    expect(source).toContain("selected: null");
    expect(source).toContain("notificationAction: null");
  });

  // The shared top bar watches the whole app scroll root for DOM mutations so
  // it can find a late-mounting or swapped primary page header. That watcher
  // sits on the critical path of every animating surface: One Location keeps a
  // live map whose marker glide and Google's own tile updates mutate the DOM
  // every frame. When the watcher re-measured on each of those mutations, the
  // main thread stayed saturated with forced reflows and a tap on the back
  // arrow could not be serviced promptly.
  describe("mutation watcher stays off the animation hot path", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const watcher = source.slice(
      source.indexOf("const scheduleHeaderRefresh"),
      source.indexOf("const retryFindHeader"),
    );

    it("re-queries only when the known header actually went away", () => {
      // A still-connected header cannot have been swapped, so the steady state
      // must not pay for a document-wide lookup.
      expect(watcher).toContain("if (!header?.isConnected)");
    });

    it("never runs the full measure-and-write pass straight off a mutation", () => {
      // `refreshHeader()` re-queries AND calls updateHeaderVisibility(), which
      // forces layout and writes custom properties on <html>. It belongs to the
      // scroll/attach paths, never to the per-mutation path.
      expect(watcher).not.toContain("refreshHeader()");
    });

    it("rate-limits re-measurement when the header did not change", () => {
      // Content can still reflow the header out of view with no scroll, so this
      // must keep tracking — just never once per animation frame.
      expect(source).toContain("const MUTATION_RECHECK_MS = 250;");
      expect(watcher).toContain("const previous = header;");
      expect(watcher).toContain(
        "if (header === previous && now - lastMutationCheckAt < MUTATION_RECHECK_MS)",
      );
      expect(watcher).toContain("lastMutationCheckAt = now;");
    });

    it("keeps re-querying unbounded so a closing flow restores header tracking", () => {
      // TaskFlowHeader does not mark itself primary, so `header` is null for the
      // whole life of a `?action=` flow. Giving up on a retry budget here would
      // strand the hub with stale tracking when the flow closes.
      expect(watcher).not.toContain("MAX_HEADER_RETRIES");
      expect(watcher).not.toContain("disconnect()");
    });
  });

  // `--top-chrome-collapse-px` feeds `--top-shell-live-height` and
  // `--top-shell-mask-solid-height`, which route content consumes for layout.
  // Writing it invalidates layout for the whole document, so an unchanged value
  // must not be rewritten — this runs on every scroll frame.
  it("writes the top-chrome custom properties only when they change", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const update = source.slice(
      source.indexOf("const updateHeaderVisibility"),
      source.indexOf("const detachListeners"),
    );

    // Measured on a 393px viewport: past ~0.75 progress the back control is no
    // longer the element under its own coordinates, and at full collapse the
    // row sits behind `overflow: hidden` at opacity 0. A screen whose only way
    // back is this arrow must therefore not collapse at all.
    expect(update).toContain("hasBackControlRef.current ||");
    expect(update).toContain("topChromeProgress = 0;");

    expect(update).toContain(
      "if (nextProgress !== lastWrittenProgress || nextCollapsePx !== lastWrittenCollapsePx)",
    );
    // The bar row is measured on every call; re-querying it each time is a
    // document-wide lookup for a node that almost never changes.
    expect(update).toContain("if (!barRow?.isConnected)");
    expect(update).toContain("barRow?.getBoundingClientRect().height");
    // Reads before writes: the header check reads a rect, so it runs before
    // any custom-property write or a scroll event forces a layout of its own.
    expect(update.indexOf("isPrimaryHeaderOutOfView(header)")).toBeLessThan(
      update.indexOf("writeCollapse(element"),
    );
    // Per-frame writes land on the consumers, never on <html>; the root gets
    // the settled value once the scroll is quiet.
    expect(update).not.toContain("document.documentElement");
    expect(update).toContain("scheduleRootWrite()");
  });

  it("re-resolves the derived top-shell heights on the collapse consumers", () => {
    const css = read("app/globals.css").replace(/\r\n/g, "\n");
    const rule = css.slice(
      css.indexOf('[data-testid="app-top-shell-layout"],\n.ambient-chrome-mask--top,\n[data-top-chrome-collapse-consumer] {'),
    );
    expect(rule).toContain("--top-shell-live-height: calc(");
    expect(rule).toContain("--top-shell-mask-solid-height: calc(");
    expect(rule).toContain("--top-shell-mask-visible-height: calc(");
    // The Connect sticky tab header pins to --top-shell-mask-solid-height and
    // must register, or it would follow the settled root value only.
    const connect = read("app/connect/page-client.tsx");
    expect(connect.split("data-top-chrome-collapse-consumer").length - 1).toBe(1);
  });

  it("elevates the active TopShellTabs pill distinctly in dark mode and pins hub tab strips", () => {
    const source = read("components/app-ui/top-shell-tabs.tsx");
    expect(source).toContain("dark:bg-white/[0.13]");
    expect(read("app/globals.css")).toContain("--app-segmented-active-surface: rgba(255, 255, 255, 0.13)");
    for (const file of [
      "components/finance/finance-market-hub-page.tsx",
      "components/wallet/wallet-workspace.tsx",
      "components/one-location/redesign/location-redesign-hub.tsx",
      "components/calendar/calendar-connected-workspace.tsx",
      "components/calendar/calendar-account-board.tsx",
      "components/ria/ria-page-shell.tsx",
      "components/files/files-workspace.tsx",
    ]) {
      expect(read(file)).toContain("<TopBarRouteExtension");
    }
  });

  it("aligns Menu, Back, and Profile header button coordinates across Chat and shared top bar at 390px and 1280px", () => {
    const topBar = read("components/app-ui/top-app-bar.tsx");
    const css = read("app/globals.css").replace(/\r\n/g, "\n");

    // TopAppBar right actions rely on .app-top-shell-rail's symmetric safe-area padding (no double right inset).
    const actionsBlock = topBar.slice(
      topBar.indexOf('data-testid="top-app-bar-actions"'),
      topBar.indexOf('data-testid="top-app-bar-actions"') + 320,
    );
    expect(actionsBlock).not.toContain("pr-[env(safe-area-inset-right)]");

    // TopAppBar centers 44px controls inside a 56px row below --top-systembar-row-gap (4px + 6px = 10px).
    // Chat's .agent-chat-header pins its 44px controls to the same 10px vertical offset on both mobile and 1280px.
    expect(css).toContain("--top-systembar-row-gap: 4px;");
    expect(css).not.toMatch(/@media \(min-width: 1280px\)\s*\{\s*:root\s*\{\s*--top-systembar-row-gap:\s*0px;/);
    expect(css).toContain("padding-top: calc(var(--agent-chat-header-control-top, 10px) + var(--agent-chat-header-safe-top));");
    expect(css).not.toContain("padding-top: calc(15px + var(--agent-chat-header-safe-top));");
  });

  it("defers initial header measurement off commit and skips no-op rest writes in attach/writeCollapse", () => {
    const source = read("components/app-ui/top-app-bar.tsx");
    const attachStart = source.indexOf("const attach = () => {");
    const attachBody = source.slice(
      attachStart,
      source.indexOf("    attach();", attachStart),
    );
    expect(attachBody).toContain("scheduleInitialRefresh();");
    expect(attachBody).not.toContain("refreshHeader();");

    const writeCollapseBody = source.slice(
      source.indexOf("const writeCollapse ="),
      source.indexOf("const scheduleRootWrite ="),
    );
    expect(writeCollapseBody).toContain('if (progress === "0")');
    expect(writeCollapseBody).toContain('if (collapsePx === "0px")');
    expect(writeCollapseBody).toContain('removeProperty("--top-chrome-progress")');
    expect(writeCollapseBody).toContain('removeProperty("--top-chrome-collapse-px")');
  });
});
