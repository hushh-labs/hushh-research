"use client";

import { feedItemScope, feedScopeLabel } from "@/lib/feed/agent-scopes";

import { PersonSelectionSurface } from "@/components/connections/person-selection-surface";
import {
  memo,
  useEffect,
  useLayoutEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { toast } from "sonner";
import { FeedEntityIcon } from "./feed-entity-icon";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ConnectionPersonAvatar } from "@/components/connections/connection-person-avatar";
import { presentFeedItem } from "@/lib/feed/feed-item-renderers";
import { FeedRowTimestamp } from "./feed-row-metadata";
import type { FeedItem } from "@/lib/services/feed-service";

const SWIPE_LIMIT_PX = 132;
const SWIPE_COMMIT_PX = 84;
const SWIPE_AXIS_LOCK_PX = 10;
const WHEEL_IDLE_MS = 140;
const HOLD_TO_CONFIRM_MS = 600;
// Momentum can continue after a removed row leaves the list. The next row must
// not inherit the tail of the same trackpad gesture.
let wheelCommitCooldownUntil = 0;

// Captured pointers and pending timers can outlive the tab's turn on screen.
function canFinishGesture(node: HTMLElement | null) {
  return node?.isConnected && !node.closest("[data-retained-tab-pane][hidden]");
}

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  dx: number;
  axis: "pending" | "horizontal" | "vertical";
  held: boolean;
};

/** A live history row. Removal belongs to the server; this component never edits the list. */
export const FeedRow = memo(function FeedRow({
  item,
  onOpen,
  onRemove,
  onKeep,
  removeDirection = "left",
  removing = false,
  unread,
  openable = false,
}: {
  item: FeedItem;
  onOpen: (item: FeedItem) => void;
  onRemove?: (item: FeedItem) => void | Promise<void>;
  onKeep?: (item: FeedItem) => void;
  /** The row's gesture can follow a product-level direction choice. */
  removeDirection?: "left" | "right";
  removing?: boolean;
  unread?: boolean;
  /** A retained operation receipt can open even without a surviving result route. */
  openable?: boolean;
}) {
  const presentation = presentFeedItem(item);
  const sourceLabel = presentation.domainLabel === "Circle chat" ? "Circle chat" : feedScopeLabel(feedItemScope(item));
  const hasDescription = Boolean(presentation.description);
  const hasMetaLine = Boolean(sourceLabel || hasDescription);
  const read = unread === undefined ? item.read : !unread;
  const hasRoute = openable || Boolean(presentation.href);
  const canRemove = Boolean(onRemove);
  // Defer the dialog tree until first use. Keep it mounted on close for
  // its exit animation and focus restoration.
  const [confirmOpen, setConfirmOpen] = useState<boolean | null>(null);
  const [mutating, setMutating] = useState(false);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const surfaceRef = useRef<HTMLButtonElement | null>(null);
  const paintedSurfaceRef = useRef<HTMLDivElement | null>(null);
  const [swiping, setSwiping] = useState(false);
  const swipingRef = useRef(false);
  const gestureRef = useRef<Gesture | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);
  const removingRef = useRef(false);
  const cancelWheelRef = useRef<() => void>(() => undefined);
  const hintId = useId();
  const descriptionId = useId();
  const busy = removing || mutating;
  const removeSign = removeDirection === "left" ? -1 : 1;

  const clearHold = () => {
    if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
  };

  useEffect(() => () => {
    if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    // React Activity can hide the pane before pointerup or pointercancel.
    gestureRef.current = null;
  }, []);

  const paintSwipe = (offset: number | null) => {
    const active = offset !== null;
    if (active) rowRef.current?.style.setProperty("--feed-swipe-x", String(offset));
    if (active === swipingRef.current) return;
    swipingRef.current = active;
    if (!active) rowRef.current?.style.removeProperty("--feed-swipe-x");
    // Mount the reveals and translate the surface together. Subsequent moves
    // only update their shared offset, without rendering on every pointer event.
    setSwiping(active);
  };

  const resetGesture = () => {
    clearHold();
    gestureRef.current = null;
    if (paintedSurfaceRef.current) paintedSurfaceRef.current.style.transition = "";
    paintSwipe(null);
  };

  const runRemove = async () => {
    if (!onRemove || busy || removingRef.current) return;
    removingRef.current = true;
    setMutating(true);
    try {
      await onRemove(item);
    } catch {
      toast.error("Couldn't remove this item. Try again.");
    } finally {
      removingRef.current = false;
      setMutating(false);
      setConfirmOpen(false);
    }
  };

  const wheelActionsRef = useRef({ paint: paintSwipe, remove: runRemove, keep: () => onKeep?.(item) });
  wheelActionsRef.current = { paint: paintSwipe, remove: runRemove, keep: () => onKeep?.(item) };

  useEffect(() => {
    const node = rowRef.current;
    if (!node || !canRemove || busy) return;
    let offset = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
      offset = 0;
      if (paintedSurfaceRef.current) paintedSurfaceRef.current.style.transition = "";
      wheelActionsRef.current.paint(null);
    };
    cancelWheelRef.current = cancel;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || gestureRef.current || !event.deltaX || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.15) return;
      event.preventDefault();
      event.stopPropagation();
      if (Date.now() < wheelCommitCooldownUntil) return;
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientWidth : 1;
      offset = Math.max(-SWIPE_LIMIT_PX, Math.min(SWIPE_LIMIT_PX, offset - event.deltaX * units));
      if (paintedSurfaceRef.current) paintedSurfaceRef.current.style.transition = "none";
      wheelActionsRef.current.paint(offset);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const settled = offset;
        cancel();
        // Another row may have committed while this trackpad gesture settled.
        if (Math.abs(settled) < SWIPE_COMMIT_PX || Date.now() < wheelCommitCooldownUntil || !canFinishGesture(node)) return;
        wheelCommitCooldownUntil = Date.now() + 450;
        if (settled * removeSign > 0) void wheelActionsRef.current.remove();
        else wheelActionsRef.current.keep();
      }, WHEEL_IDLE_MS);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", onWheel);
      cancel();
      cancelWheelRef.current = () => undefined;
    };
  }, [busy, canRemove, removeSign]);

  // A quick return must not revive a swipe that began before the tab switch.
  useLayoutEffect(() => {
    if (!swiping) return;
    const pane = rowRef.current?.closest("[data-retained-tab-pane]");
    if (!pane) return;
    const observer = new MutationObserver(() => {
      if (gestureRef.current) suppressClickRef.current = true;
      gestureRef.current = null;
      cancelWheelRef.current();
    });
    observer.observe(pane, { attributes: true, attributeFilter: ["hidden"] });
    return () => observer.disconnect();
  }, [swiping]);

  const onPointerDown = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!canRemove || busy || event.isPrimary === false) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    cancelWheelRef.current();
    // A new press is distinct from any cancelled gesture's possible click.
    suppressClickRef.current = false;
    // The native iOS edge gesture owns the first 28px of the viewport.
    if (event.pointerType === "touch" && event.clientX <= 28) return;
    gestureRef.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      dx: 0,
      axis: "pending",
      held: false,
    };
    clearHold();
    holdTimerRef.current = setTimeout(() => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.axis !== "pending" || !canFinishGesture(rowRef.current)) return;
      gesture.held = true;
      suppressClickRef.current = true;
      setConfirmOpen(true);
    }, HOLD_TO_CONFIRM_MS);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.held) return;
    const deltaX = event.clientX - gesture.startX;
    const deltaY = event.clientY - gesture.startY;
    if (gesture.axis === "pending") {
      if (Math.hypot(deltaX, deltaY) < SWIPE_AXIS_LOCK_PX) return;
      clearHold();
      gesture.axis = Math.abs(deltaX) > Math.abs(deltaY) ? "horizontal" : "vertical";
      if (gesture.axis === "vertical") return;
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Implicit touch capture still carries the gesture on WebKit.
      }
      if (paintedSurfaceRef.current) paintedSurfaceRef.current.style.transition = "none";
    }
    if (gesture.axis !== "horizontal") return;
    gesture.dx = Math.max(-SWIPE_LIMIT_PX, Math.min(SWIPE_LIMIT_PX, deltaX));
    paintSwipe(gesture.dx);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLButtonElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const { axis, dx: releasedDx, held } = gesture;
    resetGesture();
    if (held || axis === "vertical" || !canFinishGesture(event.currentTarget)) {
      suppressClickRef.current = true;
      return;
    }
    if (axis !== "horizontal") return;
    suppressClickRef.current = true;
    if (releasedDx * removeSign >= SWIPE_COMMIT_PX) {
      void runRemove();
    } else if (releasedDx * removeSign <= -SWIPE_COMMIT_PX) {
      onKeep?.(item);
    }
  };

  const onPointerCancel = () => {
    // A cancelled gesture is always a no-op, even when it passed the threshold.
    if (gestureRef.current) suppressClickRef.current = true;
    resetGesture();
  };

  const surfaceLabel = hasRoute
    ? `Open ${presentation.label}`
    : canRemove
      ? `Remove ${presentation.label} from feed`
      : presentation.label;

  return (
    <div
      ref={rowRef}
      data-testid="feed-row"
      data-feed-history-row=""
      data-no-route-swipe
      data-swipe-direction={removeDirection}
      className="group/feed-row relative isolate overflow-hidden bg-transparent after:pointer-events-none after:absolute after:bottom-0 after:left-11 after:right-0 after:h-px after:bg-[color:var(--app-separator)] after:content-[''] last:after:hidden"
    >
      {canRemove && swiping ? (
        <>
          <div
            data-slot="feed-swipe-keep"
            aria-hidden="true"
            style={{ opacity: `calc(var(--feed-swipe-x, 0) / ${-removeSign * SWIPE_COMMIT_PX})` }}
            className={`pointer-events-none absolute inset-0 flex items-center gap-2 bg-[color:var(--app-accent-tint)] px-[18px] text-xs font-semibold text-[color:var(--app-accent)] ${removeDirection === "left" ? "justify-start" : "justify-end"}`}
          >
            <svg viewBox="0 0 24 24" className="size-[17px]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m4.5 12.5 5 5 10-11" /></svg>
            Keep
          </div>
          <div
            data-slot="feed-swipe-remove"
            aria-hidden="true"
            style={{ opacity: `calc(var(--feed-swipe-x, 0) / ${removeSign * SWIPE_COMMIT_PX})` }}
            className={`pointer-events-none absolute inset-0 flex items-center gap-2 bg-[color:var(--app-destructive-tint)] px-[18px] text-xs font-semibold text-[color:var(--app-destructive)] ${removeDirection === "left" ? "justify-end" : "justify-start"}`}
          >
            Remove
            <svg viewBox="0 0 24 24" className="size-[17px]" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
          </div>
        </>
      ) : null}
      <PersonSelectionSurface surfaceRef={paintedSurfaceRef}
        ref={surfaceRef}
        type="button"
        disabled={busy || (!hasRoute && !canRemove)}
        aria-label={surfaceLabel}
        aria-describedby={[presentation.description ? descriptionId : null, canRemove ? hintId : null].filter(Boolean).join(" ") || undefined}
        aria-keyshortcuts={canRemove ? "Delete Backspace" : undefined}
        onClick={(event) => {
          if (suppressClickRef.current) {
            suppressClickRef.current = false;
            event.preventDefault();
            return;
          }
          if (hasRoute) onOpen(item);
          else if (canRemove) setConfirmOpen(true);
        }}
        onKeyDown={(event) => {
          if (event.key === "Enter" || event.key === " ") suppressClickRef.current = false;
          if (!canRemove || (event.key !== "Delete" && event.key !== "Backspace")) return;
          event.preventDefault();
          setConfirmOpen(true);
        }}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerCancel}
        onContextMenu={(event) => {
          if (!canRemove) return;
          event.preventDefault();
          setConfirmOpen(true);
        }}
        style={{ transform: swiping ? "translate3d(calc(var(--feed-swipe-x, 0) * 1px),0,0)" : "translateX(0)" }}
        className={`relative z-[1] grid min-h-[64px] w-full grid-cols-[30px_minmax(0,1fr)_auto_14px] items-center gap-x-2 border-0 bg-[color:var(--app-card-surface-default-solid)] px-3 py-2 text-left text-[color:var(--app-label)] outline-none transition-transform duration-300 ease-[cubic-bezier(.2,.9,.2,1)] focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-[color:var(--app-accent)] data-[disabled=false]:cursor-pointer [&:not([data-disabled])]:hover:bg-[color:var(--app-accent-tint)] data-[disabled=true]:cursor-default motion-reduce:transition-none max-[360px]:gap-x-[7px] max-[360px]:px-[9px] ${canRemove ? "touch-pan-y" : ""}`}
      >
        <span className="grid w-[30px] place-items-center">
          {presentation.person && presentation.domainLabel !== "Location" ? (
            <ConnectionPersonAvatar personRef={presentation.person.personRef} minimumHitArea
              label={presentation.person.displayName}
              photoUrl={presentation.person.photoUrl}
              size="compact"
              className="size-[26px]"
            />
          ) : (
            <FeedEntityIcon icon={presentation.icon} symbol={presentation.symbol} />
          )}
        </span>
        <span data-slot="feed-inline-copy" className="flex min-w-0 items-start gap-1.5 whitespace-normal">
          <span className="min-w-0 flex-1 break-words [overflow-wrap:anywhere]">
            <span data-slot="settings-row-title" data-profile-role="name" data-feed-unread={!read ? "true" : undefined} className="block leading-snug break-words [overflow-wrap:anywhere]">{!read ? <span className="sr-only">Unread: </span> : null}{presentation.label}</span>
            {hasMetaLine ? (
              <span className="mt-0.5 block text-one-caption leading-snug text-[color:var(--app-secondary-label)]">
                {sourceLabel ? <span data-slot="feed-source-label" className="font-medium text-[color:var(--app-secondary-label)]">{sourceLabel}</span> : null}
                {sourceLabel && hasDescription ? <span aria-hidden="true"> · </span> : null}
                {hasDescription ? (
                  <span id={descriptionId} data-slot="feed-event-description" data-profile-role="description">
                    {presentation.description}
                  </span>
                ) : null}
              </span>
            ) : null}
          </span>
        </span>
        <span className="flex shrink-0 items-center gap-1">
          {!read ? <span data-slot="feed-unread-marker" data-state="unread" aria-hidden="true" className="size-1.5 rounded-full bg-[color:var(--app-accent)]" /> : null}
          <FeedRowTimestamp timestamp={item.created_at} />
        </span>
        <span aria-hidden="true" className="grid size-[14px] place-items-center text-[color:var(--app-tertiary-label)]">
          {hasRoute ? <svg viewBox="0 0 24 24" className="size-[14px]" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><path d="m9 6 6 6-6 6" /></svg> : null}
        </span>
      </PersonSelectionSurface>
      {canRemove ? <span id={hintId} className="sr-only">Swipe {removeDirection} to remove, swipe {removeDirection === "left" ? "right" : "left"} to keep, or press and hold to confirm removal.</span> : null}
      {canRemove && confirmOpen !== null ? (
        <AlertDialog open={confirmOpen} onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) suppressClickRef.current = false;
        }}>
          <AlertDialogContent size="sm" data-profile-type-scale="feed">
            <AlertDialogHeader>
              <AlertDialogTitle>Remove from feed?</AlertDialogTitle>
              <AlertDialogDescription>{presentation.label}</AlertDialogDescription>
            </AlertDialogHeader>
            <AlertDialogFooter>
              <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
              <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void runRemove()}>Remove</AlertDialogAction>
            </AlertDialogFooter>
          </AlertDialogContent>
        </AlertDialog>
      ) : null}
    </div>
  );
});
