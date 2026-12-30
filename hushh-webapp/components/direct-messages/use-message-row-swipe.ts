"use client";

import { useCallback, useEffect, useRef, type MouseEvent, type PointerEvent } from "react";
import { createFrameWriter, type FrameWriter } from "@hushh/morphy/physics/gesture-frame";
import {
  classifySwipeReplyIntent,
  computeSwipeReplyOffset,
  SWIPE_REPLY_THRESHOLD_PX,
} from "@/lib/direct-messages/use-swipe-to-reply";

const BLOCKED = "input, textarea, select, [role=menuitem], [contenteditable=true], audio, video";

type Session = {
  row: HTMLElement;
  pointerId: number;
  x: number;
  y: number;
  /** Where the row was drawn when the finger landed, after an interrupted release. */
  from: number;
  locked: boolean;
  reached: boolean;
  writer: FrameWriter;
  onReply: () => void;
  onLock?: () => void;
};

function draw(row: HTMLElement, offset: number) {
  row.style.transform = offset > 0 ? `translate3d(${offset}px, 0, 0)` : "";
  const badge = row.querySelector<HTMLElement>("[data-swipe-reply-badge]");
  if (!badge) return;
  const progress = Math.min(1, offset / SWIPE_REPLY_THRESHOLD_PX);
  badge.style.opacity = String(progress);
  badge.style.transform = `translateY(-50%) scale(${progress >= 1 ? 1.08 : 0.72 + 0.28 * progress})`;
  badge.toggleAttribute("data-threshold-reached", progress >= 1);
}

function settle(row: HTMLElement) {
  row.setAttribute("data-swipe-releasing", "true");
  row.removeAttribute("data-swipe-tracking");
  draw(row, 0);
}

/**
 * Swipe a message right to reply, with a person or in a circle.
 *
 * The row follows the finger by writing its own transform once per frame. No
 * move commits React: a render of the whole conversation for each move is what
 * made the swipe look as if it did not work. Vertical movement stays with the
 * transcript, and a mouse keeps its text selection.
 */
export function useMessageRowSwipe(disabled = false) {
  const session = useRef<Session | null>(null);
  const swallowClick = useRef(false);

  const reset = useCallback(() => {
    const active = session.current;
    session.current = null;
    if (!active?.locked) return;
    active.writer.cancel();
    settle(active.row);
  }, []);
  useEffect(() => {
    if (disabled) reset();
    return reset;
  }, [disabled, reset]);

  const start = useCallback((event: PointerEvent<HTMLElement>, onReply: () => void, onLock?: () => void) => {
    swallowClick.current = false;
    reset();
    if (disabled || event.pointerType === "mouse" || event.button > 0 || event.isPrimary === false ||
        (event.target as HTMLElement | null)?.closest(BLOCKED)) return;
    const row = event.currentTarget;
    const releasing = row.hasAttribute("data-swipe-releasing");
    const from = releasing && typeof DOMMatrixReadOnly !== "undefined"
      ? Math.max(0, new DOMMatrixReadOnly(getComputedStyle(row).transform).m41) : 0;
    session.current = { row, pointerId: event.pointerId, x: event.clientX, y: event.clientY, from, locked: false,
      reached: false, writer: createFrameWriter((offset) => draw(row, offset)), onReply, onLock };
  }, [disabled, reset]);

  const move = useCallback((event: PointerEvent<HTMLElement>) => {
    const active = session.current;
    if (!active || active.pointerId !== event.pointerId) return;
    const dx = event.clientX - active.x;
    if (!active.locked) {
      const intent = classifySwipeReplyIntent(dx, event.clientY - active.y);
      if (intent === "pending") return;
      if (intent === "vertical") { session.current = null; return; }
      active.locked = true;
      active.row.removeAttribute("data-swipe-releasing");
      active.row.setAttribute("data-swipe-tracking", "true");
      active.onLock?.();
    }
    const reached = active.from + dx >= SWIPE_REPLY_THRESHOLD_PX;
    if (reached && !active.reached) window.navigator.vibrate?.(10);
    active.reached = reached;
    active.writer.schedule(computeSwipeReplyOffset(active.from + dx));
  }, []);

  const finish = useCallback((event: PointerEvent<HTMLElement>, reply: boolean) => {
    const active = session.current;
    if (!active || active.pointerId !== event.pointerId) return;
    session.current = null;
    if (!active.locked) return;
    active.writer.flush();
    swallowClick.current = true;
    settle(active.row);
    if (reply && active.reached) active.onReply();
  }, []);
  const end = useCallback((event: PointerEvent<HTMLElement>) => finish(event, true), [finish]);
  const cancel = useCallback((event: PointerEvent<HTMLElement>) => finish(event, false), [finish]);

  /** The click a browser sends after a swipe must not open what is under the finger. */
  const consumeClick = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!swallowClick.current || event.detail === 0) return;
    swallowClick.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  return { start, move, end, cancel, consumeClick, reset };
}
