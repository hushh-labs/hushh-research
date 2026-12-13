/**
 * Where One's transcript scrolls on an explicit one-shot turn reveal.
 *
 * The composer is an overlay: it sits `absolute` over the bottom of the
 * transcript, and the transcript reserves that band with padding-bottom.
 * The floating header also overlays the top band via `visibleTop` (computed
 * from `topInsetPx`). `scrollIntoView({ block: "end" })` aligns a row with
 * the bottom of the scrollport, which is INSIDE that reserved band, so the
 * last row landed behind the composer.
 *
 * The fix is geometric: measure the composer's top edge and optional top
 * header inset, and reveal the target cleanly inside that visible band.
 * Streaming tokens and card resizes never pull the reader down automatically.
 */

/** Space kept between a revealed row and the composer's top edge. */
export const TRANSCRIPT_REVEAL_GAP_PX = 16;

export type TranscriptRevealGeometry = {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
  /** Viewport y of the transcript's top edge. */
  viewportTop: number;
  /** Optional viewport y below any floating header overlay; defaults to `viewportTop`. */
  visibleTop?: number;
  /** Viewport y below which the transcript is covered (the composer's top). */
  visibleBottom: number;
  elementTop: number;
  elementBottom: number;
};

/**
 * The smallest scroll that shows the element fully between the visible top
 * edge (clearing any floating header inset) and the composer, like
 * `block: "nearest"` with both overlays subtracted. An element taller than
 * that band shows its start. Already visible means no movement, so a reader
 * is never nudged by a row that is on screen.
 */
export function transcriptRevealScrollTop(
  geometry: TranscriptRevealGeometry,
  gap: number = TRANSCRIPT_REVEAL_GAP_PX,
): number {
  const maxScrollTop = Math.max(0, geometry.scrollHeight - geometry.clientHeight);
  const bandTop = (geometry.visibleTop ?? geometry.viewportTop) + gap;
  const bandBottom = geometry.visibleBottom - gap;
  const elementHeight = geometry.elementBottom - geometry.elementTop;

  let delta = 0;
  if (elementHeight > bandBottom - bandTop) {
    delta = geometry.elementTop - bandTop;
  } else if (geometry.elementBottom > bandBottom) {
    delta = geometry.elementBottom - bandBottom;
  } else if (geometry.elementTop < bandTop) {
    delta = geometry.elementTop - bandTop;
  }
  return Math.min(maxScrollTop, Math.max(0, geometry.scrollTop + delta));
}

/** The newest user turn in the transcript, targeted by the one-shot send glide. */
export function findLatestUserTurn(transcript: HTMLElement): HTMLElement | null {
  const rows = transcript.querySelectorAll<HTMLElement>('[data-message-role="user"]');
  return rows.length ? rows[rows.length - 1]! : null;
}

/** The assistant turn a send just created: the last row still streaming. */
export function findPendingAssistantTurn(transcript: HTMLElement): HTMLElement | null {
  const rows = transcript.querySelectorAll<HTMLElement>(
    '[data-message-role="assistant"][data-message-status="streaming"]',
  );
  return rows.length ? rows[rows.length - 1]! : null;
}

/**
 * One layout read per element. `overlay` is the composer stack; when it is
 * hidden or absent the transcript's own bottom edge is the limit. Optional
 * `topInsetPx` clears the floating top header overlay.
 */
export function measureTranscriptReveal(
  transcript: HTMLElement,
  element: HTMLElement,
  overlay: Pick<HTMLElement, "getBoundingClientRect"> | null,
  topInsetPx: number = 0,
): TranscriptRevealGeometry {
  const transcriptRect = transcript.getBoundingClientRect();
  const elementRect = element.getBoundingClientRect();
  const overlayRect = overlay?.getBoundingClientRect();
  const overlayTop =
    overlayRect && overlayRect.height > 0 ? overlayRect.top : transcriptRect.bottom;
  const safeTopInset = Number.isFinite(topInsetPx) ? Math.max(0, topInsetPx) : 0;
  return {
    scrollTop: transcript.scrollTop,
    scrollHeight: transcript.scrollHeight,
    clientHeight: transcript.clientHeight,
    viewportTop: transcriptRect.top,
    visibleTop: transcriptRect.top + safeTopInset,
    visibleBottom: Math.max(transcriptRect.top, Math.min(transcriptRect.bottom, overlayTop)),
    elementTop: elementRect.top,
    elementBottom: elementRect.bottom,
  };
}

/**
 * Compute the smooth one-shot send reveal scrollTop that brings both the newly
 * submitted user turn and the incoming assistant anchor cleanly above the
 * composer/dock overlay, while never scrolling the start of a tall user turn
 * above the floating top header.
 */
export function computeSendRevealScrollTop(
  transcript: HTMLElement,
  messagesEnd: HTMLElement,
  overlay: Pick<HTMLElement, "getBoundingClientRect"> | null,
  topInsetPx: number = 0,
  gap: number = TRANSCRIPT_REVEAL_GAP_PX,
): number {
  const latestUser = findLatestUserTurn(transcript);
  const pendingEnd = findPendingAssistantTurn(transcript) ?? messagesEnd;
  const endTop = transcriptRevealScrollTop(
    measureTranscriptReveal(transcript, pendingEnd, overlay, topInsetPx),
    gap,
  );
  if (!latestUser) return endTop;
  const userGeom = measureTranscriptReveal(transcript, latestUser, overlay, topInsetPx);
  const userTop = transcriptRevealScrollTop(userGeom, gap);
  const bandTop = (userGeom.visibleTop ?? userGeom.viewportTop) + gap;
  // Maximum scrollTop that still keeps latestUser's top edge visible below the header.
  const maxSafeTop = Math.max(0, userGeom.scrollTop + (userGeom.elementTop - bandTop));
  return Math.min(endTop, Math.max(userTop, maxSafeTop));
}

/** How far the end may sit below the composer band and still be "at the end". */
export const TRANSCRIPT_FOLLOW_SLACK_PX = 48;

export type TranscriptFollowState = {
  /** The reader scrolled away from the latest turn. */
  userScrolled: boolean;
  /** A send or a consent continuation asked to reveal the pending turn. */
  submittedTurn: boolean;
  /** A programmatic scroll is still landing. */
  programmatic: boolean;
  scrollTop: number;
  /** The last follow left the end in view, and the reader has not moved since. */
  stuckToEnd: boolean;
  /** Pixels between the scroll position and the scroll bottom. */
  distanceFromBottom: number;
  /**
   * How far the end marker sits below the composer band (the scroll needed to
   * reveal it above the composer); zero or less when it is already in view.
   */
  endBelowBand: number;
};

/**
 * Whether the transcript runs a scroll reveal for the current update.
 *
 * User-owned scroll contract (user-owned viewport): streaming token updates
 * and inline card growth never pull the reader down automatically. Only an
 * explicit `submittedTurn` (sending a prompt or receiving a consent
 * continuation reply) triggers the one-shot reveal, and it always yields once
 * the reader has scrolled (`userScrolled`).
 */
export function transcriptFollowsLatest(state: TranscriptFollowState): boolean {
  if (state.userScrolled) return false;
  return state.submittedTurn;
}

/** Reached messages stay seen when scrolling back through history. */
export function countUnseenTranscriptMessages(
  rows: ReadonlyArray<{ id: string; top: number; bottom: number }>,
  visibleBottom: number,
  seenIds: Set<string>,
): number {
  let count = 0;
  for (const row of rows) {
    if (row.top < visibleBottom - 4) seenIds.add(row.id);
    else if (!seenIds.has(row.id)) count += 1;
  }
  return count;
}

export function formatTranscriptMessageCount(count: number): string {
  return count > 99 ? "99+" : String(count);
}

export type SeenTranscriptMessages = {
  scope: string;
  conversationId: string | null;
  ids: Set<string>;
};

/** Scope seen IDs to the owner/session, preserving a draft's first assigned ID. */
export function prepareSeenTranscriptMessages(
  previous: SeenTranscriptMessages,
  scope: string,
  conversationId: string | null,
): SeenTranscriptMessages {
  if (previous.scope !== scope || (previous.conversationId !== null && previous.conversationId !== conversationId)) {
    return { scope, conversationId, ids: new Set() };
  }
  return { scope, conversationId, ids: previous.ids };
}
