"use client";

import {
  memo,
  useEffect,
  useId,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { toast } from "sonner";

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

import styles from "./swipe-keep-remove-row.module.css";

// The same gesture the Feed row uses: swipe one way to remove, the other way to keep, or press and hold
// (or press Delete) to confirm a removal. Thresholds are the Feed's, so the two feel identical.
const SWIPE_LIMIT_PX = 132;
const SWIPE_COMMIT_PX = 84;
const SWIPE_AXIS_LOCK_PX = 10;
const WHEEL_IDLE_MS = 140;
const HOLD_TO_CONFIRM_MS = 600;
// A row with text on it (a region) is moved with a mouse only after the button is held this long, so a drag that
// starts at once still selects the text as it always did.
const GRAB_HOLD_MS = 350;
// A press that starts on one of these belongs to the control, not to the row.
const CONTROL_SELECTOR = "button, a[href], input, select, textarea, [role='button'], [role='link'], [contenteditable='true']";
// Momentum can continue after a removed row leaves the list. The next row must not inherit its tail.
let wheelCommitCooldownUntil = 0;

type Gesture = {
  pointerId: number;
  startX: number;
  startY: number;
  dx: number;
  axis: "pending" | "horizontal" | "vertical";
  held: boolean;
  /** The row follows the pointer. Always, except a mouse on a region, until it is held (see GRAB_HOLD_MS). */
  grab: boolean;
};

/**
 * A row that opens when tapped and can be swiped to keep or remove. Keeping changes nothing: the row
 * slides back exactly as it was. Removing asks the caller, and only the caller changes the list.
 *
 * `region` is for a row that has its own buttons and text on it (a Recent update). It is a group, not one button:
 * its controls keep their taps (one marked `data-swipe-through` also lets the row be moved from it), its text can still be selected and copied (a mouse moves the row only after the
 * button is held, a finger or pen moves it at once), and right-click is left to the browser.
 */
export const SwipeKeepRemoveRow = memo(function SwipeKeepRemoveRow({
  label,
  confirmTitle,
  onOpen,
  onRemove,
  onAskRemove,
  onKeep,
  removeDirection = "left",
  surfaceClassName,
  className,
  region = false,
  testId,
  rowProps,
  surfaceProps,
  confirmDetail,
  confirmAction = "Remove",
  confirmOnSwipe = false,
  children,
}: {
  /** What the row is, for assistive technology and the confirmation. */
  label: string;
  confirmTitle: string;
  /** What a tap on the row does. A region has none: its own controls take the taps. */
  onOpen?: (trigger: HTMLButtonElement) => void;
  onRemove: () => void | Promise<void>;
  /** The confirmation is opening: the caller can hold what it is about to show. */
  onAskRemove?: () => void;
  onKeep?: () => void;
  removeDirection?: "left" | "right";
  surfaceClassName?: string;
  /** For the row itself, the list item. */
  className?: string;
  region?: boolean;
  testId?: string;
  /** Position and data attributes for the list item, such as a block on a timeline. */
  rowProps?: React.LiHTMLAttributes<HTMLLIElement> & { [data: `data-${string}`]: unknown };
  /** Extra attributes for the button, such as its title or what it opens. */
  surfaceProps?: Pick<React.ButtonHTMLAttributes<HTMLButtonElement>, "title" | "aria-haspopup" | "aria-pressed">;
  /** What the confirmation says under its title, when the row's whole label is too long for it. */
  confirmDetail?: string;
  confirmAction?: string;
  /** Ask before a swipe removes, too. For a removal that cannot be undone, such as cancelling a meeting. */
  confirmOnSwipe?: boolean;
  children: ReactNode;
}) {
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const rowRef = useRef<HTMLLIElement | null>(null);
  const surfaceRef = useRef<HTMLElement | null>(null);
  const keepRevealRef = useRef<HTMLDivElement | null>(null);
  const removeRevealRef = useRef<HTMLDivElement | null>(null);
  const gestureRef = useRef<Gesture | null>(null);
  const holdTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressClickRef = useRef(false);
  const removingRef = useRef(false);
  const cancelWheelRef = useRef<() => void>(() => undefined);
  const hintId = useId();
  const removeSign = removeDirection === "left" ? -1 : 1;

  const clearHold = () => {
    if (holdTimerRef.current !== null) clearTimeout(holdTimerRef.current);
    holdTimerRef.current = null;
  };
  useEffect(() => () => clearHold(), []);

  const paint = (offset: number) => {
    if (surfaceRef.current) surfaceRef.current.style.transform = `translate3d(${offset}px,0,0)`;
    if (removeRevealRef.current)
      removeRevealRef.current.style.opacity = String(Math.max(0, Math.min(1, (offset * removeSign) / SWIPE_COMMIT_PX)));
    if (keepRevealRef.current)
      keepRevealRef.current.style.opacity = String(Math.max(0, Math.min(1, (-offset * removeSign) / SWIPE_COMMIT_PX)));
  };
  const instant = (on: boolean) => {
    if (surfaceRef.current) surfaceRef.current.style.transition = on ? "none" : "";
  };
  const resetGesture = () => {
    clearHold();
    gestureRef.current = null;
    if (surfaceRef.current) delete surfaceRef.current.dataset.grab;
    instant(false);
    paint(0);
  };

  const ask = () => {
    onAskRemove?.();
    setConfirmOpen(true);
  };
  const runRemove = async () => {
    if (busy || removingRef.current) return;
    removingRef.current = true;
    setBusy(true);
    try {
      await onRemove();
    } catch {
      toast.error("Couldn't remove this. Try again.");
    } finally {
      removingRef.current = false;
      setBusy(false);
      setConfirmOpen(false);
    }
  };

  const swipeRemove = () => {
    if (confirmOnSwipe) ask();
    else void runRemove();
  };
  const latest = useRef({ paint, remove: swipeRemove, keep: () => onKeep?.() });
  latest.current = { paint, remove: swipeRemove, keep: () => onKeep?.() };

  // Trackpads send sideways scrolling as wheel events: the row follows it and settles like a swipe.
  useEffect(() => {
    const node = rowRef.current;
    if (!node || busy) return;
    let offset = 0;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => {
      clearTimeout(timer);
      timer = undefined;
      offset = 0;
      if (surfaceRef.current) surfaceRef.current.style.transition = "";
      latest.current.paint(0);
    };
    cancelWheelRef.current = cancel;
    const onWheel = (event: WheelEvent) => {
      if (event.ctrlKey || gestureRef.current || !event.deltaX || Math.abs(event.deltaX) <= Math.abs(event.deltaY) * 1.15) return;
      event.preventDefault();
      event.stopPropagation();
      if (Date.now() < wheelCommitCooldownUntil) return;
      const units = event.deltaMode === 1 ? 16 : event.deltaMode === 2 ? node.clientWidth : 1;
      offset = Math.max(-SWIPE_LIMIT_PX, Math.min(SWIPE_LIMIT_PX, offset - event.deltaX * units));
      if (surfaceRef.current) surfaceRef.current.style.transition = "none";
      latest.current.paint(offset);
      clearTimeout(timer);
      timer = setTimeout(() => {
        const settled = offset;
        cancel();
        if (Math.abs(settled) < SWIPE_COMMIT_PX || Date.now() < wheelCommitCooldownUntil) return;
        wheelCommitCooldownUntil = Date.now() + 450;
        if (settled * removeSign > 0) latest.current.remove();
        else latest.current.keep();
      }, WHEEL_IDLE_MS);
    };
    node.addEventListener("wheel", onWheel, { passive: false });
    return () => {
      node.removeEventListener("wheel", onWheel);
      cancel();
      cancelWheelRef.current = () => undefined;
    };
  }, [busy, removeSign]);

  const onPointerDown = (event: ReactPointerEvent<HTMLElement>) => {
    if (busy || event.isPrimary === false) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;
    suppressClickRef.current = false;
    // A press on one of the row's own controls is for that control.
    const control = region && event.target instanceof Element ? event.target.closest(CONTROL_SELECTOR) : null;
    if (control && !control.hasAttribute("data-swipe-through")) return;
    cancelWheelRef.current();
    // The native iOS edge gesture owns the first 28px of the viewport.
    if (event.pointerType === "touch" && event.clientX <= 28) return;
    const mouseOnText = region && event.pointerType === "mouse";
    gestureRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, dx: 0, axis: "pending", held: false, grab: !mouseOnText };
    clearHold();
    const confirm = () => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.axis !== "pending") return;
      gesture.held = true;
      suppressClickRef.current = true;
      ask();
    };
    if (!mouseOnText) {
      holdTimerRef.current = setTimeout(confirm, HOLD_TO_CONFIRM_MS);
      return;
    }
    // Held still with the mouse: the row is picked up. Moved before that: the text is being selected, not the row.
    const pointerId = event.pointerId;
    holdTimerRef.current = setTimeout(() => {
      const gesture = gestureRef.current;
      if (!gesture || gesture.axis !== "pending" || gesture.pointerId !== pointerId) return;
      gesture.grab = true;
      surfaceRef.current?.setAttribute("data-grab", "");
      window.getSelection()?.removeAllRanges();
      try {
        surfaceRef.current?.setPointerCapture?.(pointerId);
      } catch {
        // The row still follows the pointer while it is over it.
      }
      holdTimerRef.current = setTimeout(confirm, HOLD_TO_CONFIRM_MS - GRAB_HOLD_MS);
    }, GRAB_HOLD_MS);
  };

  const onPointerMove = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId || gesture.held) return;
    const deltaX = event.clientX - gesture.startX;
    const deltaY = event.clientY - gesture.startY;
    if (gesture.axis === "pending") {
      if (Math.hypot(deltaX, deltaY) < SWIPE_AXIS_LOCK_PX) return;
      // Moved before the row was picked up: the owner is selecting text. The row stays where it is.
      if (!gesture.grab) {
        resetGesture();
        return;
      }
      clearHold();
      gesture.axis = Math.abs(deltaX) > Math.abs(deltaY) ? "horizontal" : "vertical";
      if (gesture.axis === "vertical") return;
      try {
        event.currentTarget.setPointerCapture?.(event.pointerId);
      } catch {
        // Implicit touch capture still carries the gesture on WebKit.
      }
      instant(true);
    }
    if (gesture.axis !== "horizontal") return;
    gesture.dx = Math.max(-SWIPE_LIMIT_PX, Math.min(SWIPE_LIMIT_PX, deltaX));
    paint(gesture.dx);
  };

  const onPointerUp = (event: ReactPointerEvent<HTMLElement>) => {
    const gesture = gestureRef.current;
    if (!gesture || gesture.pointerId !== event.pointerId) return;
    const { axis, dx, held } = gesture;
    resetGesture();
    if (held || axis === "vertical") {
      suppressClickRef.current = true;
      return;
    }
    if (axis !== "horizontal") return;
    suppressClickRef.current = true;
    if (dx * removeSign >= SWIPE_COMMIT_PX) swipeRemove();
    else if (dx * removeSign <= -SWIPE_COMMIT_PX) onKeep?.();
  };

  const onPointerCancel = () => {
    // A cancelled gesture is always a no-op, even when it passed the threshold.
    if (gestureRef.current) suppressClickRef.current = true;
    resetGesture();
  };

  return (
    <li {...rowProps} ref={rowRef} className={`${styles.row} ${className ?? ""}`} data-swipe-direction={removeDirection} data-no-route-swipe="" data-testid={testId}>
      <div ref={keepRevealRef} aria-hidden="true" style={{ opacity: 0 }} className={`${styles.reveal} ${styles.keep}`} data-align={removeDirection === "left" ? "start" : "end"} data-slot="swipe-keep">
        <svg viewBox="0 0 24 24" className={styles.icon} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m4.5 12.5 5 5 10-11" /></svg>
        Keep
      </div>
      <div ref={removeRevealRef} aria-hidden="true" style={{ opacity: 0 }} className={`${styles.reveal} ${styles.remove}`} data-align={removeDirection === "left" ? "end" : "start"} data-slot="swipe-remove">
        Remove
        <svg viewBox="0 0 24 24" className={styles.icon} fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="m6 6 12 12M18 6 6 18" /></svg>
      </div>
      {region ? (
        <div
          ref={surfaceRef as React.RefObject<HTMLDivElement | null>}
          role="group"
          aria-label={label}
          aria-describedby={hintId}
          aria-keyshortcuts="Delete Backspace"
          className={`${styles.surface} ${styles.region} ${surfaceClassName ?? ""}`}
          style={{ transform: "translate3d(0px,0,0)" }}
          onKeyDown={(event) => {
            suppressClickRef.current = false;
            if (event.target instanceof Element && event.target.closest("input, textarea, [contenteditable='true']")) return;
            if (event.key !== "Delete" && event.key !== "Backspace") return;
            event.preventDefault();
            ask();
          }}
          onClickCapture={(event) => {
            // The end of a swipe or a hold is not a tap on the control it started on.
            if (!suppressClickRef.current) return;
            suppressClickRef.current = false;
            event.stopPropagation();
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
        >
          {children}
        </div>
      ) : (
        <button
          ref={surfaceRef as React.RefObject<HTMLButtonElement | null>}
          type="button"
          disabled={busy}
          aria-label={label}
          aria-describedby={hintId}
          aria-keyshortcuts="Delete Backspace"
          className={`${styles.surface} ${surfaceClassName ?? ""}`}
          style={{ transform: "translate3d(0px,0,0)" }}
          {...surfaceProps}
          onClick={(event) => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              event.preventDefault();
              return;
            }
            onOpen?.(event.currentTarget);
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter" || event.key === " ") suppressClickRef.current = false;
            if (event.key !== "Delete" && event.key !== "Backspace") return;
            event.preventDefault();
            ask();
          }}
          onPointerDown={onPointerDown}
          onPointerMove={onPointerMove}
          onPointerUp={onPointerUp}
          onPointerCancel={onPointerCancel}
          onContextMenu={(event) => {
            event.preventDefault();
            ask();
          }}
        >
          {children}
        </button>
      )}
      <span id={hintId} className={styles.hint}>
        Swipe {removeDirection} to remove, swipe {removeDirection === "left" ? "right" : "left"} to keep, or press and hold to confirm removal.
      </span>
      <AlertDialog
        open={confirmOpen}
        onOpenChange={(open) => {
          setConfirmOpen(open);
          if (!open) suppressClickRef.current = false;
        }}
      >
        <AlertDialogContent size="sm">
          <AlertDialogHeader>
            <AlertDialogTitle>{confirmTitle}</AlertDialogTitle>
            <AlertDialogDescription>{confirmDetail ?? label}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel disabled={busy}>Cancel</AlertDialogCancel>
            <AlertDialogAction variant="destructive" disabled={busy} onClick={() => void runRemove()}>
              {confirmAction}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </li>
  );
});
