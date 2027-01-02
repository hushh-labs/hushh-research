"use client";

import * as React from "react";

import { MaterialRipple } from "./material-ripple";
import {
  beginMotion,
  createPointerVelocityTracker,
  runCompositorTransformSpring,
  SPRING_PRESETS,
  type SpringDriverHandle,
} from "../physics/closed-form-spring";
import { cn } from "@/lib/utils";
import { appHaptic } from "@/lib/capacitor/app-haptics";

export type SegmentedPillIcon = React.ElementType<
  React.SVGProps<SVGSVGElement> & { size?: number | string }
>;

export type SegmentedPillOption = {
  value: string;
  label: string;
  icon?: SegmentedPillIcon;
  /** Optional selected-state counterpart for libraries with filled icons. */
  activeIcon?: SegmentedPillIcon;
  /** A count when sets are exactly countable, or a dot for attention unions
   * whose sources may overlap. */
  badge?: number | "dot";
  /** What the badge means, in words. Read out after the label: "Feed, 3 unread". */
  badgeLabel?: string;
  /** The highest count shown as itself; above it reads "9+" or "99+". Default 9. */
  badgeMax?: number;
  tone?: "default" | "accent";
  disabled?: boolean;
  dataTourId?: string;
};

type SegmentedPillSize = "compact" | "shell" | "default";
type SegmentedPillLayout = "inline" | "stacked";

type SegmentedPillProps = {
  value: string;
  options: SegmentedPillOption[];
  onValueChange: (value: string) => void;
  size?: SegmentedPillSize;
  layout?: SegmentedPillLayout;
  slotCount?: number;
  hitArea?: "segment" | "content";
  /**
   * Material ripple on press (default on). Tab bars pass false: the ripple
   * waits out a ~150 ms touch delay before it shows, then holds for 225 ms,
   * so on the bottom bar the grey bubble arrived after the icon had already
   * switched and lingered (measured on a Galaxy S24 Ultra, 2026-09-22).
   */
  ripple?: boolean;
  hapticFeedback?: boolean;
  /** Enables iOS Liquid-Glass C1 spring glide and horizontal scrub across segments. */
  liquidGlide?: boolean;
  /** Read the rendered seats once when a scrub starts on a nonuniform rail. */
  measureScrubSeats?: boolean;
  /**
   * Selects on touch-down instead of on release, for the options it accepts.
   * Needs `liquidGlide`. A touch the system takes over, or one lifted off the
   * bar, puts the first selection back. Mouse and keyboard keep selecting on
   * click, where a press can still be abandoned.
   */
  selectOnPress?: (value: string) => boolean;
  className?: string;
  ariaLabel?: string;
};

const SIZE_STYLES: Record<
  SegmentedPillSize,
  {
    container: string;
    button: string;
    icon: "xs" | "sm" | "md";
    label: string;
    gap: string;
    stackedContainer: string;
    stackedButton: string;
    stackedLabel: string;
    stackedGap: string;
  }
> = {
  compact: {
    container: "min-h-[36px] p-0.5",
    button: "px-2 py-1 ui-text-tab-label",
    icon: "xs",
    label: "leading-none",
    gap: "gap-1",
    stackedContainer: "min-h-[52px] p-0.5",
    stackedButton: "px-1 py-1",
    stackedLabel: "text-[11px] leading-[13px]",
    stackedGap: "gap-0.5",
  },
  shell: {
    container: "min-h-[42px] p-1",
    button: "px-2.5 py-1.5 ui-text-tab-label",
    icon: "sm",
    label: "leading-none",
    gap: "gap-1.5",
    stackedContainer: "min-h-[64px] p-2",
    stackedButton: "min-h-11 px-1 py-1",
    stackedLabel: "text-[11px] leading-[13px]",
    stackedGap: "gap-[3px]",
  },
  default: {
    container: "min-h-[45px] p-1",
    button: "px-3 py-2 ui-text-form-label",
    icon: "sm",
    label: "",
    gap: "gap-1.5",
    stackedContainer: "min-h-[64px] p-2",
    stackedButton: "min-h-11 px-2 py-1",
    stackedLabel: "text-[11px] leading-[13px]",
    stackedGap: "gap-[3px]",
  },
};

export const SegmentedPill = React.forwardRef<
  HTMLDivElement,
  SegmentedPillProps
>(
  (
    {
      value,
      options,
      onValueChange,
      size = "default",
      layout = "inline",
      slotCount,
      hitArea = "segment",
      ripple = true,
      hapticFeedback = true,
      liquidGlide = false,
      measureScrubSeats = false,
      selectOnPress,
      className,
      ariaLabel = "Segmented selector",
    },
    ref,
  ) => {
    const styles = SIZE_STYLES[size];
    const isStacked = layout === "stacked";
    const pressedSegmentRef = React.useRef<HTMLButtonElement | null>(null);
    const clearPressedSegment = React.useCallback(() => {
      if (!pressedSegmentRef.current) return;
      pressedSegmentRef.current.removeAttribute("data-segment-pressed");
      pressedSegmentRef.current = null;
    }, []);
    const indicatorRef = React.useRef<HTMLDivElement | null>(null);
    const springRef = React.useRef<SpringDriverHandle | null>(null);
    const pendingRelease = React.useRef<{ from: number; velocity: number } | null>(null);
    const [releaseId, settleScrub] = React.useReducer((id: number) => id + 1, 0);
    const suppressScrubClickRef = React.useRef(false);
    const pressSelectionRef = React.useRef<{
      pointerId: number;
      selected: string;
      previous: string;
    } | null>(null);
    const scrubStateRef = React.useRef<{
      pointerId: number;
      startX: number;
      startY: number;
      startSlot: number;
      centers?: number[];
      firstSlot: number;
      lastSlot: number;
      position: number;
      slotWidth: number;
      startTime: number;
      velocityTracker: ReturnType<typeof createPointerVelocityTracker> | null;
    } | null>(null);

    const resolvedSlotCount = Math.max(
      slotCount ?? options.length,
      options.length,
      1,
    );
    const selectedIndex = options.findIndex((option) => option.value === value);
    const activeIndex = Math.max(0, selectedIndex);
    const formatIndicatorTransform = React.useCallback(
      (slotPos: number, slotVel: number) => {
        const stretch = Math.min(0.11, Math.abs(slotVel) * 0.016);
        const scaleX = 1 + stretch;
        const scaleY = 1 - stretch * 0.42;
        return stretch > 0.002
          ? `translate3d(calc(${slotPos * 100}% + var(--segment-drag-x, 0px)), 0, 0) scale3d(${scaleX.toFixed(4)}, ${scaleY.toFixed(4)}, 1)`
          : `translate3d(calc(${slotPos * 100}% + var(--segment-drag-x, 0px)), 0, 0)`;
      },
      [],
    );

    const writeIndicatorTransform = React.useCallback(
      (slotPos: number, slotVel: number) => {
        const indicator = indicatorRef.current;
        if (!indicator) return;
        indicator.style.transform = formatIndicatorTransform(slotPos, slotVel);
      },
      [formatIndicatorTransform],
    );

    React.useLayoutEffect(() => {
      const indicator = indicatorRef.current;
      const release = pendingRelease.current;
      pendingRelease.current = null;
      if (!indicator) return;
      if (!release || !liquidGlide) {
        // CSS retargets ordinary taps from the current painted position. A
        // cancelled drag spring may have written its last sample over React.
        if (springRef.current) {
          springRef.current.cancel();
          springRef.current = null;
          indicator.style.removeProperty("transition");
          writeIndicatorTransform(activeIndex, 0);
        }
        return;
      }

      // Settle to the controlled selection, including vetoes and cancellations.
      springRef.current = runCompositorTransformSpring({
        element: indicator,
        from: release.from,
        to: activeIndex,
        options: {
          ...SPRING_PRESETS.press,
          initialVelocity: release.velocity,
          restDelta: 0.002,
          restSpeed: 0.04,
        },
        formatTransform: formatIndicatorTransform,
        onComplete: () => indicator.style.removeProperty("transition"),
      });
    }, [activeIndex, formatIndicatorTransform, liquidGlide, releaseId, writeIndicatorTransform]);

    const releasePress = React.useRef<(() => void) | null>(null);
    React.useLayoutEffect(() => {
      const indicator = indicatorRef.current;
      let endGlide: (() => void) | undefined;
      const transition = (event: TransitionEvent) => {
        if (event.target !== indicator || event.propertyName !== "transform") return;
        if (event.type === "transitionrun") {
          endGlide ??= beginMotion();
        } else {
          endGlide?.();
          endGlide = undefined;
        }
      };
      const events = ["transitionrun", "transitionend", "transitioncancel"] as const;
      for (const type of events) indicator?.addEventListener(type, transition);
      return () => {
        for (const type of events) indicator?.removeEventListener(type, transition);
        releasePress.current?.();
        endGlide?.();
        springRef.current?.cancel();
      };
    }, []);

    const handlePointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
      if (!liquidGlide || options.length < 2) return;
      if (event.isPrimary === false || event.button !== 0) return;
      releasePress.current?.();
      const end = beginMotion();
      const pointerId = event.pointerId;
      const release = (up?: Event) => {
        if (up && "pointerId" in up && up.pointerId !== pointerId) return;
        window.removeEventListener("pointerup", release);
        window.removeEventListener("pointercancel", release);
        window.removeEventListener("blur", release);
        releasePress.current = null;
        end();
      };
      releasePress.current = release;
      window.addEventListener("pointerup", release);
      window.addEventListener("pointercancel", release);
      window.addEventListener("blur", release);
      suppressScrubClickRef.current = false;
      scrubStateRef.current = {
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        startTime: event.timeStamp,
        startSlot: 0,
        firstSlot: 0,
        lastSlot: options.length - 1,
        slotWidth: 0,
        position: activeIndex,
        velocityTracker: null,
      };
    };

    const handlePointerMove = (event: React.PointerEvent<HTMLDivElement>) => {
      const scrub = scrubStateRef.current;
      if (!scrub || scrub.pointerId !== event.pointerId) return;
      const dx = event.clientX - scrub.startX;
      const dy = event.clientY - scrub.startY;
      if (!scrub.velocityTracker) {
        if (Math.abs(dx) < 10) return;
        if (Math.abs(dy) > Math.abs(dx)) {
          scrubStateRef.current = null;
          return;
        }
        // Taps and vertical scrolls never need geometry or velocity samples.
        const rect = event.currentTarget.getBoundingClientRect();
        scrub.slotWidth = (rect.width - 8) / resolvedSlotCount;
        if (scrub.slotWidth <= 8) {
          scrubStateRef.current = null;
          return;
        }
        scrub.startSlot = (scrub.startX - rect.left - 4) / scrub.slotWidth - 0.5;
        // The voice key can separate the route buttons. Use one geometry
        // snapshot for the whole drag and leave taps free of layout reads.
        if (measureScrubSeats && indicatorRef.current) {
          const buttons = event.currentTarget.querySelectorAll('[role="radio"]');
          const width = parseFloat(getComputedStyle(indicatorRef.current).width);
          if (buttons.length === options.length && width > 8) {
            scrub.centers = Array.from(buttons, button => {
              const box = button.getBoundingClientRect();
              return box.left + box.width / 2;
            });
            const origin = scrub.centers[activeIndex]!;
            scrub.slotWidth = width;
            scrub.startSlot = activeIndex + (scrub.startX - origin) / width;
            scrub.firstSlot = activeIndex + (scrub.centers[0]! - origin) / width;
            scrub.lastSlot = activeIndex + (scrub.centers[options.length - 1]! - origin) / width;
          }
        }
        scrub.velocityTracker = createPointerVelocityTracker();
        scrub.velocityTracker.reset(scrub.startX, scrub.startTime);
        clearPressedSegment();
        springRef.current?.cancel();
        springRef.current = null;
        if (indicatorRef.current) indicatorRef.current.style.transition = "none";
        try {
          event.currentTarget.setPointerCapture(event.pointerId);
        } catch {
          // Ignore if pointer capture is unavailable on synthetic events.
        }
      }
      scrub.velocityTracker.push(event.clientX, event.timeStamp);
      const rawSlot = scrub.startSlot + dx / scrub.slotWidth;
      const { firstSlot, lastSlot } = scrub;
      const clampedSlot =
        rawSlot < firstSlot
          ? firstSlot + (rawSlot - firstSlot) * 0.18
          : rawSlot > lastSlot
            ? lastSlot + (rawSlot - lastSlot) * 0.18
            : rawSlot;
      const slotVel = scrub.velocityTracker.velocityPxPerSec(event.timeStamp) / scrub.slotWidth;
      scrub.position = clampedSlot;
      writeIndicatorTransform(clampedSlot, slotVel * 0.65);
    };

    const undoAbandonedPress = (
      event: React.PointerEvent<HTMLDivElement>,
      cancelled: boolean,
    ) => {
      const press = pressSelectionRef.current;
      if (!press || press.pointerId !== event.pointerId) return;
      if (!cancelled) {
        // A sideways scrub picks its own target on release.
        const scrub = scrubStateRef.current;
        if (scrub?.velocityTracker) return;
        // The dock locks its position during a press. A hit within the release
        // tolerance of its starting point needs no layout after the tab swap.
        const tolerance = 8;
        if (
          scrub &&
          scrub.pointerId === event.pointerId &&
          Math.abs(event.clientY - scrub.startY) <= tolerance
        ) {
          return;
        }
        const bar = event.currentTarget.getBoundingClientRect();
        if (event.clientY >= bar.top - tolerance && event.clientY <= bar.bottom + tolerance) return;
      }
      pressSelectionRef.current = null;
      if (press.previous !== press.selected) onValueChange(press.previous);
    };

    const finishScrub = (event: React.PointerEvent<HTMLDivElement>, cancelled: boolean) => {
      const scrub = scrubStateRef.current;
      if (!scrub || scrub.pointerId !== event.pointerId) return;
      scrubStateRef.current = null;
      if (!scrub.velocityTracker) return;
      const slotVel = cancelled
        ? 0
        : scrub.velocityTracker.velocityPxPerSec(event.timeStamp) / scrub.slotWidth;
      pendingRelease.current = { from: scrub.position, velocity: slotVel };
      settleScrub();
      // Momentum animates the indicator. The release location selects the route.
      const releaseSlot = scrub.startSlot + (event.clientX - scrub.startX) / scrub.slotWidth;
      suppressScrubClickRef.current = !cancelled;
      if (cancelled) return;
      const nearestIndex = scrub.centers
        ? scrub.centers.reduce((nearest, center, index, seats) =>
            Math.abs(event.clientX - center) < Math.abs(event.clientX - seats[nearest]!) ? index : nearest, 0)
        : Math.max(0, Math.min(options.length - 1, Math.round(releaseSlot)));
      const targetOption = options[nearestIndex];
      if (targetOption && !targetOption.disabled && targetOption.value !== value) {
        onValueChange(targetOption.value);
        if (hapticFeedback) appHaptic("selection");
      }
    };

    return (
      <div
        ref={ref}
        data-theme-control
        data-liquid-glide={liquidGlide ? "true" : undefined}
        role="radiogroup"
        aria-label={ariaLabel}
        onPointerDown={liquidGlide ? handlePointerDown : undefined}
        onPointerMove={liquidGlide ? handlePointerMove : undefined}
        onPointerUp={
          liquidGlide
            ? (e) => {
                undoAbandonedPress(e, false);
                finishScrub(e, false);
              }
            : undefined
        }
        onPointerCancel={
          liquidGlide
            ? (e) => {
                finishScrub(e, true);
                undoAbandonedPress(e, true);
              }
            : undefined
        }
        onClickCapture={
          liquidGlide
            ? (e) => {
                if (suppressScrubClickRef.current && e.detail > 0) {
                  suppressScrubClickRef.current = false;
                  e.preventDefault();
                  e.stopPropagation();
                }
              }
            : undefined
        }
        className={cn(
          "pointer-events-none relative grid items-center rounded-full border border-[color:var(--app-glass-border)] bg-[color:var(--app-glass-surface)] shadow-[var(--app-glass-shadow)] backdrop-blur-[var(--blur-standard)]",
          liquidGlide && "touch-pan-y select-none",
          isStacked ? styles.stackedContainer : styles.container,
          className,
        )}
        style={{
          gridTemplateColumns: `repeat(${resolvedSlotCount}, minmax(0, 1fr))`,
        }}
      >
        <div
          ref={indicatorRef}
          aria-hidden
          data-segment-indicator
          // Nothing is chosen, so nothing is marked.
          hidden={selectedIndex < 0}
          className={cn(
            "pointer-events-none absolute left-1 top-1 bottom-1 origin-center overflow-hidden rounded-full bg-white shadow-[0_1px_3px_rgba(0,0,0,0.08),0_1px_2px_rgba(0,0,0,0.04)] will-change-transform dark:bg-white/[0.14] dark:shadow-[0_1px_2px_rgba(0,0,0,0.28)]",
            liquidGlide
              ? "motion-safe:[transition:transform_var(--morphy-spring-press-duration,180ms)_var(--morphy-spring-press-ease,ease-out)] motion-reduce:transition-none"
              : "transition-transform duration-[160ms] ease-[cubic-bezier(0.22,1,0.36,1)] motion-reduce:transition-none",
          )}
          style={{
            width: `calc((100% - 0.5rem) / ${resolvedSlotCount})`,
            transform: `translate3d(calc(${activeIndex * 100}% + var(--segment-drag-x, 0px)), 0, 0)`,
          }}
        />
        {options.map((option) => {
          const isActive = option.value === value;
          const isDisabled = !!option.disabled;
          const isAccent = option.tone === "accent";
          const needsWrapper = hitArea === "content" || hitArea === "segment";
          const OptionIcon =
            isActive && option.activeIcon ? option.activeIcon : option.icon;
          const numericBadge =
            typeof option.badge === "number" ? option.badge : null;
          const hasNumericBadge = numericBadge !== null && numericBadge > 0;
          const numericBadgeText =
            numericBadge !== null && numericBadge > (option.badgeMax ?? 9)
              ? `${option.badgeMax ?? 9}+`
              : numericBadge;
          const hasDotBadge = option.badge === "dot";
          const spokenBadge =
            option.badgeLabel && (hasNumericBadge || hasDotBadge)
              ? `${option.label}, ${option.badgeLabel}`
              : undefined;
          const button = (
            <button
              key={option.value}
              type="button"
              role="radio"
              aria-checked={isActive}
              aria-disabled={isDisabled}
              aria-label={spokenBadge}
              data-tour-id={option.dataTourId}
              disabled={isDisabled}
              onPointerDown={(event) => {
                if (isDisabled || event.isPrimary === false) return;
                if (event.pointerType === "mouse" && event.button > 0) return;
                clearPressedSegment();
                event.currentTarget.setAttribute("data-segment-pressed", "true");
                pressedSegmentRef.current = event.currentTarget;
                pressSelectionRef.current = null;
                if (
                  liquidGlide &&
                  !isActive &&
                  event.pointerType !== "mouse" &&
                  selectOnPress?.(option.value)
                ) {
                  pressSelectionRef.current = {
                    pointerId: event.pointerId,
                    selected: option.value,
                    previous: value,
                  };
                  onValueChange(option.value);
                  if (hapticFeedback) appHaptic("selection");
                }
              }}
              onPointerUp={clearPressedSegment}
              onPointerCancel={clearPressedSegment}
              onPointerLeave={clearPressedSegment}
              onClick={(event) => {
                clearPressedSegment();
                if (isDisabled) return;
                // This click only ends the touch that already selected.
                // Keyboard and assistive clicks report detail 0.
                const press = pressSelectionRef.current;
                pressSelectionRef.current = null;
                if (event.detail > 0 && press?.selected === option.value) return;
                onValueChange(option.value);
                if (hapticFeedback && !isActive) appHaptic("selection");
              }}
              className={cn(
                "relative z-10 flex min-w-0 items-center justify-center overflow-hidden rounded-full text-center transition-[color,background-color,opacity] duration-[120ms] ease-[cubic-bezier(0.2,0,0,1)] active:enabled:duration-0 active:enabled:opacity-[0.86] data-[segment-pressed=true]:duration-0 data-[segment-pressed=true]:bg-foreground/[0.06] dark:data-[segment-pressed=true]:bg-white/[0.08] data-[segment-pressed=true]:opacity-[0.88] disabled:cursor-not-allowed",
                "pointer-events-auto",
                hitArea === "content"
                  ? "w-fit flex-none self-center"
                  : "h-full w-full",
                isStacked ? "flex-col" : "flex-row",
                isStacked ? styles.stackedButton : styles.button,
                isStacked ? styles.stackedGap : styles.gap,
                isActive
                  ? "text-[color:var(--app-accent)] font-medium segmented-pill-active-choice"
                : isAccent
                    ? "text-[color:var(--app-accent)] segmented-pill-button-accent"
                    : "text-muted-foreground segmented-pill-button-default",
                isDisabled && "opacity-45",
              )}
            >
              {OptionIcon || hasNumericBadge || hasDotBadge ? (
                <span className="relative flex shrink-0 items-center justify-center">
                  {OptionIcon ? (
                    <OptionIcon
                      data-segment-icon
                      data-segment-icon-variant={
                        isActive && option.activeIcon ? "active" : "default"
                      }
                      size={isStacked ? 22 : { xs: 14, sm: 16, md: 20 }[styles.icon]}
                      className="shrink-0"
                      aria-hidden
                    />
                  ) : null}
                  {hasNumericBadge ? (
                    <span
                      className={cn(
                        "absolute",
                        // A longer count grows away from the label: to the right above it, to
                        // the left beside it. The navigation puts a stacked label beside its
                        // icon from the same `sm` width.
                        option.badgeMax === undefined
                          ? "-right-1"
                          : isStacked
                            ? "left-1/2 sm:left-auto sm:right-1/2"
                            : "right-1/2",
                        "-top-1 inline-flex h-4 min-w-4 items-center justify-center rounded-full border border-background bg-red-500 px-1 text-[11px] font-bold leading-none text-white",
                      )}
                    >
                      {numericBadgeText}
                    </span>
                  ) : null}
                  {hasDotBadge ? (
                    <>
                      <span
                        aria-hidden="true"
                        className="absolute -right-0.5 -top-0.5 h-2.5 w-2.5 rounded-full border border-background bg-red-500"
                      />
                      <span className="sr-only">New activity</span>
                    </>
                  ) : null}
                </span>
              ) : null}
              <span
                className={cn(
                  isStacked
                    ? "max-w-full whitespace-normal"
                    : "whitespace-nowrap",
                  isStacked ? styles.stackedLabel : styles.label,
                )}
              >
                {option.label}
              </span>
              {ripple ? (
                <MaterialRipple
                  variant={isAccent ? "link" : "none"}
                  effect={isAccent ? "glass" : "fade"}
                  disableHover
                  disabled={isDisabled}
                  className="z-0"
                />
              ) : null}
            </button>
          );

          if (needsWrapper) {
            return (
              <div
                key={option.value}
                className={cn(
                  "pointer-events-none relative z-10 flex min-w-0 items-center justify-center",
                  hitArea === "segment" ? "h-full px-[2px] py-[2px]" : "",
                  hitArea === "content" && isStacked ? "py-0.5" : "",
                )}
              >
                {button}
              </div>
            );
          }

          return button;
        })}
      </div>
    );
  },
);

SegmentedPill.displayName = "SegmentedPill";
