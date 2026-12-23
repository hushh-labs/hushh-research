"use client";

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";

import { presentationMotionDuration } from "@/components/app-ui/drawer-motion";
import { SettingsPresentationProvider } from "@/components/app-ui/settings-ui";
import { PageHeader } from "@/components/app-ui/page-sections";
import { useVoiceSurfaceActive } from "@/lib/finance/actions/voice-surface-activity";
import { cn } from "@/lib/utils";

// The same springs that move a full route, so a drill-in inside Profile and one
// outside it travel alike.
const STACK_MOTION_CLASS = {
  push: "motion-safe:[transition:transform_var(--morphy-spring-route-push-duration)_var(--morphy-spring-route-push-ease),opacity_var(--morphy-spring-route-push-duration)_var(--morphy-spring-route-push-ease)]",
  pop: "motion-safe:[transition:transform_var(--morphy-spring-route-pop-duration)_var(--morphy-spring-route-pop-ease),opacity_var(--morphy-spring-route-pop-duration)_var(--morphy-spring-route-pop-ease)]",
} as const;

export type ProfileStackEntry = {
  key: string;
  scrollKey?: string;
  title: ReactNode;
  description?: ReactNode;
  content: ReactNode;
  presentation?: "default" | "account";
  /** Opts this screen into the Connect v14 type scale (see typography.md). */
  typeScale?: "connect";
};

function screensMatch(left: ProfileStackEntry[], right: ProfileStackEntry[]) {
  if (left.length !== right.length) return false;
  return left.every((screen, index) => {
    const candidate = right[index];
    if (!candidate) return false;
    return (
      screen.key === candidate.key &&
      String(screen.title) === String(candidate.title) &&
      String(screen.description || "") === String(candidate.description || "")
    );
  });
}

function stackPrefixMatches(
  current: ProfileStackEntry[],
  next: ProfileStackEntry[],
) {
  // The root is a valid prefix too. Dropping the last entry must retain its
  // exiting screen until settlement rather than unmounting it immediately.
  const sharedLength = Math.min(current.length, next.length);
  for (let index = 0; index < sharedLength; index += 1) {
    if (current[index]?.key !== next[index]?.key) {
      return false;
    }
  }
  return true;
}

export function ProfileStackNavigator({
  rootContent,
  entries,
  resetScroll = true,
  onActiveEntryChange,
}: {
  rootContent: ReactNode;
  entries: ProfileStackEntry[];
  resetScroll?: boolean;
  onActiveEntryChange?: (entry: Pick<ProfileStackEntry, "key" | "title"> | null) => void;
}) {
  const surfaceActive = useVoiceSurfaceActive();
  const wasSurfaceActiveRef = useRef(surfaceActive);
  const [activeIndex, setActiveIndex] = useState(entries.length);
  const [renderedEntries, setRenderedEntries] = useState(entries);
  const [motion, setMotion] = useState<keyof typeof STACK_MOTION_CLASS>("push");
  // A pushed screen mounts off to the side first, then this index slides it in.
  const [enteringIndex, setEnteringIndex] = useState<number | null>(null);
  const pruneTimerRef = useRef<number | null>(null);
  const generationRef = useRef(0);
  const requestedEntriesRef = useRef(entries);
  const previousActiveKeyRef = useRef("root");
  const scrollPositionsRef = useRef<Record<string, number>>({});
  const presentationRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    return () => {
      generationRef.current += 1;
      if (pruneTimerRef.current !== null) {
        window.clearTimeout(pruneTimerRef.current);
      }
    };
  }, []);

  useLayoutEffect(() => {
    const wasActive = wasSurfaceActiveRef.current;
    wasSurfaceActiveRef.current = surfaceActive;
    // Our own retained-screen update is not a new navigation request.
    if (screensMatch(requestedEntriesRef.current, entries)) return;
    requestedEntriesRef.current = entries;
    const generation = ++generationRef.current;
    setEnteringIndex(null);
    if (pruneTimerRef.current !== null) {
      window.clearTimeout(pruneTimerRef.current);
      pruneTimerRef.current = null;
    }
    // Snap immediately when the hosting Profile pane is hidden (post-exit root
    // reset) or transitioning from hidden -> visible on reopen so an inner
    // horizontal slide never fights the outer drawer entrance.
    if (!surfaceActive || !wasActive) {
      setRenderedEntries(entries);
      setActiveIndex(entries.length);
      return;
    }
    if (screensMatch(renderedEntries, entries)) {
      setActiveIndex(entries.length);
      return;
    }

    const currentLength = renderedEntries.length;
    const nextLength = entries.length;

    if (
      stackPrefixMatches(renderedEntries, entries) &&
      nextLength > currentLength
    ) {
      setRenderedEntries(entries);
      setMotion("push");
      setActiveIndex(currentLength);
      setEnteringIndex(nextLength);
      return;
    }

    if (
      stackPrefixMatches(renderedEntries, entries) &&
      nextLength < currentLength
    ) {
      setMotion("pop");
      setActiveIndex(nextLength);
      pruneTimerRef.current = window.setTimeout(() => {
        pruneTimerRef.current = null;
        if (generationRef.current === generation) setRenderedEntries(entries);
      }, presentationMotionDuration("--morphy-spring-route-pop-duration", 270) + 20);
      return;
    }

    setRenderedEntries(entries);
    setActiveIndex(nextLength);
  }, [entries, renderedEntries, surfaceActive]);

  // Runs after the pushed screen is in the DOM and before the browser paints.
  // Reading layout commits its starting position, so the slide begins on the
  // first frame instead of one frame later, and needs no frame to finish in a
  // background tab.
  useLayoutEffect(() => {
    if (enteringIndex === null) return;
    presentationRef.current?.getBoundingClientRect();
    setEnteringIndex(null);
    setActiveIndex(enteringIndex);
  }, [enteringIndex]);

  const activeKey = activeIndex === 0
    ? "root"
    : renderedEntries[activeIndex - 1]?.key || "root";
  const activeEntry = activeIndex > 0 ? renderedEntries[activeIndex - 1] : undefined;
  const liveActiveEntry = activeEntry ? entries.find(entry => entry.key === activeEntry.key) ?? activeEntry : undefined;
  const activeTitle = liveActiveEntry?.title;
  const activeScrollKey =
    activeKey === "root" ? "root" : liveActiveEntry?.scrollKey || activeKey;
  // Displayed metadata follows this committed body, not the requested route.
  // Route/Back authority still updates immediately in its existing owner.
  useLayoutEffect(() => {
    onActiveEntryChange?.(activeKey === "root" ? null : { key: activeKey, title: activeTitle });
  }, [activeKey, activeTitle, onActiveEntryChange]);

  useLayoutEffect(() => {
    if (typeof document === "undefined") return;
    // A closing pane can remain in the DOM while a route-level Profile page
    // mounts. Select the root owned by this presentation instead of taking the
    // first Profile pane left by that exit transition.
    const scrollRoot = presentationRef.current?.closest<HTMLElement>('[data-native-feature-scroll-root="true"]') ?? document.querySelector<HTMLElement>(
      resetScroll
        ? '[data-app-scroll-root="true"]'
        : '[data-profile-pane-scroll-root="true"]',
    );
    if (!scrollRoot) return;

    const previousKey = previousActiveKeyRef.current;
    if (!resetScroll && previousKey !== activeScrollKey) {
      scrollPositionsRef.current[previousKey] = scrollRoot.scrollTop;
    }

    const nextTop = resetScroll
      ? 0
      : scrollPositionsRef.current[activeScrollKey] ?? 0;
    scrollRoot.scrollTo({ top: nextTop, behavior: "auto" });
    previousActiveKeyRef.current = activeScrollKey;
    // Mounting/pruning a retained screen is not a destination change. In the
    // pre-slide frame the outgoing screen still owns scroll; restoring here
    // would jump it to zero and overwrite its return position.
  }, [activeScrollKey, resetScroll]);

  const screens = [
    {
      key: "root",
      content: rootContent,
      title: null,
      description: undefined,
      isRoot: true,
    },
    ...renderedEntries.map((entry) => {
      const liveEntry = entries.find(
        (candidate) => candidate.key === entry.key,
      );
      return {
        ...(liveEntry || entry),
        isRoot: false,
      };
    }),
  ];

  /* Panes are stacked in a single grid cell instead of laid out as a 100%-wide
   * horizontal track inside a `100dvh` box.
   *
   * The old shape gave Profile its own viewport-height scroller nested inside
   * the document scroll, so the page rendered two scrollbars and stranded the
   * last rows ("Account access" → "Sign out") in a dead region under the
   * floating Talk to One bar. Here only the active pane is in flow, so the
   * stack is exactly as tall as the screen being shown and the document does
   * all the scrolling — the same model every other route (One Location
   * included) already uses. Inactive panes stay mounted so their state and
   * in-flight data survive a push/pop; they are transparent and out of flow,
   * so they cost no height and still slide. */
  return (
    <div
      ref={presentationRef}
      className="relative w-full overflow-x-clip"
      data-profile-stack="true"
    >
      <div className="relative grid w-full grid-cols-1 [grid-template-areas:'stack']">
        {screens.map((entry, index) => {
          const offset = index - Math.max(activeIndex, 0);
          const isActive = offset === 0;
          return (
            <section
              key={entry.key}
              className={cn(
                "w-full min-w-0 [grid-area:stack] transform-gpu [backface-visibility:hidden] motion-reduce:transition-none",
                STACK_MOTION_CLASS[motion],
                isActive
                  ? "relative z-10 opacity-100"
                  : "pointer-events-none absolute top-0 inset-x-0 overflow-hidden opacity-0",
              )}
              style={{ transform: `translate3d(${offset * 100}%, 0, 0)` }}
              aria-hidden={isActive ? undefined : true}
              inert={!isActive}
              data-profile-stack-screen={entry.key}
              data-profile-stack-active={isActive ? "true" : undefined}
            >
              {entry.isRoot ? (
                entry.content
              ) : (
                <div
                  data-profile-stack-content="true"
                  data-connect-type-scale={entry.typeScale === "connect" ? "profile" : undefined}
                  /* A reading gap, not a reserve for the fixed bottom bars.
                   * This sits inside the scroll root, which already reserves
                   * them — see --app-page-content-bottom-gap. It used to carry
                   * --app-bottom-content-clearance, a second full copy of that
                   * band, on top of the one .app-page-shell was also adding. */
                  className="mx-auto flex w-full max-w-[720px] flex-col gap-[var(--page-header-section-gap)] pt-[var(--page-header-section-gap)]"
                >
                  <PageHeader
                    title={entry.title}
                    description={resetScroll ? entry.description : undefined}
                    // The sheet header (pane) or the bar's crumb (route)
                    // already names this screen; drawn again it read
                    // "Your account" then "Account" one line apart.
                    titleVisuallyHidden
                    className={resetScroll ? undefined : "sr-only"}
                    testId="profile-stack-page-header"
                  />
                  <SettingsPresentationProvider
                    separatorInset
                    density="compact"
                  >
                    {entry.content}
                  </SettingsPresentationProvider>
                </div>
              )}
            </section>
          );
        })}
      </div>
    </div>
  );
}
