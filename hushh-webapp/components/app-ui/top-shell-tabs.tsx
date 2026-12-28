"use client";

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useImperativeHandle,
  type Ref,
  useState,
  useMemo,
  useRef,
  type CSSProperties,
} from "react";
import { useRouter } from "next/navigation";
import { appHaptic } from "@/lib/capacitor/app-haptics";

import type { TopShellTabSet } from "@/lib/navigation/top-shell-tabs";
import {
  hasTopShellTabPager,
  requestTopShellTabSelection,
  setTopShellTabSwipeState,
  topShellTabSwipePositionVariable,
  useTopShellTabSwipeState,
} from "@/lib/navigation/top-shell-tab-swipe-progress";
import { useInteractionIntents } from "@/lib/interaction/interaction-intent-coordinator";
import { beginRouteTransition } from "@hushh/morphy/ui/hooks/use-route-transition";
import { resetKaiBottomChromeVisibility } from "@/lib/navigation/finance-bottom-chrome-visibility";
import { scrollAppToTop } from "@/lib/navigation/use-scroll-reset";
import { cn } from "@/lib/utils";

function topShellTabDomId(
  tabSet: Pick<TopShellTabSet, "id">,
  kind: "tab" | "panel",
  value: string,
): string {
  return `top-shell-${tabSet.id}-${kind}-${value.replace(/[^a-zA-Z0-9_-]/g, "-")}`;
}

/**
 * Shared contextual tabs for the Morphy top app bar and public knowledge
 * pages. Route ownership stays with each caller; this component owns only
 * the visual, keyboard, and selected-tab contract.
 */
type TopShellTabsProps = {
  tabSet: TopShellTabSet;
  navigationMode?: "push" | "replace";
  /** Local workspaces keep their state in the mounted pager. */
  onValueChange?: (value: string) => void;
  disabled?: boolean;
  selectionRef?: Ref<(value: string) => void>;
  /** Optional explicit accessible name for the tablist (defaults to `${tabSet.label} navigation`). */
  ariaLabel?: string;
};

export function TopShellTabs(props: TopShellTabsProps) {
  if (props.onValueChange) {
    return <TopShellTabsBody {...props} router={null} />;
  }
  return <RoutedTopShellTabs {...props} />;
}

function RoutedTopShellTabs(props: TopShellTabsProps) {
  const router = useRouter();
  return <TopShellTabsBody {...props} router={router} />;
}

function TopShellTabsBody({
  tabSet,
  navigationMode = "replace",
  onValueChange,
  disabled = false,
  selectionRef,
  ariaLabel,
  router,
}: TopShellTabsProps & { router: ReturnType<typeof useRouter> | null }) {
  const interactionIntents = useInteractionIntents();
  const tabRefs = useRef<Array<HTMLButtonElement | null>>([]);
  // Query tabs swap content inside one route. RIA retains durable pathname
  // routes, but its `/ria` layout owns a persistent identity shell, so its
  // tab switch uses the same no-envelope contextual commit as Location. The
  // route page below that shell may change; the shell itself must not fade or
  // translate with it.
  const transitionMode =
    tabSet.id === "ria"
      ? "contextual"
      : tabSet.queryParam === null
        ? "full"
        : "contextual";
  const optimisticValue = useMemo(() => {
    const activeIntent = [...interactionIntents]
      .reverse()
      .find(
        (intent) =>
          intent.kind === "navigation" &&
          intent.transitionMode === transitionMode &&
          (intent.status === "accepted" || intent.status === "committing") &&
          tabSet.tabs.some((tab) => tab.href === intent.target),
      );
    return activeIntent
      ? tabSet.tabs.find((tab) => tab.href === activeIntent.target)?.value
      : null;
  }, [interactionIntents, tabSet.tabs, transitionMode]);
  const selectedValue = onValueChange ? tabSet.activeValue : optimisticValue ?? tabSet.activeValue;
  const activeIndex = Math.max(
    0,
    tabSet.tabs.findIndex((tab) => tab.value === selectedValue),
  );
  // A single-entry tab set has nothing to switch between, so the sliding
  // pill and accent underline (both designed to show which of several
  // segments is active) would otherwise render as one meaningless
  // full-width bar. Skip the decorative indicators in that case.
  const showIndicators = tabSet.tabs.length > 1;
  const tabWidth = `${100 / tabSet.tabs.length}%`;
  const tabSwipeState = useTopShellTabSwipeState(tabSet.id);
  const indicatorTransform = `translate3d(calc(var(${topShellTabSwipePositionVariable(tabSet.id)}, ${activeIndex}) * 100%), 0, 0)`;
  // The segmented strip is the canonical style for every signed-in hub
  // (founder directive, 2026-09-22: Finance joined Connect and Consent). The
  // underline arm remains for the public knowledge tab sets only.
  const usesModuleSegmentedTabs =
    tabSet.id === "public" ||
    tabSet.id === "wallet" ||
    tabSet.id === "vault" ||
    tabSet.id === "memory" ||
    tabSet.id === "calendar" ||
    tabSet.id === "location" ||
    tabSet.id === "connect" ||
    tabSet.id === "connect-views" ||
    tabSet.id === "consent" ||
    tabSet.id === "finance" ||
    tabSet.id === "ria" ||
    tabSet.id === "files" ||
    tabSet.id === "gmail-workspace" ||
    tabSet.id === "feed" ||
    tabSet.id === "goals";
  const usesNarrowSpacing = tabSet.id === "connect-views" || tabSet.id === "memory";
  const usesCompactLabels = usesModuleSegmentedTabs && tabSet.tabs.length > 3 && tabSet.id !== "consent";
  const shouldResetScrollOnSelection = tabSet.id === "finance";

  const textRefs = useRef<Array<HTMLSpanElement | null>>([]);
  const lastPointerActivateAtRef = useRef(0);
  // The underline arm is a full-cell bar scaled on X to the label's width, so
  // a tab change animates on the compositor instead of relayouting the strip
  // through a width transition. Measured before paint so the first frame
  // already has the right ratio; null (no layout yet, or jsdom) keeps the
  // CSS width fallback and no transform.
  const [underlineScale, setUnderlineScale] = useState<number | null>(null);

  useLayoutEffect(() => {
    const activeTextSpan = textRefs.current[activeIndex];
    if (!activeTextSpan) return;
    const cell =
      activeTextSpan.closest<HTMLElement>('[role="tab"]') ??
      activeTextSpan.parentElement;
    const cellWidth = cell?.offsetWidth ?? 0;
    if (cellWidth <= 0) return;
    setUnderlineScale(
      Math.min(1, Math.max(28, activeTextSpan.offsetWidth) / cellWidth),
    );
  }, [activeIndex, tabSet.tabs.length]);

  // Keep the shared swipe-position variable in sync with the committed active
  // tab. Taps go through `selectIndex`, which already snaps the indicator, but
  // when the active tab changes by any other path -- a deep link like
  // `?tab=history`, a back/forward navigation, or external route state -- the
  // persisted position variable can retain the PREVIOUS index. The transform
  // only falls back to `activeIndex` while that variable is unset, so a stale
  // value would leave the underline resting under the wrong tab until the next
  // tap. Re-sync here (never while the pager owns the variable) so the resting
  // indicator always matches the selected tab, and no-op when already aligned.
  useEffect(() => {
    if (tabSwipeState.pagerOwned) return;
    if (Math.abs(tabSwipeState.position - activeIndex) < 0.001) return;
    setTopShellTabSwipeState(tabSet.id, activeIndex, false);
  }, [activeIndex, tabSet.id, tabSwipeState.pagerOwned, tabSwipeState.position]);

  const selectIndex = useCallback(
    (index: number, focus: boolean) => {
      const tab = tabSet.tabs[index];
      if (!tab || disabled) return;
      if (focus) tabRefs.current[index]?.focus();
      if (tab.value === selectedValue) return;

      // Move the shared compositor indicator at pointer/keyboard time. The
      // query-backed route remains the semantic authority, but it must not
      // delay or replay the visible tab response.
      //
      // Skipped where a pager is mounted, because there this write was the
      // first half of a two-writer race: it set the destination and started a
      // 240ms transition, and the pager then overwrote the same variable with
      // live scroll progress on every frame of it. The panel landed at ~400ms
      // and the pill was still creeping at ~600ms. `requestTopShellTabSelection`
      // below reaches the pager in this same tick, so the pill still starts
      // moving on the very next frame -- it just starts from the panel's real
      // position and stays welded to it.
      if (!hasTopShellTabPager(tabSet.id)) {
        setTopShellTabSwipeState(tabSet.id, index, false);
      }
      requestTopShellTabSelection(tabSet.id, tab.value);
      if (onValueChange) {
        // Local workspaces keep route authority, but use the same immediate
        // pager/indicator handoff as routed taps before publishing selection.
        onValueChange(tab.value);
        appHaptic("selection");
        return;
      }
      beginRouteTransition(
        tab.href,
        () => {
          if (shouldResetScrollOnSelection) {
            scrollAppToTop();
            resetKaiBottomChromeVisibility();
          }
          if (!router) return;
          if (navigationMode === "push") {
            router.push(
              tab.href,
              shouldResetScrollOnSelection ? undefined : { scroll: false },
            );
            return;
          }
          router.replace(
            tab.href,
            shouldResetScrollOnSelection ? undefined : { scroll: false },
          );
        },
        "tap",
        transitionMode,
        "selection",
      );
    },
    [
      navigationMode,
      onValueChange,
      disabled,
      router,
      selectedValue,
      shouldResetScrollOnSelection,
      tabSet,
      transitionMode,
    ],
  );

  useImperativeHandle(selectionRef, () => (value: string) => {
    selectIndex(tabSet.tabs.findIndex((tab) => tab.value === value), false);
  }, [selectIndex, tabSet.tabs]);

  return (
    <div
      className={cn(
        "top-shell-ambient-ink relative flex h-[var(--top-tabs-h)] w-full items-center text-current",
        usesModuleSegmentedTabs && "justify-center",
      )}
      data-ui-role="agent-tab-bar"
      data-top-shell-tab-set={tabSet.id}
      style={
        {
          [topShellTabSwipePositionVariable(tabSet.id)]: tabSwipeState.position,
        } as CSSProperties
      }
    >
      <div
        aria-label={ariaLabel ?? `${tabSet.label} navigation`}
        data-top-shell-tab-set={ariaLabel ? tabSet.id : undefined}
        className={cn(
          "relative flex",
          usesModuleSegmentedTabs
            ? // Same edges as the cards under it, at every width.
              //
              // This carried `mx-5` on top of the frame's own
              // `px-[var(--page-inline-gutter-standard)]`, so it paid the page
              // gutter twice and sat 40px narrower than the grouped cards on
              // EVERY phone — 36px from the edge against their 16px. And it
              // capped at 720px, a number belonging to nothing else here, while
              // the Location column is 880px: 104-112px short on desktop.
              //
              // The cap is now the page column's own content width, so the two
              // cannot drift apart again. Both tokens already exist. Scoped to
              // Location, Connect, Consent, Finance, and RIA by the module branch
              // above — the public tab sets take the underline arm and do not move.
              //
              // RIA joined 2026-09 (#6289's follow-up): this wrapper carries
              // no outer width constraint of its own (see top-app-bar.tsx),
              // so the `--app-shell-agent` cap here is the only one that
              // applies — same as Location. RIA Picks' own content already
              // renders at that same width (`width="agent"` on its
              // AppPageShell), so this does not narrow anything RIA already
              // shows wider. Verified by rendering the component directly
              // (no authenticated route reachable locally without reviewer
              // credentials) at desktop and mobile widths against Location
              // side by side.
              //
              // Wallet joined 2026-12 and no longer has a wider rail of its own:
              // its shell, its top bar and this strip are all the agent column.
              "min-h-9 h-auto w-full max-w-[var(--app-workspace-content-width,calc(var(--app-shell-agent)-2*var(--page-inline-gutter-standard)))] rounded-[10px] bg-[color:var(--app-neutral-fill)] p-0.5"
            : "h-full w-full",
        )}
        role="tablist"
        data-tab-presentation={usesModuleSegmentedTabs ? "pill" : undefined}
      >
        {tabSet.tabs.map((tab, index) => {
          const isActive = tab.value === selectedValue;
          return (
            <button
              key={tab.value}
              ref={(node) => {
                tabRefs.current[index] = node;
              }}
              id={topShellTabDomId(tabSet, "tab", tab.value)}
              type="button"
              role="tab"
              aria-label={tabSet.id === "consent" ? tab.label : undefined}
              disabled={disabled}
              data-ui-role="agent-tab"
              data-voice-control-id={
                tab.voiceControlId ?? (tabSet.id === "ria" ? `ria_route_tab_${tab.value}` : undefined)
              }
              aria-controls={topShellTabDomId(tabSet, "panel", tab.value)}
              aria-selected={isActive}
              aria-current={isActive ? "page" : undefined}
              tabIndex={isActive ? 0 : -1}
              className={cn(
                "relative z-10 flex min-w-0 flex-1 items-center justify-center px-3 outline-none transition-colors duration-150 focus-visible:ring-2 focus-visible:ring-[color:var(--app-accent-ring)] focus-visible:ring-inset",
                usesModuleSegmentedTabs
                  ? "min-h-8 h-auto self-stretch rounded-[8px] py-1 overflow-visible pointer-coarse:after:absolute pointer-coarse:after:inset-x-0 pointer-coarse:after:-inset-y-[6px] pointer-coarse:after:content-['']"
                  : "h-full",
                usesCompactLabels && "px-0.5 sm:px-3",
                tabSet.id === "consent" && "px-0.5 sm:px-3",
                usesNarrowSpacing &&
                  "px-1 tracking-[-0.01em] [--type-agent-tab-label-size:0.75rem] sm:px-3 sm:tracking-normal sm:[--type-agent-tab-label-size:0.875rem]",
                (tabSet.id === "calendar" || tabSet.id === "gmail-workspace") && "px-1 sm:px-3",
              )}
              onPointerDown={(event) => {
                if (disabled || event.button !== 0 || (event.pointerType && !event.isPrimary)) {
                  return;
                }
                lastPointerActivateAtRef.current =
                  typeof performance !== "undefined" ? performance.now() : Date.now();
                selectIndex(index, false);
              }}
              onClick={(event) => {
                const now = typeof performance !== "undefined" ? performance.now() : Date.now();
                if (
                  event.detail > 0 &&
                  lastPointerActivateAtRef.current > 0 &&
                  now - lastPointerActivateAtRef.current < 450
                ) {
                  return;
                }
                selectIndex(index, false);
              }}
              onKeyDown={(event) => {
                let nextIndex: number | null = null;
                if (event.key === "ArrowRight") {
                  nextIndex = (index + 1) % tabSet.tabs.length;
                } else if (event.key === "ArrowLeft") {
                  nextIndex =
                    (index - 1 + tabSet.tabs.length) % tabSet.tabs.length;
                } else if (event.key === "Home") {
                  nextIndex = 0;
                } else if (event.key === "End") {
                  nextIndex = tabSet.tabs.length - 1;
                }
                if (nextIndex === null) return;
                event.preventDefault();
                selectIndex(nextIndex, true);
              }}
            >
              <span
                ref={(node) => {
                  textRefs.current[index] = node;
                }}
                data-ui-role="agent-tab-label"
                className={cn(
                  "ui-text-agent-tab-label relative transition-colors duration-150",
                  (tabSet.id === "consent" || tabSet.id === "memory") ? "whitespace-normal overflow-visible text-center" : "truncate",
                  usesCompactLabels
                    ? "[--type-agent-tab-label-size:0.6875rem] min-[360px]:[--type-agent-tab-label-size:0.75rem] min-[400px]:[--type-agent-tab-label-size:0.875rem] sm:[--type-agent-tab-label-size:0.875rem]"
                    : usesModuleSegmentedTabs && !usesNarrowSpacing
                      ? "[--type-agent-tab-label-size:0.875rem]"
                      : undefined,
                  usesModuleSegmentedTabs
                    ? isActive
                      ? "font-semibold text-[color:var(--app-accent)]"
                      : "font-medium text-[color:var(--app-secondary-label)] hover:text-[color:var(--app-label)]"
                    : isActive
                      ? "text-[color:var(--app-accent)]"
                      : "text-[color:var(--app-label)] hover:text-current",
                )}
              >
                {tabSet.id === "consent" && tab.label === "Connections" ? (
                  <>Connec<wbr />tions</>
                ) : tab.compactLabel ? (
                  <>
                    <span className="sm:hidden" aria-hidden="true">
                      {tab.compactLabel}
                    </span>
                    <span className="sr-only sm:not-sr-only">{tab.label}</span>
                  </>
                ) : (
                  tab.label
                )}
                {tab.badge && tab.badge > 0 ? (
                  <span
                    aria-hidden="true"
                    data-testid="top-shell-tab-badge"
                    className="ml-1.5 inline-flex min-w-[18px] items-center justify-center rounded-full bg-[color:var(--app-accent)] px-1.5 py-0.5 text-[11px] font-semibold leading-none text-[color:var(--app-accent-fg)] tabular-nums align-middle"
                  >
                    {tab.badge > 99 ? "99+" : tab.badge}
                  </span>
                ) : null}
              </span>
            </button>
          );
        })}
        {showIndicators ? (
          <div
            aria-hidden
            data-testid="top-shell-tab-indicator"
            className={cn(
              "pointer-events-none absolute left-0 flex justify-center motion-reduce:transition-none",
              usesModuleSegmentedTabs
                ? "inset-y-0.5 z-0"
                : "bottom-0 z-20",
              // While the pager owns the variable -- a finger on it, or a
              // tapped panel in flight -- the pill IS the panel's position and
              // must track it frame for frame. A transition here would be a
              // second animation chasing the first, retargeted every frame.
              tabSwipeState.pagerOwned
                ? "transition-none"
                : "transition-transform duration-[180ms] ease-[cubic-bezier(0.22,1,0.36,1)]",
            )}
            style={{
              transform: indicatorTransform,
              width: tabWidth,
            }}
          >
            <span
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                usesModuleSegmentedTabs
                  ? "h-full w-[calc(100%-4px)] rounded-[8px] bg-[color:var(--app-card-surface-default-solid)] shadow-[0_1px_2px_rgba(0,0,0,0.10)] dark:bg-white/[0.13] dark:shadow-[0_1px_3px_rgba(0,0,0,0.36),inset_0_0.5px_0_rgba(255,255,255,0.12)]"
                  : "h-[3px] w-full origin-center rounded-full bg-[var(--app-accent)]",
              )}
              style={
                usesModuleSegmentedTabs
                  ? undefined
                  : underlineScale !== null
                    ? { transform: `scaleX(${underlineScale})` }
                    : { width: "max(28px, calc(100% - 2rem))" }
              }
            />
          </div>
        ) : null}
      </div>
    </div>
  );
}
