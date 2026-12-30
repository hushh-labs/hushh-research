export const SWIPE_REPLY_ACTIVATION_PX = 12;
export const SWIPE_REPLY_THRESHOLD_PX = 52;
export const SWIPE_REPLY_MAX_OFFSET_PX = 72;
export const SWIPE_REPLY_HORIZONTAL_RATIO = 1.8;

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
