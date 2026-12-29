"use client";

import { useRef, type PointerEvent, type ReactNode } from "react";

import styles from "./mail-inbox.module.css";

// The Feed row's distances, so a swipe feels the same everywhere.
const LIMIT_PX = 132;
const COMMIT_PX = 84;
const AXIS_LOCK_PX = 10;
/** The system's own Back swipe starts here. */
const EDGE_PX = 28;
/** As many rows as a tall screen shows. */
const ROWS_SEEN = 14;

/** The rows below a row that left slide up into its place. Without motion they are simply there. */
function closeGap(from: HTMLElement, act: () => void) {
  const { transitionDuration: duration, transitionTimingFunction: easing } = getComputedStyle(from);
  const row = from.closest("li");
  const height = row?.offsetHeight ?? 0;
  const below: Element[] = [];
  for (let next = row?.nextElementSibling; next && below.length < ROWS_SEEN; next = next.nextElementSibling) below.push(next);
  act();
  requestAnimationFrame(() => {
    if (!row || row.isConnected || !parseFloat(duration)) return;
    for (const next of below) next.animate?.([{ transform: `translateY(${height}px)` }, { transform: "none" }], { duration: parseFloat(duration) * 1000, easing });
  });
}

export type SwipeAction = { label: string; icon: ReactNode; tone: "accent" | "danger"; run: () => void };

/**
 * A row a finger can slide: right for one action, left for another. Both can be undone or ask
 * first, and both are also buttons in the open email. A mouse has the row's own buttons instead.
 */
export function MailSwipeRow({ right, left, disabled = false, children }: {
  /** Without it the row only slides left. */
  right?: SwipeAction;
  left: SwipeAction;
  disabled?: boolean;
  children: ReactNode;
}) {
  const surface = useRef<HTMLDivElement>(null);
  const row = useRef<HTMLDivElement>(null);
  const gesture = useRef<{ id: number; x: number; y: number; dx: number; sideways: boolean } | null>(null);
  const swiped = useRef(false);

  const paint = (offset: number, dragging: boolean) => {
    if (!surface.current || !row.current) return;
    const { dataset } = row.current;
    // Written only when they change: each write has the browser work out the row's styles again.
    const [swipe, ready] = [offset > 0 ? "right" : offset < 0 ? "left" : "", Math.abs(offset) >= COMMIT_PX ? "true" : ""];
    if (dataset.swipe !== swipe) dataset.swipe = swipe;
    if (dataset.ready !== ready) dataset.ready = ready;
    const transition = dragging ? "none" : "";
    if (surface.current.style.transition !== transition) surface.current.style.transition = transition;
    surface.current.style.transform = offset ? `translate3d(${offset}px,0,0)` : "";
  };
  const start = (event: PointerEvent) => {
    swiped.current = false;
    if (disabled || event.pointerType !== "touch" || !event.isPrimary || event.clientX <= EDGE_PX) return;
    gesture.current = { id: event.pointerId, x: event.clientX, y: event.clientY, dx: 0, sideways: false };
  };
  const move = (event: PointerEvent) => {
    const held = gesture.current;
    if (!held || held.id !== event.pointerId) return;
    const dx = event.clientX - held.x;
    const dy = event.clientY - held.y;
    if (!held.sideways) {
      if (Math.max(Math.abs(dx), Math.abs(dy)) < AXIS_LOCK_PX) return;
      // A finger that moves down the page is scrolling.
      if (Math.abs(dx) <= Math.abs(dy) * 1.15) { gesture.current = null; return; }
      held.sideways = true;
      swiped.current = true;
      surface.current?.setPointerCapture?.(event.pointerId);
    }
    held.dx = Math.max(-LIMIT_PX, Math.min(right ? LIMIT_PX : 0, dx));
    paint(held.dx, true);
  };
  const end = (event: PointerEvent, commit: boolean) => {
    const held = gesture.current;
    if (!held || held.id !== event.pointerId) return;
    gesture.current = null;
    paint(0, false);
    const action = held.dx > 0 ? right : left;
    if (commit && action && Math.abs(held.dx) >= COMMIT_PX) closeGap(event.currentTarget as HTMLElement, action.run);
  };

  return (
    <div ref={row} className={styles.swipe} data-no-route-swipe="">
      {right ? <div aria-hidden="true" className={styles.reveal} data-side="right" data-tone={right.tone}>{right.icon}{right.label}</div> : null}
      <div aria-hidden="true" className={styles.reveal} data-side="left" data-tone={left.tone}>{left.label}{left.icon}</div>
      <div
        ref={surface}
        className={styles.surface}
        onPointerDown={start}
        onPointerMove={move}
        onPointerUp={(event) => end(event, true)}
        onPointerCancel={(event) => end(event, false)}
        onClickCapture={(event) => {
          // Lifting the finger after a swipe is not a tap on the row.
          if (!swiped.current) return;
          swiped.current = false;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {children}
      </div>
    </div>
  );
}
