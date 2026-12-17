"use client";

import { useCallback, useEffect, useRef, useState, type MouseEvent, type PointerEvent } from "react";

export const SWIPE_REPLY_ACTIVATION_PX = 12;
export const SWIPE_REPLY_THRESHOLD_PX = 52;
export const SWIPE_REPLY_MAX_OFFSET_PX = 72;
export const SWIPE_REPLY_HORIZONTAL_RATIO = 1.8;
const SWIPE_REPLY_SETTLE_MS = 220;

export interface SwipeReplyState {
  messageId: string | null;
  offsetX: number;
  thresholdReached: boolean;
  dragging: boolean;
  releasing: boolean;
}

const IDLE_SWIPE_STATE: SwipeReplyState = {
  messageId: null,
  offsetX: 0,
  thresholdReached: false,
  dragging: false,
  releasing: false,
};

/**
 * Compute damped horizontal translation in pixels for a swipe-to-reply gesture.
 * Tracks 1:1 with the finger up to SWIPE_REPLY_THRESHOLD_PX, then applies
 * gentle iOS rubber-band resistance capped at SWIPE_REPLY_MAX_OFFSET_PX.
 */
export function computeSwipeReplyOffset(rawDeltaX: number): number {
  if (!Number.isFinite(rawDeltaX) || rawDeltaX <= 0) return 0;
  if (rawDeltaX <= SWIPE_REPLY_THRESHOLD_PX) return Math.round(rawDeltaX * 10) / 10;
  const excess = rawDeltaX - SWIPE_REPLY_THRESHOLD_PX;
  const damped = SWIPE_REPLY_THRESHOLD_PX + excess * 0.35;
  return Math.min(SWIPE_REPLY_MAX_OFFSET_PX, Math.round(damped * 10) / 10);
}

/**
 * Determine whether pointer movement commits to a horizontal swipe-to-reply
 * gesture rather than vertical transcript scrolling.
 */
export function classifySwipeReplyIntent(
  deltaX: number,
  deltaY: number,
): "pending" | "horizontal" | "vertical" {
  const absX = Math.abs(deltaX);
  const absY = Math.abs(deltaY);
  if (absY >= SWIPE_REPLY_ACTIVATION_PX && absX <= absY * SWIPE_REPLY_HORIZONTAL_RATIO) {
    return "vertical";
  }
  if (deltaX >= SWIPE_REPLY_ACTIVATION_PX && deltaX > absY * SWIPE_REPLY_HORIZONTAL_RATIO) {
    return "horizontal";
  }
  if (deltaX <= -SWIPE_REPLY_ACTIVATION_PX) {
    return "vertical";
  }
  return "pending";
}

interface ActiveSwipeSession {
  messageId: string;
  pointerId: number;
  startX: number;
  startY: number;
  locked: "pending" | "horizontal" | "vertical";
  thresholdReached: boolean;
  onReply: () => void;
  onLockHorizontal?: () => void;
}

/**
 * WhatsApp/iOS-style 1:1 thumb-tracked swipe-right-to-reply gesture for touch
 * and pen pointers. Mouse pointers are ignored so desktop text selection stays
 * completely unaffected.
 */
export function useSwipeToReply(disabled = false) {
  const [state, setState] = useState<SwipeReplyState>(IDLE_SWIPE_STATE);
  const sessionRef = useRef<ActiveSwipeSession | null>(null);
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const suppressNextClickRef = useRef(false);

  const clearSettleTimer = useCallback(() => {
    if (settleTimerRef.current !== null) {
      clearTimeout(settleTimerRef.current);
      settleTimerRef.current = null;
    }
  }, []);

  const reset = useCallback(() => {
    clearSettleTimer();
    sessionRef.current = null;
    setState((current) => (current.messageId === null ? current : IDLE_SWIPE_STATE));
  }, [clearSettleTimer]);

  useEffect(() => {
    if (disabled) reset();
    return clearSettleTimer;
  }, [disabled, reset, clearSettleTimer]);

  const consumeClick = useCallback((event: MouseEvent<HTMLElement>) => {
    if (!suppressNextClickRef.current || event.detail === 0) return;
    suppressNextClickRef.current = false;
    event.preventDefault();
    event.stopPropagation();
  }, []);

  const start = useCallback(
    (
      event: PointerEvent<HTMLElement>,
      messageId: string,
      onReply: () => void,
      onLockHorizontal?: () => void,
    ) => {
      suppressNextClickRef.current = false;
      if (disabled || event.pointerType === "mouse" || event.button > 0 || event.isPrimary === false) {
        sessionRef.current = null;
        return;
      }
      const blocked = (event.target as HTMLElement | null)?.closest(
        "input, textarea, select, [role=menuitem], [contenteditable=true], audio, video",
      );
      if (blocked) {
        sessionRef.current = null;
        return;
      }
      clearSettleTimer();
      sessionRef.current = {
        messageId,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        locked: "pending",
        thresholdReached: false,
        onReply,
        onLockHorizontal,
      };
    },
    [clearSettleTimer, disabled],
  );

  const move = useCallback((event: PointerEvent<HTMLElement>) => {
    const session = sessionRef.current;
    if (!session || session.pointerId !== event.pointerId || session.locked === "vertical") return;
    const dx = event.clientX - session.startX;
    const dy = event.clientY - session.startY;
    if (session.locked === "pending") {
      const intent = classifySwipeReplyIntent(dx, dy);
      if (intent === "pending") return;
      session.locked = intent;
      if (intent === "vertical") return;
      session.onLockHorizontal?.();
    }
    const offsetX = computeSwipeReplyOffset(dx);
    const thresholdReached = dx >= SWIPE_REPLY_THRESHOLD_PX;
    if (thresholdReached && !session.thresholdReached) {
      session.thresholdReached = true;
      window.navigator.vibrate?.(10);
    } else if (!thresholdReached && session.thresholdReached) {
      session.thresholdReached = false;
    }
    setState({
      messageId: session.messageId,
      offsetX,
      thresholdReached,
      dragging: true,
      releasing: false,
    });
  }, []);

  const finish = useCallback(
    (event: PointerEvent<HTMLElement>, cancelled = false) => {
      const session = sessionRef.current;
      if (!session || session.pointerId !== event.pointerId) return;
      sessionRef.current = null;
      if (session.locked !== "horizontal") return;
      suppressNextClickRef.current = true;
      const shouldReply = !cancelled && session.thresholdReached;
      const reducedMotion =
        typeof window !== "undefined" &&
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;

      if (reducedMotion) {
        setState(IDLE_SWIPE_STATE);
      } else {
        setState({
          messageId: session.messageId,
          offsetX: 0,
          thresholdReached: false,
          dragging: false,
          releasing: true,
        });
        clearSettleTimer();
        settleTimerRef.current = setTimeout(() => {
          settleTimerRef.current = null;
          setState(IDLE_SWIPE_STATE);
        }, SWIPE_REPLY_SETTLE_MS);
      }

      if (shouldReply) {
        session.onReply();
      }
    },
    [clearSettleTimer],
  );

  const end = useCallback(
    (event: PointerEvent<HTMLElement>) => finish(event, false),
    [finish],
  );

  const cancel = useCallback(
    (event: PointerEvent<HTMLElement>) => finish(event, true),
    [finish],
  );

  return {
    state,
    start,
    move,
    end,
    cancel,
    consumeClick,
    reset,
  };
}
