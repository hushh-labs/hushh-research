"use client";

import React, {
  startTransition,
  useCallback,
  useEffect,
  useInsertionEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import EmblaCarousel, { type EmblaCarouselType } from "embla-carousel";

import {
  registerTopShellTabPager,
  setTopShellTabSwipeState,
  subscribeTopShellTabSelection,
} from "@/lib/navigation/top-shell-tab-swipe-progress";
import { VoiceSurfaceActivityBoundary } from "@/lib/finance/actions/voice-surface-activity";
import { useIsMobile } from "@/hooks/use-mobile";
import { cn } from "@/lib/utils";
import { createPointerVelocityTracker } from "../physics/closed-form-spring";
import { afterMotion, isMotionActive } from "../physics/motion-activity";

// afterMotion can wake during a long gesture. Check again in the frame
// that will read layout, including after a second gesture has started.
function scheduleLayoutRead(read: () => void) {
  let cancelWait: (() => void) | undefined;
  let frame: number;
  const schedule = () => {
    frame = window.requestAnimationFrame(() => {
      if (isMotionActive()) cancelWait = afterMotion(schedule);
      else read();
    });
  };
  schedule();
  return () => {
    cancelWait?.();
    window.cancelAnimationFrame(frame);
  };
}

/**
 * Read at call time rather than cached at module load: Reduce Motion can be
 * switched on in system settings while the app is open, and a cached answer
 * would keep animating panes for the rest of the session.
 */
function prefersReducedMotion(): boolean {
  return (
    typeof window !== "undefined" &&
    typeof window.matchMedia === "function" &&
    window.matchMedia("(prefers-reduced-motion: reduce)").matches
  );
}

/**
 * Marks an element whose horizontal drag must win over the workspace pager.
 *
 * A nested rail cannot rely on `touch-action` alone because Embla owns pointer
 * capture at the parent. The marker makes that arbitration explicit at the
 * shared pager boundary rather than requiring each route to work around it.
 */
export const SWIPE_VIEWS_HORIZONTAL_SCROLL_ATTR =
  "data-swipe-views-horizontal-scroll";

// The pager lives below the shared top-shell spacer. Its gesture surface must
// still fill the remaining viewport when a panel is shorter than the screen;
// `h-full` only inherited the content height and left empty areas unswipeable.
const SWIPE_VIEWPORT_MIN_HEIGHT =
  "calc(100dvh - var(--app-top-content-offset, 0px))";

/**
 * `viewportMinHeight="fill"`: the pager grows to the bottom of the app scroll
 * root, so the gesture surface is the whole remaining body rather than only
 * the rendered list. A hub with its own header above the pager cannot use the
 * `100dvh` default (it would add a scroll tail) and `0px` leaves everything
 * below a short list dead to the swipe. The height is measured, not per
 * frame but once per resize of the root or of anything between it and the
 * pager: the root's visible height, minus the pager's layout offset from the
 * root's top, minus the root's bottom clearance for the fixed chrome.
 */
export const SWIPE_VIEWPORT_FILL = "fill";
/** Between pages that sit inside a card or a sheet. A page of the screen gets the same from its two gutters. */
export const SWIPE_PANEL_GAP = 32;
const APP_SCROLL_ROOT_SELECTOR = '[data-app-scroll-root="true"]';

function cssPx(value: string): number {
  return Number.parseFloat(value) || 0;
}

/**
 * The pager's min-height that puts its bottom edge exactly where the scroll
 * root's content ends: the root's visible height, minus the pager's layout
 * offset from the root's top (offsetParent chain: layout offsets ignore
 * transforms, so a route enter beat in flight does not skew the value the way
 * a bounding rect would), minus everything reserved below the pager (the
 * root's bottom clearance, plus each ancestor's bottom padding, border and
 * margin, which is what the page shell's own bottom padding is). Returns null
 * when the pager is not inside an app scroll root.
 */
export function measureFillViewportMinHeight(
  viewport: HTMLElement,
): number | null {
  return measureFill(viewport)?.minHeight ?? null;
}

/**
 * `below` is the room the page keeps under the pager for the bars and its own
 * spacing. The pager reaches over it, so a finger that lands in the empty
 * space there moves the pages too. It is 0 when the page puts something else
 * under the pager, which must stay reachable.
 */
function measureFill(viewport: HTMLElement): { minHeight: number; below: number } | null {
  const root = viewport.closest<HTMLElement>(APP_SCROLL_ROOT_SELECTOR);
  if (!root) return null;
  let offsetTop = 0;
  let node: HTMLElement | null = viewport;
  while (node && node !== root) {
    offsetTop += node.offsetTop;
    const parent: Element | null = node.offsetParent;
    if (!(parent instanceof HTMLElement) || !root.contains(parent)) {
      return null;
    }
    node = parent;
  }
  const view = window.getComputedStyle;
  // Once the pager reaches over that room, its own margin is what gives it back.
  let reserved = cssPx(view(root).paddingBottom) +
    (viewport.style.marginBottom ? 0 : cssPx(view(viewport).marginBottom));
  let followed = false;
  for (let node: Element | null = viewport; node && node !== root; node = node.parentElement) {
    for (let next = node.nextElementSibling; next && !followed; next = next.nextElementSibling) {
      followed = next instanceof HTMLElement && next.offsetHeight > 1 &&
        !["absolute", "fixed"].includes(view(next).position);
    }
  }
  for (
    let ancestor = viewport.parentElement;
    ancestor && ancestor !== root;
    ancestor = ancestor.parentElement
  ) {
    const style = view(ancestor);
    reserved +=
      cssPx(style.paddingBottom) +
      cssPx(style.borderBottomWidth) +
      cssPx(style.marginBottom);
  }
  return {
    minHeight: Math.max(0, Math.round(root.clientHeight - offsetTop - reserved)),
    below: followed ? 0 : Math.max(0, Math.floor(reserved)),
  };
}

/**
 * How close the pager has to be to the selected pane before the outgoing one
 * counts as gone. Two device pixels plus one for sub-pixel rounding; Embla
 * overshoots its target by ~2px before easing back, so anything tighter waits
 * out that whole tail.
 */
const ARRIVED_TOLERANCE_PX = 3;

// Embla spring parameters, not milliseconds. This critically damped tab snap
// also leaves room for a delayed first animation frame without a long tail.
// Finger-driven snaps keep their defaults.
const TAB_SELECTION_DURATION = 1;
const TAB_SELECTION_FRICTION = 0.25;

export function clampSwipePosition(
  position: number,
  optionCount: number,
): number {
  const upperBound = Math.max(0, optionCount - 1);
  if (!Number.isFinite(position)) return 0;
  return Math.min(Math.max(position, 0), upperBound);
}

const DRAG_THRESHOLD = 6;
const FLICK_PX_PER_SECOND = 450;

function releasePage(start: number, position: number, velocity: number, count: number) {
  const page = Math.abs(velocity) < FLICK_PX_PER_SECOND ? Math.round(position)
    : velocity > 0 ? Math.ceil(position) : Math.floor(position);
  return clampSwipePosition(Math.max(start - 1, Math.min(start + 1, page)), count);
}

/**
 * Embla intentionally rubber-bands beyond its first and last snap. That motion
 * is useful in a free carousel, but a route-owned workspace has no content
 * beyond those boundaries: exposing the empty transform also pulls the shared
 * tab indicator outside its visual rail. Clamp only true edge overflow while
 * leaving every in-range drag and snap untouched.
 */
function clampRenderedSwipeBounds(
  api: EmblaCarouselType,
  optionCount: number,
): void {
  const engine = api.internalEngine?.();
  const slideWidth = engine?.slideRects?.[0]?.width;
  const rendered = engine?.offsetLocation?.get?.();
  if (
    !engine ||
    typeof slideWidth !== "number" ||
    slideWidth <= 0 ||
    typeof rendered !== "number" ||
    optionCount < 1
  ) {
    return;
  }
  const lowerBound = -((optionCount - 1) * slideWidth);
  const clamped = Math.min(0, Math.max(lowerBound, rendered));
  if (Math.abs(clamped - rendered) < 0.5) return;
  // Residual velocity can overshoot after a newer tab has retargeted inward.
  // Bound that destination independently; the rendered edge does not own it.
  const target = engine.target.get();
  engine.target.set(Math.min(0, Math.max(lowerBound, target)));
  engine.location.set(clamped);
  engine.offsetLocation.set(clamped);
  engine.previousLocation.set(clamped);
  engine.translate.to(clamped);
}

/** Embla's last interpolation can follow its settled test without emitting
 * another scroll frame. Normalize only that terminal snap, never a live drag
 * or in-flight frame, so WebKit cannot leave a neighboring pane's edge visible. */
function alignSettledSwipePosition(api: EmblaCarouselType, index: number): void {
  const engine = api.internalEngine?.();
  const width = engine?.slideRects?.[0]?.width;
  const rendered = engine?.offsetLocation?.get?.();
  if (!engine || typeof width !== "number" || width <= 0 ||
      typeof rendered !== "number" || !Number.isFinite(rendered) ||
      engine.dragHandler?.pointerDown?.()) return;
  const snap = index === 0 ? 0 : -(index * width);
  if (rendered === snap) return;
  engine.target.set(snap);
  engine.location.set(snap);
  engine.previousLocation.set(snap);
  engine.offsetLocation.set(snap);
  engine.scrollBody?.useDuration(0).seek().useBaseDuration();
  engine.translate.to(snap);
}

function isNestedHorizontalScrollTarget(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false;
  const marked = target.closest<HTMLElement>(`[${SWIPE_VIEWS_HORIZONTAL_SCROLL_ATTR}]`);
  if (marked) {
    if (isMotionActive()) return true;
    // When a horizontal sub-rail does not actually overflow, let the root
    // workspace pager own horizontal gestures across the body.
    if (marked.scrollWidth > 0 && marked.clientWidth > 0 && marked.scrollWidth <= marked.clientWidth + 4) {
      return false;
    }
    return true;
  }
  return false;
}

function findEdgePinnedHorizontalRail(
  target: EventTarget | null,
  rootNode: HTMLElement | null,
): HTMLElement | null {
  if (!(target instanceof Element) || isMotionActive()) return null;
  // Fast attribute path first: avoid walking ancestors or calling
  // getComputedStyle on every touchstart when a horizontal rail is marked.
  const marked = target.closest<HTMLElement>(
    `[${SWIPE_VIEWS_HORIZONTAL_SCROLL_ATTR}]`,
  );
  if (marked && (!rootNode || rootNode.contains(marked))) {
    if (marked.scrollWidth > marked.clientWidth + 4) {
      return marked;
    }
  }
  let node: HTMLElement | null =
    target instanceof HTMLElement ? target : target.parentElement;
  while (node && node !== rootNode && node !== document.body) {
    if (node.hasAttribute(SWIPE_VIEWS_HORIZONTAL_SCROLL_ATTR)) {
      if (node.scrollWidth > node.clientWidth + 4) return node;
      node = node.parentElement;
      continue;
    }
    const className = typeof node.className === "string" ? node.className : "";
    const inlineOverflowX = node.style.overflowX;
    const mayScrollX =
      inlineOverflowX === "auto" ||
      inlineOverflowX === "scroll" ||
      className.includes("overflow-x-auto") ||
      className.includes("overflow-x-scroll") ||
      className.includes("overflow-auto") ||
      className.includes("overflow-scroll");
    if (mayScrollX && node.scrollWidth > node.clientWidth + 4) {
      return node;
    }
    node = node.parentElement;
  }
  return null;
}

function isInteractiveTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    "button, input, select, textarea, a[href], [role='button'], [role='slider'], [contenteditable='true']",
  ));
}

function isFormControlOrSliderTarget(target: EventTarget | null): boolean {
  return target instanceof Element && Boolean(target.closest(
    "input, select, textarea, [role='slider'], [data-slot='slider'], [contenteditable='true'], [data-no-route-swipe]",
  ));
}

function isNestedSwipeViewsTarget(
  target: EventTarget | null,
  rootNode: HTMLElement,
): boolean {
  if (!(target instanceof Element)) return false;
  const closestSwipeViewsRoot = target.closest<HTMLElement>(
    "[data-swipe-views-root='true']",
  );
  return Boolean(closestSwipeViewsRoot && closestSwipeViewsRoot !== rootNode);
}

/**
 * Embla's own `scrollSnaps` can desync from its `slideRects` after certain
 * reInit/resize sequences: slideRects correctly reports N uniform-width
 * slides, but scrollSnaps keeps a shorter array from an earlier measurement
 * (observed directly: slideRects = [792, 792, 792], scrollSnaps = [0, -168]).
 * Patching scrollSnaps back in sync (used below, and by Embla's own drag
 * snapping) is necessary but not sufficient: `scrollTo(index)` resolves an
 * index through `indexCurrent.clone().set(index)` first, and that Counter's
 * upper bound is captured once at construction from the *original* (stale)
 * scrollSnaps length. It has no public setter, so a request for an index
 * beyond that stale bound is silently clamped down before the distance is
 * even computed -- observed directly: scrollTo(2) on a carousel whose Counter
 * still thinks max=1 computed a target of -792 (index 1's snap) instead of
 * -1584 (index 2's), because byIndex() only ever saw the clamped index.
 * There is no way to fix that bound from outside, so after asking Embla to
 * scroll, force the actual position to the correct absolute pixel computed
 * independently from slideRects, which we've confirmed stays accurate.
 */
function scrollToIndexSafely(
  api: EmblaCarouselType,
  index: number,
  jump?: boolean,
) {
  const engine = api.internalEngine?.();
  const slideRects = engine?.slideRects;
  const slideWidth = slideRects?.[0]?.width;
  const hasReliableWidth =
    typeof slideWidth === "number" &&
    slideWidth > 0 &&
    Boolean(slideRects?.length);

  // The engine's `limit` (its scroll bounds) is captured at construction from
  // the same stale measurement as scrollSnaps, and has no public setter. Its
  // rubber-band edge logic (ScrollBounds.constrain, run every animation
  // frame) treats any position beyond that stale limit as an out-of-bounds
  // overscroll and pulls the target back toward it -- observed directly:
  // forcing target to index 2's real position still settled back near 0,
  // because the animation loop kept fighting it back within the old bound.
  // Disabling it is safe here: the bound it would otherwise protect is wrong
  // for the carousel's real content, not a legitimate edge.
  if (engine && hasReliableWidth) {
    const expected = slideRects.map((_, i) => -(i * slideWidth));
    const current = engine.scrollSnaps;
    const isStale =
      current.length !== expected.length ||
      expected.some((value, i) => Math.abs((current[i] ?? NaN) - value) > 1);
    if (isStale) {
      current.splice(0, current.length, ...expected);
    }
    // Repairing the mutable snaps does not rebuild ScrollBounds' captured
    // limit. Keep stale bounds disabled on subsequent selections too; only a
    // genuinely remeasured engine may restore the normal edge guard.
    const limit = engine.limit;
    const boundsMatch =
      Boolean(limit) &&
      Math.abs(limit.min + (slideRects.length - 1) * slideWidth) <= 1 &&
      Math.abs(limit.max) <= 1;
    engine.scrollBounds?.toggleActive?.(!isStale && boundsMatch);
  }

  if (jump) {
    api.scrollTo(index, jump);
  } else {
    api.scrollTo(index);
  }

  if (engine && hasReliableWidth) {
    const correctTarget = -(index * slideWidth);
    engine.target.set(correctTarget);
    if (jump) {
      engine.location.set(correctTarget);
      engine.offsetLocation.set(correctTarget);
      engine.previousLocation.set(correctTarget);
      engine.translate.to(correctTarget);
    } else {
      engine.animation.start();
    }
  }
}

/**
 * Embla's own `selectedScrollSnap()` reads through the same stale-bounded
 * Counter documented above, so it can misreport the current pane even after
 * `scrollToIndexSafely` has corrected the actual rendered position --
 * observed directly: forcing a scroll to index 2 lands the pane on the
 * correct pixel, but the 'settle' event that follows still reports index 1,
 * which this component then propagated upward as a silent revert of the
 * user's own selection back to index 1. Resolve the effective index from the
 * real rendered position instead, which we've confirmed stays accurate; only
 * fall back to Embla's own counter when the geometry isn't available yet
 * (e.g. before first layout).
 */
function resolveVisualIndex(
  api: EmblaCarouselType,
  optionsLength: number,
): number {
  const engine = api.internalEngine?.();
  const slideWidth = engine?.slideRects?.[0]?.width;
  const rendered = engine?.offsetLocation?.get?.();
  if (
    engine &&
    typeof slideWidth === "number" &&
    slideWidth > 0 &&
    typeof rendered === "number" &&
    optionsLength > 0
  ) {
    const rawIndex = Math.round(-rendered / slideWidth);
    return Math.min(Math.max(rawIndex, 0), optionsLength - 1);
  }
  return api.selectedScrollSnap();
}

/** A rounded visual pane may still be leaving for a different pending snap. */
function isSelectionTargeted(
  api: EmblaCarouselType,
  index: number,
  optionsLength: number,
): boolean {
  const engine = api.internalEngine?.();
  const width = engine?.slideRects?.[0]?.width;
  const target = engine?.target?.get?.();
  if (typeof width === "number" && Number.isFinite(width) && width > 0 &&
      typeof target === "number" && Number.isFinite(target)) {
    return Math.abs(target + index * width) <= 1;
  }
  return resolveVisualIndex(api, optionsLength) === index;
}

/** Embla's selection changes before the outgoing pane has finished moving. */
function resolveSelectedIndex(api: EmblaCarouselType, optionsLength: number): number {
  const engine = api.internalEngine?.();
  const width = engine?.slideRects?.[0]?.width;
  const boundsMatch =
    typeof width === "number" &&
    width > 0 &&
    engine?.scrollSnaps?.length === optionsLength &&
    Math.abs((engine.limit?.min ?? NaN) + (optionsLength - 1) * width) <= 1;
  const selected = api.selectedScrollSnap();
  if ((!engine || boundsMatch) && selected >= 0 && selected < optionsLength) {
    return selected;
  }
  // `select` precedes compositor travel. With repaired snaps but stale
  // captured bounds, the rendered offset still belongs to the outgoing pane;
  // reporting it would undo the incoming selection. Embla's target already
  // identifies the selected snap, including a snap beyond its stale Counter.
  const target = engine?.target?.get?.();
  if (
    typeof width === "number" &&
    Number.isFinite(width) &&
    width > 0 &&
    typeof target === "number" &&
    Number.isFinite(target) &&
    optionsLength > 0
  ) {
    return Math.min(
      Math.max(Math.round(-target / width), 0),
      optionsLength - 1,
    );
  }
  return resolveVisualIndex(api, optionsLength);
}

interface SwipeViewsProps {
  /** Prevent gestures while the workspace cannot accept a selection. */
  disabled?: boolean;
  /** Place retained panes immediately on a tab press. Swipe physics are unchanged. */
  instantSelection?: boolean;
  /** Let a new press reach controls inside a touch-paged form. */
  preserveControlActivationAfterSwipe?: boolean;
  children: React.ReactNode;
  options: readonly { label: string; value: string }[];
  tabSetId: string;
  activeValue: string;
  /** Emits immediately when Embla selects a pane; route state remains authoritative. */
  onSelectionChange?: (value: string) => void;
  /**
   * Emits after a user swipe has settled on a pane. Query-backed workspaces
   * use this boundary to update the URL without putting Next navigation in
   * the pointer/scroll hot path.
   */
  onSelectionCommit?: (value: string) => void;
  /**
   * `"page"` is the standard for the tabs of a screen. The pager reaches the
   * screen's edges, so the gutters take a swipe too, and every page brings its
   * own gutter back: content rests where it was, and two pages keep both
   * gutters between them while they move.
   */
  panelInset?: "none" | "page";
  /** Space between panels while preserving the content width of a settled panel. */
  panelGap?: number;
  /**
   * Opt into a parent-owned vertical viewport. Workspace managers use this
   * when their toolbar and pagination live outside the scrollable row rail.
   * `"fill"` measures the remaining height of the app scroll root instead,
   * so the swipe works from the whole body below the pager's own content.
   */
  viewportMinHeight?: string;
  /**
   * Defaults to max content height so mounted panes can keep their existing
   * layout. Compact task panes can opt into the active pane's measured height.
   */
  heightMode?: "max" | "active";
  /**
   * Hold the outgoing pane's height while it slides away so tall content is
   * not clipped mid-transition. Short route-backed workspaces can opt out when
   * stale height is worse than clipping.
   */
  holdHeightDuringTransition?: boolean;
  className?: string;
}

export function SwipeViews({
  disabled = false,
  instantSelection = false,
  preserveControlActivationAfterSwipe = false,
  children,
  options,
  tabSetId,
  activeValue,
  onSelectionChange,
  onSelectionCommit,
  panelInset = "none",
  panelGap = 0,
  viewportMinHeight = SWIPE_VIEWPORT_MIN_HEIGHT,
  heightMode = "max",
  holdHeightDuringTransition = true,
  className,
}: SwipeViewsProps) {
  const mobile = useIsMobile();
  const keepControlActivation = mobile || preserveControlActivationAfterSwipe;
  const disabledRef = useRef(disabled);
  const dragClickPending = useRef(false);
  const suppressDraggedControlClickUntilRef = useRef(0);
  const releaseDragClick = (event: React.SyntheticEvent<HTMLDivElement>) => {
    if (!dragClickPending.current || !event.nativeEvent.isTrusted ||
      !isInteractiveTarget(event.target) ||
      isNestedSwipeViewsTarget(event.target, event.currentTarget) ||
      isNestedHorizontalScrollTarget(event.target)) return;

    // Embla clears its private drag-click latch on the next click or drag
    // start. A touch swipe can emit no click, and controls opt out of drags.
    // Consume the latch on the inert viewport only after a new control press.
    dragClickPending.current = false;
    event.currentTarget.dispatchEvent(new MouseEvent("click", { cancelable: true }));
  };
  useLayoutEffect(() => {
    disabledRef.current = disabled;
  }, [disabled]);
  const velocityTracker = useMemo(() => createPointerVelocityTracker(), []);
  const mouseDrag = useRef(false);
  const watchDrag = useCallback(
    (emblaApi: EmblaCarouselType, event: Event) => {
      if (
        disabledRef.current ||
        isFormControlOrSliderTarget(event.target) ||
        isNestedHorizontalScrollTarget(event.target) ||
        isNestedSwipeViewsTarget(event.target, emblaApi.rootNode())
      ) {
        return false;
      }
      mouseDrag.current = event.type === "mousedown";
      const point = mouseDrag.current ? event as MouseEvent : (event as TouchEvent).touches?.[0];
      if (point) velocityTracker.reset(point.clientX, event.timeStamp);
      return true;
    },
    [velocityTracker],
  );
  const viewportRef = useRef<HTMLDivElement>(null);
  const retained = useRef<EmblaCarouselType | null>(null);
  const slides = JSON.stringify([panelGap, ...options.map(option => option.value)]);
  const [pager, setPager] = useState<{ slides: string; api: EmblaCarouselType }>();
  const emblaApi = pager?.slides === slides ? pager.api : undefined;
  const panels = useMemo(() => React.Children.toArray(children), [children]);
  const selectedIndex = options.findIndex((option) => option.value === activeValue);
  const activeIndex = Math.max(0, selectedIndex);
  const activeIndexRef = useRef(activeIndex);
  useLayoutEffect(() => {
    activeIndexRef.current = activeIndex;
    if (!mobile) return;
    const track = viewportRef.current?.firstElementChild;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && track?.contains(focused) &&
        !track.children[activeIndex]?.contains(focused)) focused.blur();
  }, [activeIndex, mobile, slides]);

  // Activity disconnects layout and passive effects, but leaves insertion
  // effects installed until the slides change or this owner is deleted.
  useInsertionEffect(() => () => {
    retained.current?.destroy();
    retained.current = null;
  }, [slides]);

  useLayoutEffect(() => {
    const root = viewportRef.current;
    const track = root?.firstElementChild;
    if (!root || !(track instanceof HTMLElement)) return;
    const index = activeIndexRef.current;
    const api = retained.current;
    if (api && !isSelectionTargeted(api, index, options.length)) {
      scrollToIndexSafely(api, index, true);
    }
    // Fractional placement also covers rotation while hidden, before the
    // width observer can safely reconcile Embla's pixel stops.
    const page = root.closest<HTMLElement>("[dir]")?.dir === "rtl" ? index : -index;
    track.style.transform = `translate3d(calc(${page * 100}% + ${page * panelGap}px),0,0)`;
  }, [slides, panelGap, options.length]);

  useEffect(() => {
    const root = viewportRef.current;
    if (!root || retained.current) return;
    const attach = () => {
      const api = EmblaCarousel(root, {
        direction: root.closest<HTMLElement>("[dir]")?.dir === "rtl" ? "rtl" : "ltr",
        startIndex: activeIndexRef.current,
        align: "start",
        containScroll: false,
        duration: 16,
        dragThreshold: DRAG_THRESHOLD,
        watchDrag,
        // A Tab focus must not let Embla jump to an offscreen panel.
        watchFocus: false,
        // React owns the slide list, and the guarded width observer below
        // is the only resize path allowed to measure the engine.
        watchSlides: false,
        watchResize: false,
      });
      retained.current = api;
      setPager({ slides, api });
    };
    if (isMotionActive()) return scheduleLayoutRead(attach);
    return attach();
  }, [slides, watchDrag]);

  const isDraggingRef = useRef(false);
  const programmaticSelectionRef = useRef(false);
  // True from the moment a tapped pane starts moving until Embla settles on it.
  // Together with `isDraggingRef` this is what the strip reads as "the pager
  // owns the indicator", so the pill tracks the pane instead of running its own
  // 240ms transition against it.
  const isAnimatingRef = useRef(false);
  const hasMovedSincePointerDownRef = useRef(false);
  const lastReportedValueRef = useRef(activeValue);
  // A tab press or swipe can precede its route echo. Geometry repair must
  // retain that intent rather than restoring the previous URL's selection.
  const selectionValueRef = useRef(activeValue);
  const gestureStartValueRef = useRef(activeValue);
  // The pane this gesture has already been reported for, so the final settle
  // never reports the same arrival twice.
  const arrivedValueRef = useRef<string | null>(null);
  useLayoutEffect(() => {
    selectionValueRef.current = activeValue;
  }, [activeValue]);
  // The height the viewport is currently rendering. Read when a transition
  // begins so the outgoing pane is never clipped on its way out; see the
  // measurement effect below.
  const renderedHeightRef = useRef<number | null>(null);
  const heightFloorRef = useRef<number | null>(null);
  const measuredValueRef = useRef<string | null>(null);
  const measuredHeightRef = useRef<number | null>(null);
  const applyHeight = useCallback((height: number | null) => {
    if (renderedHeightRef.current === height) return;
    renderedHeightRef.current = height;
    // Height is a single viewport write at arrival. Sending it through state
    // reconciles every panel and its refs again after selection.
    const viewport = viewportRef.current;
    if (viewport) viewport.style.height = height === null ? "" : `${height}px`;
  }, []);

  // One pager per tab set, declared for the whole time it is mounted. The strip
  // asks before doing its own optimistic write on a tap -- see
  // `registerTopShellTabPager`.
  useEffect(() => registerTopShellTabPager(tabSetId), [tabSetId]);

  // Read by the measurement-reconciliation effect below, which must not itself
  // re-run on every selection change (re-subscribing its observer each time),
  // but still needs the CURRENT selection whenever it does fire.
  const activeValueRef = useRef(activeValue);
  const optionsRef = useRef(options);
  useEffect(() => {
    activeValueRef.current = activeValue;
    optionsRef.current = options;
  }, [activeValue, activeIndex, options]);

  /**
   * The viewport height, in `heightMode="active"`, follows the SELECTED pane.
   * On its own that is a step change one frame after the selection flips --
   * and the selection flips at the START of the pane motion, not the end.
   *
   * Measured on the Location hub at 390px: tapping People while standing on
   * Menu took the viewport from 1400px to 520px at t=99ms, when the outgoing
   * Menu pane was still at x=-43 -- 89% of it still on screen and now clipped
   * to a third of its height. 880px of content the person was looking at
   * disappeared while it was still in front of them, which is exactly what
   * "the content disappears, then the next content appears" describes.
   *
   * So the height is floored at whatever was already rendered for as long as
   * the pager is moving, and releases cleanly in one layout pass once the
   * outgoing pane has cleared the viewport (never animating `height` frame by
   * frame on the main thread).
   */
  useEffect(() => {
    if (heightMode !== "active") {
      heightFloorRef.current = null;
      measuredHeightRef.current = null;
      applyHeight(null);
      return;
    }

    const activeNode = viewportRef.current?.firstElementChild?.children[selectedIndex];
    if (!activeNode) return;

    // Raise the floor to whatever is already on screen BEFORE the incoming
    // panel is measured, in the same pass, so the two can never be ordered the
    // wrong way round.
    if (measuredValueRef.current !== activeValue) {
      measuredValueRef.current = activeValue;
      if (holdHeightDuringTransition && renderedHeightRef.current !== null) {
        heightFloorRef.current = Math.max(
          heightFloorRef.current ?? 0,
          renderedHeightRef.current,
        );
      } else {
        heightFloorRef.current = null;
      }
    }

    measuredHeightRef.current = null;
    let cancel: (() => void) | undefined;
    const publishHeight = () => {
      const measured = measuredHeightRef.current;
      // A stream can resize the same pane many times under a finger.
      // Publish only its latest size at arrival, or on a tap with no settle.
      if (measured === null || isDraggingRef.current || isAnimatingRef.current) return;
      applyHeight(Math.max(measured, heightFloorRef.current ?? 0));
    };
    const measure = () => {
      cancel?.();
      cancel = scheduleLayoutRead(() => {
        measuredHeightRef.current = activeNode.scrollHeight;
        publishHeight();
      });
    };
    if (typeof ResizeObserver === "undefined") {
      measure();
      window.addEventListener("resize", measure, { passive: true });
      return () => {
        cancel?.();
        window.removeEventListener("resize", measure);
      };
    }

    // Active panes are auto-height and unclamped. Use their delivered size
    // for both growth and floor release, without forcing layout on selection.
    if (typeof ResizeObserverEntry === "undefined") measure();
    let writeFrame: number | undefined;
    const observer = new ResizeObserver(([entry]) => {
      const height = entry?.borderBoxSize?.[0]?.blockSize;
      if (height === undefined) return measure();
      // Swipe arrival needs the current measurement immediately. The viewport
      // is itself observed, so resizing it during delivery causes a resize loop.
      measuredHeightRef.current = Math.ceil(height);
      if (writeFrame !== undefined || isDraggingRef.current || isAnimatingRef.current) return;
      writeFrame = window.requestAnimationFrame(() => {
        writeFrame = undefined;
        publishHeight();
      });
    });
    observer.observe(activeNode);
    return () => {
      if (writeFrame !== undefined) window.cancelAnimationFrame(writeFrame);
      cancel?.();
      observer.disconnect();
    };
  }, [activeValue, selectedIndex, applyHeight, heightMode, holdHeightDuringTransition]);

  // On return the observer supplies the viewport size after layout. Reuse
  // the old stops until then, including for a drag during the tab slide.
  const checkedWidth = useRef(false);
  useEffect(() => {
    if (!emblaApi) return;
    const api = emblaApi;
    const root = api.rootNode();
    let cancelRead: (() => void) | undefined;
    let lastWidth = -1;
    let pendingObservedWidth: number | undefined;
    let pendingAfterGesture = false;

    const reconcile = (observedWidth?: number) => {
      // Never fight a finger that is mid-drag; Embla owns the position then.
      if (isDraggingRef.current) {
        pendingAfterGesture = true;
        if (typeof observedWidth === "number" && observedWidth > 0) {
          pendingObservedWidth = observedWidth;
        }
        return;
      }

      // During a snap/tab animation, never force a synchronous
      // getBoundingClientRect() layout read. Only reconcile mid-flight when a
      // ResizeObserver entry reports an actual container width change.
      if (isAnimatingRef.current) {
        if (
          typeof observedWidth !== "number" ||
          observedWidth <= 0 ||
          (lastWidth !== -1 && Math.abs(observedWidth - lastWidth) <= 0.5)
        ) {
          pendingAfterGesture = true;
          return;
        }
      }

      pendingAfterGesture = false;
      const width =
        typeof observedWidth === "number" && observedWidth > 0
          ? observedWidth
          : root.getBoundingClientRect().width;
      // A hidden/unlaid-out pane measures 0; re-measuring against that would
      // bake in a worse value than whatever is already held.
      if (width <= 0) return;

      const engine = api.internalEngine?.();
      const engineWidth = engine?.containerRect?.width;
      const direction = root.closest<HTMLElement>("[dir]")?.dir === "rtl" ? "rtl" : "ltr";
      const directionChanged = engine?.options && engine.options.direction !== direction;
      const widthChanged =
        lastWidth !== -1 && Math.abs(width - lastWidth) > 0.5;
      const engineIsStale =
        typeof engineWidth === "number" && Math.abs(engineWidth - width) > 1;
      lastWidth = width;

      // A late panel can leave fewer snap points than actual slides.
      const containerChildCount = api.containerNode?.().children.length;
      const engineSnapCount = engine?.scrollSnaps?.length;
      const slideCountStale =
        typeof containerChildCount === "number" &&
        typeof engineSnapCount === "number" &&
        containerChildCount !== engineSnapCount;

      const targetIdx = optionsRef.current.findIndex(
        (opt) => opt.value === selectionValueRef.current,
      );

      // Where the pane is trying to go, against where the selected pane belongs.
      // Checking `target` instead of `offsetLocation` allows normal animations
      // to proceed without being aborted as "misaligned" mid-flight.
      const targetAt = engine?.target?.get?.();
      const belongsAt = engine?.scrollSnaps?.[targetIdx];
      const misaligned =
        targetIdx !== -1 &&
        typeof targetAt === "number" &&
        typeof belongsAt === "number" &&
        Math.abs(targetAt - belongsAt) > 1;

      const remeasure = widthChanged || engineIsStale || slideCountStale || directionChanged;
      if (!remeasure && !misaligned) return;
      // A tab press starts travel before the route reports its new value.
      // Position-only repair against that old value would snap the pager back
      // mid-animation. Real geometry changes still require immediate repair.
      if (isAnimatingRef.current && !remeasure)
        return;

      // Re-measure only when the measurement is the thing at fault; reInit()
      // preserves whatever index the engine believes it is on, which may
      // itself have drifted, so re-assert the app's selection either way --
      // jumping rather than animating, so the repair is never itself visible.
      if (remeasure) api.reInit({ direction });
      if (targetIdx !== -1) {
        scrollToIndexSafely(api, targetIdx, true);
        // A geometry repair jumps without scroll/settle events. Publish its
        // resting position here too, or the shell retains the prior highlight.
        isAnimatingRef.current = false;
        setTopShellTabSwipeState(tabSetId, targetIdx, false);
      }
    };

    const schedule = (observedWidth?: number) => {
      if (typeof observedWidth === "number" && observedWidth > 0) {
        pendingObservedWidth = observedWidth;
      }
      cancelRead?.();
      const read = () => {
        if (isMotionActive()) {
          cancelRead = afterMotion(read);
          return;
        }
        const nextWidth = pendingObservedWidth;
        pendingObservedWidth = undefined;
        reconcile(nextWidth);
      };
      cancelRead = isMotionActive() ? afterMotion(read) : scheduleLayoutRead(read);
    };
    const onResizeEntries = (entries: ResizeObserverEntry[]) => {
      const entry = entries[0];
      const boxWidth =
        entry?.borderBoxSize?.[0]?.inlineSize ?? entry?.contentRect?.width;
      schedule(typeof boxWidth === "number" && boxWidth > 0 ? boxWidth : undefined);
    };
    const onPointerUpReconcile = () => {
      if (!hasMovedSincePointerDownRef.current && pendingAfterGesture) {
        schedule();
      }
    };
    const onSettleReconcile = () => {
      // Check snap count and position against the last observed width. A
      // resize during a drag takes precedence over the pre-gesture width.
      schedule(pendingObservedWidth ?? (observer ? lastWidth : undefined));
    };
    if (!checkedWidth.current && !isMotionActive()) reconcile();
    else if (typeof ResizeObserver === "undefined" || typeof ResizeObserverEntry === "undefined") schedule();
    checkedWidth.current = true;
    const observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(onResizeEntries);
    observer?.observe(root);
    // A resize observed during a drag is reconciled once Embla settles (or on
    // pointerUp when no drag travel occurred), never during active snap frames.
    api.on("pointerUp", onPointerUpReconcile);
    api.on("settle", onSettleReconcile);
    const onWindowResize = () => schedule();
    if (!observer) window.addEventListener("resize", onWindowResize, { passive: true });
    return () => {
      observer?.disconnect();
      api.off("pointerUp", onPointerUpReconcile);
      api.off("settle", onSettleReconcile);
      window.removeEventListener("resize", onWindowResize);
      cancelRead?.();
    };
  }, [emblaApi, tabSetId]);

  /**
   * Lets the viewport come down to the pane the person is now looking at.
   *
   * Called the moment the outgoing pane is off screen -- NOT when Embla's
   * spring finally converges. Those are ~400ms apart: the panes are visually
   * in place by ~420ms and `settle` does not fire until ~850ms, so waiting for
   * it left a tall empty area under a short tab for most of half a second.
   */
  const releaseHeightFloor = useCallback(() => {
    if (isDraggingRef.current && emblaApi?.internalEngine?.().dragHandler?.pointerDown?.()) return;
    heightFloorRef.current = null;
    if (measuredHeightRef.current !== null) applyHeight(measuredHeightRef.current);
  }, [applyHeight, emblaApi]);

  const syncTabIndicator = useCallback(
    (pagerOwned?: boolean) => {
      if (!emblaApi) return null;
      const engine = emblaApi.internalEngine?.();
      const width = engine?.slideRects?.[0]?.width;
      const rendered = engine?.offsetLocation?.get?.();
      const scrollProgress = emblaApi.scrollProgress?.();
      // Total scroll bounds can lag repaired snap points after a resize. Follow
      // the rendered pane position so form presses cannot shift the highlight.
      const position =
        typeof width === "number" && width > 0 &&
        typeof rendered === "number" && Number.isFinite(rendered)
          ? clampSwipePosition(-rendered / width, options.length)
          : typeof scrollProgress === "number" && Number.isFinite(scrollProgress)
          ? clampSwipePosition(
              scrollProgress * Math.max(0, options.length - 1),
              options.length,
            )
          : resolveVisualIndex(emblaApi, options.length);
      setTopShellTabSwipeState(
        tabSetId,
        position,
        pagerOwned ?? (isDraggingRef.current || isAnimatingRef.current),
      );
      return position;
    },
    [emblaApi, options.length, tabSetId],
  );

  /**
   * Moves the pager to a selection made somewhere else -- a shell tab tap, a
   * deep link, a voice action -- and claims the shared indicator variable for
   * the whole flight, so the pill is that same motion rather than a second
   * animation racing it.
   *
   * `viaRoute` is the press path, where the consumer's own navigation is
   * already in flight. Under Reduce Motion that path does NOT move the pane
   * here: it lets the route land and the effect below place the pane the
   * instant `activeValue` arrives.
   *
   * Reporting the selection from here instead was tried and abandoned. Embla
   * emits neither `select` nor `settle` for a jump, so the jump had to report
   * upward itself -- and every version of that raced the consumer's own
   * navigation, because a tab press on the deployed build takes the whole
   * document with it. Synchronously it put a second `requestNavigation` ahead
   * of the strip's in the same tick and the press produced no history write at
   * all; on an animation frame it never ran in a context that was not being
   * painted; on a timer it still intermittently lost to the navigation.
   * Letting the route stay the only reporter removes the race rather than
   * re-timing it, and Reduce Motion still gets a placed pane rather than a
   * travelled one.
   */
  const scrollToSelection = useCallback(
    (api: EmblaCarouselType, index: number, viaRoute = false) => {
      // The tab/route owner already commits this choice. Embla's synchronous
      // select and later settle are presentation receipts, not another intent.
      programmaticSelectionRef.current = true;
      selectionValueRef.current = optionsRef.current[index]?.value ?? activeValueRef.current;
      if (instantSelection || prefersReducedMotion()) {
        if (viaRoute) return;
        isAnimatingRef.current = false;
        scrollToIndexSafely(api, index, true);
        setTopShellTabSwipeState(tabSetId, Math.max(0, index), false);
        releaseHeightFloor();
        programmaticSelectionRef.current = false;
        return;
      }
      isAnimatingRef.current = true;
      scrollToIndexSafely(api, index);
      api.internalEngine?.().scrollBody?.useDuration(TAB_SELECTION_DURATION)
        .useFriction(TAB_SELECTION_FRICTION);
      syncTabIndicator(true);
    },
    [instantSelection, releaseHeightFloor, syncTabIndicator, tabSetId],
  );

  // The route is the selection authority. Page swipes report their new value
  // upward, and shell tab clicks update that same route-backed prop.
  useEffect(() => {
    if (!emblaApi) return;
    const targetIdx = selectedIndex;
    const engine = emblaApi.internalEngine?.();
    const width = engine?.slideRects?.[0]?.width;
    if (targetIdx !== -1 && !isSelectionTargeted(emblaApi, targetIdx, options.length)) {
      scrollToSelection(emblaApi, targetIdx);
    } else {
      const rendered = engine?.offsetLocation?.get?.();
      // A delayed route echo can follow the last rendered frame. Recover the
      // height without waiting for another scroll event, but keep indicator
      // ownership until settle and never release while the leaving pane shows.
      if (targetIdx !== -1 && typeof width === "number" && width > 0 &&
          typeof rendered === "number" && Number.isFinite(rendered) &&
          Math.abs(rendered + targetIdx * width) <= ARRIVED_TOLERANCE_PX) {
        syncTabIndicator();
        releaseHeightFloor();
      }
      if (!isDraggingRef.current && !isAnimatingRef.current && !hasMovedSincePointerDownRef.current) {
        setTopShellTabSwipeState(tabSetId, Math.max(0, targetIdx), false);
        releaseHeightFloor();
      }
    }
    lastReportedValueRef.current = activeValue;
  }, [
    emblaApi,
    activeValue,
    selectedIndex,
    options.length,
    releaseHeightFloor,
    scrollToSelection,
    syncTabIndicator,
    tabSetId,
  ]);

  // Publish selection at Embla's `select` point. Waiting for `settle` made
  // query-backed tabs look stale on iOS and delayed the visible panel state.
  // As a transition, so the page drawing its new state never holds up a frame.
  const onSelect = useCallback(() => {
    if (!emblaApi || programmaticSelectionRef.current || !isDraggingRef.current) return;
    const currentIdx = resolveSelectedIndex(emblaApi, options.length);
    const newValue = options[currentIdx]?.value;
    if (newValue) {
      selectionValueRef.current = newValue;
      // A fast flick selects its snap on pointer-up before the first scroll
      // frame. Keep that gesture alive until its compositor motion settles.
      hasMovedSincePointerDownRef.current = true;
    }
    if (newValue && newValue !== activeValueRef.current) {
      lastReportedValueRef.current = newValue;
      startTransition(() => onSelectionChange?.(newValue));
    }
  }, [emblaApi, onSelectionChange, options]);

  // Reports the pane a swipe came to rest on, once per gesture.
  const reportArrival = useCallback((index: number) => {
    const newValue = options[index]?.value;
    if (!newValue || arrivedValueRef.current === newValue) return;
    arrivedValueRef.current = newValue;
    if (newValue !== lastReportedValueRef.current) {
      lastReportedValueRef.current = newValue;
      startTransition(() => onSelectionChange?.(newValue));
    }
    selectionValueRef.current = newValue;
    // Also a transition: an urgent update here would finish a page that is still
    // being drawn in one piece, and hold the last frames of the slide.
    if (newValue !== gestureStartValueRef.current) {
      startTransition(() => onSelectionCommit?.(newValue));
    }
  }, [onSelectionChange, onSelectionCommit, options]);
  // The scroll listener below clears the live gesture when it re-subscribes, so
  // it reads the current reporter here instead of depending on it.
  const reportArrivalRef = useRef(reportArrival);
  useLayoutEffect(() => { reportArrivalRef.current = reportArrival; }, [reportArrival]);

  // A settle can only reconcile a snap that changed after selection (for
  // example a cancelled drag); it never owns the first route update.
  const onSettle = useCallback(() => {
    if (!emblaApi) return;
    const programmatic = programmaticSelectionRef.current;
    const userSwipe = !programmatic && isDraggingRef.current && hasMovedSincePointerDownRef.current;
    programmaticSelectionRef.current = false;
    const currentIdx = resolveVisualIndex(emblaApi, options.length);
    alignSettledSwipePosition(emblaApi, currentIdx);
    emblaApi.internalEngine?.().scrollBody?.useBaseDuration().useBaseFriction();
    // Embla continues its snap after the finger lifts. Keep the tab indicator
    // bound to the same compositor progress through that settle phase instead
    // of letting it jump back to the route-selected index mid-pane motion.
    isDraggingRef.current = false;
    isAnimatingRef.current = false;
    hasMovedSincePointerDownRef.current = false;
    setTopShellTabSwipeState(tabSetId, currentIdx, false);
    releaseHeightFloor();
    if (userSwipe) reportArrival(currentIdx);
  }, [
    emblaApi,
    options.length,
    releaseHeightFloor,
    reportArrival,
    tabSetId,
  ]);

  const fillMode = viewportMinHeight === SWIPE_VIEWPORT_FILL;
  const [fill, setFill] = useState<ReturnType<typeof measureFill>>(null);

  useEffect(() => {
    if (!emblaApi || !fillMode) return;
    const viewport = emblaApi.rootNode();
    if (!viewport) return;
    const scrollRoot = viewport.closest<HTMLElement>(APP_SCROLL_ROOT_SELECTOR);
    if (!scrollRoot) return;

    let cancelRead: (() => void) | undefined;
    let pendingAfterGesture = false;
    // What decides where the pager starts: the root (keyboard, orientation,
    // chrome), every ancestor between it and the pager, and whatever sits above
    // the pager inside those ancestors. The last group matters because a page
    // column that already fills the root keeps its own size when a notice above
    // the pager closes. Only the notice reports that change, and without it the
    // pager stayed short and the space below it took no swipe.
    const observed = new Set<Element>();
    const watchLayout = () => {
      if (!observer) return;
      for (const element of observed) {
        if (element.isConnected) continue;
        observer.unobserve(element);
        observed.delete(element);
      }
      // Observing an element again reports it again, so each is added once.
      const watch = (element: Element) => {
        if (observed.has(element)) return;
        observed.add(element);
        observer.observe(element);
      };
      watch(scrollRoot);
      for (
        let node: HTMLElement | null = viewport;
        node && node !== scrollRoot;
        node = node.parentElement
      ) {
        if (node !== viewport) watch(node);
        for (
          let above = node.previousElementSibling;
          above;
          above = above.previousElementSibling
        ) {
          watch(above);
        }
      }
    };
    const measure = () => {
      if (isDraggingRef.current || isAnimatingRef.current) {
        pendingAfterGesture = true;
        return;
      }
      if (cancelRead) return;
      cancelRead = scheduleLayoutRead(() => {
        cancelRead = undefined;
        if (isDraggingRef.current || isAnimatingRef.current) {
          pendingAfterGesture = true;
          return;
        }
        pendingAfterGesture = false;
        watchLayout();
        const next = measureFill(viewport);
        setFill((current) =>
          current?.minHeight === next?.minHeight && current?.below === next?.below ? current : next);
      });
    };
    const onSettleFill = () => {
      if (pendingAfterGesture) {
        pendingAfterGesture = false;
        measure();
      }
    };

    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(measure);
    measure();
    emblaApi.on("settle", onSettleFill);
    if (!observer) {
      window.addEventListener("resize", measure, { passive: true });
      return () => {
        emblaApi.off("settle", onSettleFill);
        cancelRead?.();
        window.removeEventListener("resize", measure);
      };
    }
    return () => {
      emblaApi.off("settle", onSettleFill);
      cancelRead?.();
      observer.disconnect();
    };
  }, [emblaApi, fillMode]);

  useEffect(() => {
    if (!emblaApi) return;
    return subscribeTopShellTabSelection((selection) => {
      if (selection.tabSetId !== tabSetId) return;
      const targetIndex = options.findIndex(
        (option) => option.value === selection.value,
      );
      if (targetIndex >= 0) selectionValueRef.current = selection.value;
      if (
        targetIndex < 0 ||
        isSelectionTargeted(emblaApi, targetIndex, options.length)
      )
        return;
      // A top-tab press starts the compositor motion immediately. Waiting for
      // Next searchParams made the tab ink update first and the pane lag behind.
      scrollToSelection(emblaApi, targetIndex, true);
    });
  }, [emblaApi, options, scrollToSelection, tabSetId]);

  useEffect(() => {
    if (!emblaApi) return;
    emblaApi.on("select", onSelect);
    emblaApi.on("settle", onSettle);

    return () => {
      emblaApi.off("select", onSelect);
      emblaApi.off("settle", onSettle);
    };
  }, [emblaApi, onSelect, onSettle]);

  useEffect(() => {
    if (!emblaApi) return;
    const onScroll = () => {
      clampRenderedSwipeBounds(emblaApi, options.length);
      const position = syncTabIndicator();
      if (typeof position !== "number") return;
      const active = activeIndexRef.current;
      if (Math.abs(position - active) > 0.001) {
        hasMovedSincePointerDownRef.current = true;
      }
      // Release the height floor the moment the outgoing pane's trailing edge
      // clears the viewport, which is what actually ends the clipping risk.
      //
      // Measured in px rather than in index units so the threshold means the
      // same thing at 320px and at 1440px, and read from Embla's own cached
      // slide width so this stays off the layout path on a per-frame handler.
      // `settle` is only the backstop -- it does not fire until Embla's spring
      // numerically converges at ~850ms, which is ~400ms after the panes are
      // visually in place.
      const slideWidth =
        emblaApi.internalEngine?.().slideRects?.[0]?.width ?? 0;
      const offsetPx =
        Math.abs(position - active) * (slideWidth > 0 ? slideWidth : 0);
      if (slideWidth > 0 && offsetPx <= ARRIVED_TOLERANCE_PX) {
        releaseHeightFloor();
      }
      // A released swipe is final once its own destination is in place. The
      // spring still has an imperceptible tail to run, and is left to run it,
      // but the page must not wait for that tail to learn where the person is.
      const arrivedIndex = Math.round(position);
      if (
        isDraggingRef.current && hasMovedSincePointerDownRef.current &&
        !programmaticSelectionRef.current && slideWidth > 0 &&
        !emblaApi.internalEngine?.().dragHandler?.pointerDown?.() &&
        Math.abs(position - arrivedIndex) * slideWidth <= ARRIVED_TOLERANCE_PX &&
        isSelectionTargeted(emblaApi, arrivedIndex, options.length)
      ) {
        reportArrivalRef.current(arrivedIndex);
      }
    };
    let restoreTarget: (() => void) | undefined;
    const clearRelease = () => {
      restoreTarget?.();
      restoreTarget = undefined;
    };
    const onPointerDown = () => {
      clearRelease();
      const engine = emblaApi.internalEngine?.();
      const width = engine?.slideRects?.[0]?.width;
      if (engine?.scrollTo && typeof width === "number" && width > 0) {
        const start = resolveVisualIndex(emblaApi, options.length);
        const mouse = mouseDrag.current;
        const node = mouse ? engine.ownerDocument : emblaApi.rootNode();
        let velocity = 0;
        const move = (event: Event) => {
          const point = mouse ? event as MouseEvent : (event as TouchEvent).touches[0];
          if (point) velocityTracker.push(point.clientX, event.timeStamp);
        };
        const release = (event: Event) => {
          velocity = -engine.axis.direction(velocityTracker.velocityPxPerSec(event.timeStamp));
        };
        node.addEventListener(mouse ? "mousemove" : "touchmove", move, { capture: true, passive: true });
        node.addEventListener(mouse ? "mouseup" : "touchend", release, true);

        // Embla 8 releases through distance before pointerUp. Replace its
        // selected-index step here so no offscreen selection reaches the route.
        const { distance } = engine.scrollTo;
        engine.scrollTo.distance = (force, snap) => {
          if (!snap) return distance(force, false);
          const rendered = engine.offsetLocation.get();
          const target = engine.target.get();
          // A flick can finish before the first drag frame is drawn.
          const offset = Math.abs(rendered + start * width) <= ARRIVED_TOLERANCE_PX ? target : rendered;
          const speed = Math.abs(target + start * width) > DRAG_THRESHOLD ? velocity : 0;
          const index = releasePage(start, -offset / width, speed, options.length);
          distance(-index * width - target, true);
        };
        restoreTarget = () => {
          node.removeEventListener(mouse ? "mousemove" : "touchmove", move, true);
          node.removeEventListener(mouse ? "mouseup" : "touchend", release, true);
          engine.scrollTo.distance = distance;
        };
      }
      arrivedValueRef.current = null;
      dragClickPending.current = false;
      suppressDraggedControlClickUntilRef.current = 0;
      gestureStartValueRef.current = selectionValueRef.current;
      programmaticSelectionRef.current = false;
      isDraggingRef.current = true;
      // A finger landing mid-flight takes over from the tap that started it.
      isAnimatingRef.current = false;
      hasMovedSincePointerDownRef.current = false;
      syncTabIndicator(true);
    };
    const onPointerUp = () => {
      clearRelease();
      // Preserve the progress-driven indicator until Embla settles after a
      // real horizontal move. A tap or vertical intent has no settle motion,
      // so it can return to route-driven state immediately.
      if (hasMovedSincePointerDownRef.current) {
        dragClickPending.current = keepControlActivation;
        suppressDraggedControlClickUntilRef.current =
          (typeof performance !== "undefined" ? performance.now() : Date.now()) + 420;
        syncTabIndicator(true);
        return;
      }
      isDraggingRef.current = false;
      releaseHeightFloor();
      syncTabIndicator(false);
    };

    syncTabIndicator();
    emblaApi.on("scroll", onScroll);
    emblaApi.on("pointerDown", onPointerDown);
    emblaApi.on("pointerUp", onPointerUp);
    emblaApi.on("reInit", clearRelease);

    return () => {
      clearRelease();
      emblaApi.off("reInit", clearRelease);
      emblaApi.off("scroll", onScroll);
      emblaApi.off("pointerDown", onPointerDown);
      emblaApi.off("pointerUp", onPointerUp);
      isDraggingRef.current = false;
      isAnimatingRef.current = false;
      hasMovedSincePointerDownRef.current = false;
    };
  }, [
    emblaApi,
    options.length,
    keepControlActivation,
    velocityTracker,
    releaseHeightFloor,
    syncTabIndicator,
  ]);

  // Edge handoff from nested horizontal sub-rails (e.g. ticker or chip strips):
  // when a sub-rail is already pinned at its left or right scroll boundary and
  // the user swipes further past that edge, hand off to the root workspace tab
  // pager so the gesture never feels dead at a rail boundary.
  useEffect(() => {
    if (!emblaApi) return;
    const root = emblaApi.rootNode();
    if (!root) return;
    const direction = root.closest<HTMLElement>("[dir]")?.dir;
    const sign = direction === "rtl" ? -1 : 1;
    let handoff: {
      startX: number;
      startY: number;
      velocity: ReturnType<typeof createPointerVelocityTracker>;
      rootWidth: number;
      atStart: boolean;
      atEnd: boolean;
      locked: "undecided" | "handoff" | "rail";
    } | null = null;

    const onTouchStart = (event: TouchEvent) => {
      if (disabledRef.current || event.touches.length !== 1 || emblaApi.internalEngine?.().dragHandler?.pointerDown?.()) {
        handoff = null;
        return;
      }
      const touch = event.touches[0];
      if (!touch || isFormControlOrSliderTarget(event.target) || isNestedSwipeViewsTarget(event.target, root)) {
        handoff = null;
        return;
      }
      const rail = findEdgePinnedHorizontalRail(event.target, root);
      if (!rail) {
        handoff = null;
        return;
      }
      const max = rail.scrollWidth - rail.clientWidth;
      const left = rail.closest<HTMLElement>("[dir]")?.dir === "rtl" ? max + rail.scrollLeft : rail.scrollLeft;
      const offset = direction === "rtl" ? max - left : left;
      const atStart = offset <= 1;
      const atEnd = offset >= max - 2;
      if (!atStart && !atEnd) {
        handoff = null;
        return;
      }
      const cachedWidth =
        emblaApi.internalEngine?.().containerRect?.width ?? root.clientWidth;
      const velocity = createPointerVelocityTracker();
      velocity.reset(touch.clientX, event.timeStamp);
      handoff = {
        startX: touch.clientX,
        startY: touch.clientY,
        velocity,
        rootWidth: Math.max(1, cachedWidth || 1),
        atStart,
        atEnd,
        locked: "undecided",
      };
    };

    const onTouchMove = (event: TouchEvent) => {
      if (!handoff || event.touches.length !== 1) return;
      const touch = event.touches[0];
      if (!touch) return;
      handoff.velocity.push(touch.clientX, event.timeStamp);
      const dx = (touch.clientX - handoff.startX) * sign;
      const dy = touch.clientY - handoff.startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      if (handoff.locked === "undecided") {
        if (absX < 10 && absY < 10) return;
        const pullsPastStart = dx > 0 && handoff.atStart && activeIndexRef.current > 0;
        const pullsPastEnd = dx < 0 && handoff.atEnd && activeIndexRef.current < options.length - 1;
        if (absX > absY * 1.4 && (pullsPastStart || pullsPastEnd)) {
          handoff.locked = "handoff";
        } else {
          handoff.locked = "rail";
          handoff = null;
          return;
        }
      }
      if (handoff.locked !== "handoff") return;
      const nextPos = clampSwipePosition(
        activeIndexRef.current - dx / handoff.rootWidth,
        options.length,
      );
      setTopShellTabSwipeState(tabSetId, nextPos, true);
    };

    const onTouchEnd = (event: TouchEvent) => {
      if (!handoff) return;
      const current = handoff;
      handoff = null;
      if (current.locked !== "handoff" || event.changedTouches.length !== 1) return;
      const touch = event.changedTouches[0];
      if (!touch) return;
      const dx = (touch.clientX - current.startX) * sign;
      const dy = touch.clientY - current.startY;
      const absX = Math.abs(dx);
      const absY = Math.abs(dy);
      const start = activeIndexRef.current;
      const speed = -sign * current.velocity.velocityPxPerSec(event.timeStamp);
      const targetIndex = releasePage(start, start - dx / current.rootWidth, speed, options.length);
      if (targetIndex !== start && absX > absY * 1.35 && absX >= 24) {
        suppressDraggedControlClickUntilRef.current =
          (typeof performance !== "undefined" ? performance.now() : Date.now()) + 420;
        const nextValue = options[targetIndex]?.value;
        scrollToSelection(emblaApi, targetIndex);
        if (nextValue && nextValue !== activeValueRef.current) {
          lastReportedValueRef.current = nextValue;
          startTransition(() => {
            onSelectionChange?.(nextValue);
            onSelectionCommit?.(nextValue);
          });
        }
      } else {
        setTopShellTabSwipeState(tabSetId, activeIndexRef.current, false);
      }
    };

    const onCancel = () => {
      if (handoff?.locked === "handoff") {
        setTopShellTabSwipeState(tabSetId, activeIndexRef.current, false);
      }
      handoff = null;
    };

    root.addEventListener("touchstart", onTouchStart, { passive: true });
    root.addEventListener("touchmove", onTouchMove, { passive: true });
    root.addEventListener("touchend", onTouchEnd, { passive: true });
    root.addEventListener("touchcancel", onCancel, { passive: true });
    return () => {
      root.removeEventListener("touchstart", onTouchStart);
      root.removeEventListener("touchmove", onTouchMove);
      root.removeEventListener("touchend", onTouchEnd);
      root.removeEventListener("touchcancel", onCancel);
    };
  }, [emblaApi, onSelectionChange, onSelectionCommit, options, scrollToSelection, tabSetId]);

  useEffect(() => () => {
    if (!emblaApi || retained.current !== emblaApi) return;
    // Retire an interrupted gesture after the selection listeners detach.
    const engine = emblaApi.internalEngine?.();
    if (engine?.dragHandler?.pointerDown()) {
      emblaApi.rootNode().dispatchEvent(new Event("touchcancel"));
    }
    engine?.animation?.stop?.();
    const index = activeIndexRef.current;
    if (emblaApi.selectedScrollSnap() !== index) emblaApi.scrollTo(index, true);
    alignSettledSwipePosition(emblaApi, index);
  }, [emblaApi]);

  return (
    <div
      data-swipe-views-root="true"
      onClickCapture={(event) => {
        const now = typeof performance !== "undefined" ? performance.now() : Date.now();
        if (
          event.nativeEvent.detail > 0 &&
          suppressDraggedControlClickUntilRef.current > 0 &&
          now < suppressDraggedControlClickUntilRef.current
        ) {
          suppressDraggedControlClickUntilRef.current = 0;
          event.preventDefault();
          event.stopPropagation();
        }
      }}
      onPointerDownCapture={(event) => {
        if (event.isPrimary && event.button === 0) {
          suppressDraggedControlClickUntilRef.current = 0;
          if (keepControlActivation) releaseDragClick(event);
        }
      }}
      onKeyDownCapture={keepControlActivation ? (event) => {
        if (event.key === "Enter" || event.key === " ") releaseDragClick(event);
      } : undefined}
      data-swipe-views-height-mode={heightMode}
      data-no-auto-fade="true"
      className={cn(
        // Embla reads each pane's stop as the difference between two
        // `offsetLeft` values. The track is a transformed box, so panes measure
        // from it, but the track measures from ITS nearest positioned ancestor.
        // `relative` makes that ancestor always this viewport; without it a
        // centred page's left margin lands in every middle stop.
        //
        // Hidden overflow still scrolls when a field gains focus mid-flight,
        // creating a second horizontal offset outside Embla's ownership.
        "relative w-full min-h-0 overflow-hidden supports-[overflow:clip]:overflow-clip",
        panelInset === "page" && "-mx-[var(--page-inline-gutter-standard)] w-auto",
        className,
      )}
      ref={viewportRef}
      style={{
        minHeight: fillMode
          ? fill
            ? `${fill.minHeight}px`
            : undefined
          : viewportMinHeight,
        ...(fillMode && fill?.below
          ? { boxSizing: "content-box", paddingBottom: fill.below, marginBottom: -fill.below }
          : null),
      }}
    >
      <div
        className={cn(
          "flex w-full min-h-0 touch-pan-y transform-gpu will-change-transform",
          heightMode === "active" && "items-start",
        )}
        style={{
          minHeight: "inherit",
          height: heightMode === "active" && !holdHeightDuringTransition ? "100%" : undefined,
        }}
      >
        {options.map((option, index) => {
          const isActive = index === activeIndex;
          const safeValue = option.value.replace(/[^a-zA-Z0-9_-]/g, "-");
          const inactiveHeightClamp =
            heightMode === "active" &&
            !holdHeightDuringTransition &&
            !isActive
              ? { maxHeight: "100%", overflow: "hidden" }
              : null;
          return (
            <div
              key={option.value}
              id={`top-shell-${tabSetId}-panel-${safeValue}`}
              role="tabpanel"
              aria-labelledby={`top-shell-${tabSetId}-tab-${safeValue}`}
              aria-hidden={!isActive}
              inert={!mobile && !isActive}
              onFocusCapture={mobile ? (event) => {
                if (option.value === selectionValueRef.current || !event.currentTarget.contains(event.target)) return;
                event.stopPropagation();
                event.target.blur();
              } : undefined}
              onClickCapture={mobile ? (event) => {
                if (option.value === selectionValueRef.current || !event.currentTarget.contains(event.target as Node)) return;
                event.preventDefault();
                event.stopPropagation();
              } : undefined}
              tabIndex={isActive ? 0 : -1}
              data-swipe-panel-inset={panelInset}
              className={cn(
                "flex-[0_0_100%] min-h-0 min-w-0",
                panelGap <= 0 && "max-w-full",
                heightMode === "active" ? "h-auto" : "h-full",
                panelInset === "page" &&
                  "px-[var(--page-inline-gutter-standard)]",
              )}
              style={{
                minHeight: "inherit",
                ...(panelGap > 0 ? { flexBasis: `calc(100% + ${panelGap}px)`, paddingInlineEnd: panelInset === "page" ? `calc(var(--page-inline-gutter-standard) + ${panelGap}px)` : `${panelGap}px` } : null),
                ...inactiveHeightClamp,
              }}
            >
              {/* Every panel stays mounted, so a backgrounded one must not
                  publish itself as the screen the person is on. */}
              <VoiceSurfaceActivityBoundary active={isActive}>
                {panels[index]}
              </VoiceSurfaceActivityBoundary>
            </div>
          );
        })}
      </div>
    </div>
  );
}
