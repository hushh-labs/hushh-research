import { afterMotion, isMotionActive } from "@hushh/morphy/physics/motion-activity";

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

/**
 * The "Jump to latest" pill floats in a fixed slot directly above the dock:
 * `--agent-chat-jump-height` (2.25rem) plus its lift `--agent-chat-jump-gap`
 * (0.875rem) in `app/globals.css`. Both the transcript's reserved bottom band
 * and every reveal treat that slot as covered, so a revealed row (the latest
 * answer's choices included) never lands under the pill.
 */
export const TRANSCRIPT_JUMP_SLOT_PX = 50;

type Occluder = Pick<HTMLElement, "getBoundingClientRect">;

/**
 * The one canonical bottom occluder for transcript geometry: the dock (or the
 * embedded composer stack) extended upward by the Jump to latest slot. A
 * missing or collapsed source reports an empty rectangle, so callers fall back
 * to the transcript's own bottom edge exactly as before.
 */
export function transcriptBottomOccluder(
  source: () => Occluder | null | undefined,
  slotPx: number = TRANSCRIPT_JUMP_SLOT_PX,
): Occluder {
  return {
    getBoundingClientRect: () => {
      const rect = source()?.getBoundingClientRect();
      if (!rect || rect.height <= 0) {
        return { x: 0, y: 0, top: 0, left: 0, right: 0, bottom: 0, width: 0, height: 0, toJSON: () => ({}) };
      }
      const top = rect.top - slotPx;
      const height = rect.bottom - top;
      return {
        x: rect.left, y: top, top, left: rect.left, right: rect.right, bottom: rect.bottom,
        width: rect.width, height, toJSON: () => ({}),
      };
    },
  };
}

/** Marks the latest settled answer's own choices (follow-up chips). */
export const LATEST_RESPONSE_CONTROLS_SELECTOR = '[data-chat-latest-controls="true"]';

/**
 * Returns the latest visible (non-collapsed) interactive controls row marked
 * with `LATEST_RESPONSE_CONTROLS_SELECTOR` inside the transcript.
 */
export function findLatestResponseControls(transcript: HTMLElement): HTMLElement | null {
  const nodes = transcript.querySelectorAll<HTMLElement>(LATEST_RESPONSE_CONTROLS_SELECTOR);
  for (let index = nodes.length - 1; index >= 0; index -= 1) {
    const candidate = nodes[index];
    if (candidate && candidate.getBoundingClientRect().height > 0) {
      return candidate;
    }
  }
  return null;
}

/**
 * The reader has reached the latest answer's choices once their top edge is
 * above the covered band. "Jump to latest" would only lead there, so it stops
 * floating over them (QA, 13 and 18 Dec: the pill sat on the choice chips).
 */
export function latestResponseControlsReached(
  transcript: HTMLElement,
  occluder: Occluder | null,
): boolean {
  const controls = findLatestResponseControls(transcript);
  if (!controls) return false;
  const controlsRect = controls.getBoundingClientRect();
  if (controlsRect.height <= 0) return false;
  const transcriptRect = transcript.getBoundingClientRect();
  const occluderRect = occluder?.getBoundingClientRect();
  const visibleBottom = Math.min(
    transcriptRect.bottom,
    occluderRect && occluderRect.height > 0 ? occluderRect.top : transcriptRect.bottom,
  );
  return controlsRect.top < visibleBottom;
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

function measureRowInViewport(viewport: TranscriptRevealGeometry, row: HTMLElement): TranscriptRevealGeometry {
  const { top, bottom } = row.getBoundingClientRect();
  return { ...viewport, elementTop: top, elementBottom: bottom };
}

const transcriptInsets = new WeakMap<HTMLElement, number>();

function transcriptHeader(transcript: HTMLElement) {
  return transcript.closest("[data-one-chat-split-section]")
    ?.querySelector<HTMLElement>(":scope > .agent-chat-header");
}

/** Sample chrome after layout, before a submitted row dirties the transcript. */
export function observeTranscriptRevealTopInset(transcript: HTMLElement) {
  if (typeof ResizeObserver === "undefined") return;
  let cancelPending: (() => void) | undefined;
  const refresh = () => {
    if (isMotionActive()) {
      cancelPending ??= afterMotion(() => {
        cancelPending = undefined;
        refresh();
      });
      return;
    }
    transcriptInsets.set(transcript, measureTranscriptTopInset(transcript));
  };
  const observer = new ResizeObserver(refresh);
  observer.observe(transcript, { box: "border-box" });
  const header = transcriptHeader(transcript);
  if (header) {
    observer.observe(header);
    for (const part of header.querySelectorAll('[data-agent-chat-header-region="actions"], [data-agent-chat-identity-pill]')) {
      observer.observe(part);
    }
  }
  window.addEventListener("resize", refresh);
  return () => {
    observer.disconnect();
    window.removeEventListener("resize", refresh);
    cancelPending?.();
    transcriptInsets.delete(transcript);
  };
}

export function resolveTranscriptRevealTopInset(transcript: HTMLElement): number {
  return transcriptInsets.get(transcript) ?? (isMotionActive() ? 0 : measureTranscriptTopInset(transcript));
}

/**
 * Resolve the top overlay inset (in px relative to the transcript's top edge)
 * that a one-shot turn reveal must clear so the user's own prompt never lands
 * behind the floating top bar or One's centered portrait and status pill.
 */
function measureTranscriptTopInset(transcript: HTMLElement): number {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return 0;
  }
  const computed = window.getComputedStyle(transcript);
  const rawTopInset =
    Number.parseFloat(computed.paddingTop) ||
    Number.parseFloat(computed.scrollPaddingTop) ||
    0;
  const topBarHeight = Number.parseFloat(computed.getPropertyValue("--one-chat-top-bar-height"));
  const headerHeight = Number.parseFloat(computed.getPropertyValue("--agent-chat-header-height"));
  const liveShellHeight = Number.parseFloat(computed.getPropertyValue("--top-shell-live-height"));
  const safeTop = Number.parseFloat(computed.getPropertyValue("--agent-chat-header-safe-top"));
  const safeTopPx = Number.isFinite(safeTop) ? Math.max(0, safeTop) : 0;
  const barBottom = Math.max(
    Number.isFinite(topBarHeight) && topBarHeight > 0 ? topBarHeight + safeTopPx : 0,
    Number.isFinite(headerHeight) && headerHeight > 0 ? headerHeight : 0,
    Number.isFinite(liveShellHeight) && liveShellHeight > 0 ? liveShellHeight : 0,
  );
  let chromeInset = barBottom > 0 ? barBottom + 12 : rawTopInset;
  let liveActionsBottom = 0;

  const header = transcriptHeader(transcript);
  if (header) {
    const transcriptRect = transcript.getBoundingClientRect();
    const actions = header.querySelector<HTMLElement>('[data-agent-chat-header-region="actions"]');
    if (actions) {
      const actionsRect = actions.getBoundingClientRect();
      if (actionsRect.height > 0) {
        const relativeBottom = actionsRect.bottom - transcriptRect.top;
        if (relativeBottom > 0) {
          liveActionsBottom = relativeBottom + 12;
          chromeInset = Math.max(chromeInset, liveActionsBottom);
        }
      }
    }
  }
  if (header?.dataset.oneCenteredHeader === "true") {
    const headerComputed = window.getComputedStyle(header);
    const pillTop = Number.parseFloat(headerComputed.getPropertyValue("--one-header-pill-top"));
    const pillLift = Number.parseFloat(headerComputed.getPropertyValue("--one-header-pill-lift"));
    const pillHeight = Number.parseFloat(headerComputed.getPropertyValue("--one-header-pill-height"));
    const pillCompactScale = Number.parseFloat(
      headerComputed.getPropertyValue("--one-header-pill-compact-scale"),
    );
    let pillCompactBottom = 0;
    if (Number.isFinite(pillTop) && pillTop > 0 && Number.isFinite(pillHeight) && pillHeight > 0) {
      const liftPx = Number.isFinite(pillLift) ? pillLift : 0;
      const scale = Number.isFinite(pillCompactScale) && pillCompactScale > 0 ? pillCompactScale : 1;
      pillCompactBottom = pillTop - liftPx + pillHeight * scale;
    } else {
      const pill = header.querySelector<HTMLElement>("[data-agent-chat-identity-pill]");
      if (pill) {
        const pillRect = pill.getBoundingClientRect();
        const transcriptRect = transcript.getBoundingClientRect();
        if (pillRect.height > 0) {
          const compactRaw = Number.parseFloat(
            headerComputed.getPropertyValue("--one-header-compact"),
          );
          const compact = Number.isFinite(compactRaw) ? Math.min(1, Math.max(0, compactRaw)) : 0;
          const liftPx = Number.isFinite(pillLift) ? pillLift : 0;
          pillCompactBottom = pillRect.bottom - transcriptRect.top - (1 - compact) * liftPx;
        }
      }
    }
    if (pillCompactBottom > 0) {
      chromeInset = Math.max(chromeInset, pillCompactBottom + 8);
    }
  }

  const bounded = rawTopInset > 0 ? Math.min(rawTopInset, chromeInset) : chromeInset;
  return Math.max(0, liveActionsBottom, bounded);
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
  const end = measureTranscriptReveal(transcript, pendingEnd, overlay, topInsetPx);
  const endTop = transcriptRevealScrollTop(end, gap);
  if (!latestUser) return endTop;
  const userGeom = measureRowInViewport(end, latestUser);
  const userTop = transcriptRevealScrollTop(userGeom, gap);
  const bandTop = (userGeom.visibleTop ?? userGeom.viewportTop) + gap;
  // Maximum scrollTop that still keeps latestUser's top edge visible below the header.
  const maxSafeTop = Math.max(0, userGeom.scrollTop + (userGeom.elementTop - bandTop));
  return Math.min(endTop, Math.max(userTop, maxSafeTop));
}

export type SettledTurnRevealOptions = {
  /**
   * True when the settled turn owns an active interactive proposal / directive
   * card at the bottom (even if its portal node is still committing).
   */
  hasActiveInteractiveCard?: boolean;
};

/**
 * Compute the one-shot reveal scrollTop when an assistant turn finishes.
 *
 * Plain long prose answers keep the user's own prompt visible below the top
 * header (delegating to `computeSendRevealScrollTop`), so the reader reads from
 * the top of the answer. When the settled turn ends with an active interactive
 * proposal or A2UI action card (`[data-chat-latest-controls="true"]` after the
 * latest user turn, or `hasActiveInteractiveCard`), reveal the card's bottom
 * CTA row cleanly above the bottom occluder so "Jump to latest" never overlaps
 * the action buttons.
 */
export function computeSettledTurnRevealScrollTop(
  transcript: HTMLElement,
  messagesEnd: HTMLElement,
  overlay: Pick<HTMLElement, "getBoundingClientRect"> | null,
  topInsetPx: number = 0,
  gap: number = TRANSCRIPT_REVEAL_GAP_PX,
  options?: SettledTurnRevealOptions,
): number {
  const latestUser = findLatestUserTurn(transcript);
  const latestControls = findLatestResponseControls(transcript);
  const controlsFollowLatestUser = Boolean(
    latestControls &&
      (!latestUser ||
        latestControls === latestUser ||
        Boolean(
          typeof latestUser.compareDocumentPosition === "function" &&
            (latestUser.compareDocumentPosition(latestControls) &
              Node.DOCUMENT_POSITION_FOLLOWING),
        )),
  );
  if (!controlsFollowLatestUser && !options?.hasActiveInteractiveCard) {
    return computeSendRevealScrollTop(transcript, messagesEnd, overlay, topInsetPx, gap);
  }
  const end = measureTranscriptReveal(transcript, messagesEnd, overlay, topInsetPx);
  const endTop = transcriptRevealScrollTop(end, gap);
  if (!controlsFollowLatestUser || !latestControls) {
    return endTop;
  }
  const controlsTop = transcriptRevealScrollTop(
    measureRowInViewport(end, latestControls),
    gap,
  );
  return Math.max(controlsTop, endTop);
}

/** How far the end may sit below the composer band and still be "at the end". */
export const TRANSCRIPT_FOLLOW_SLACK_PX = 48;

export type TranscriptFollowState = {
  /** The reader scrolled away from the latest turn. */
  userScrolled: boolean;
  /** A send or a consent continuation asked to reveal the pending turn. */
  submittedTurn: boolean;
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

/**
 * Keeps One's transcript on one settled position while late layout lands.
 *
 * Founder iPhone report (TestFlight 211): returning to One, or unlocking the
 * vault, painted the thread at its latest message and then moved it about
 * 125 pt one to three seconds later. The open pin held for a fixed 320 ms and
 * was torn down by the next `messages` change, so the history refresh, late
 * cards and markdown that land after it moved the anchor. WKWebView has no
 * CSS scroll anchoring to absorb that growth.
 *
 * The hold re-applies `target()` on every size change of the scroller or its
 * content column, inside the ResizeObserver callback (after layout, before
 * paint), so each painted frame is already the settled one. It lasts until
 * the reader touches the thread or the caller releases it (a new turn, a
 * conversation switch); it never runs while the scroller has no layout box.
 *
 * An instant hold is placed on its first frame even while a tab is sliding in:
 * waiting for the slide showed the wrong place and then jumped. Later layout
 * changes still wait for the motion to finish.
 */
export type TranscriptAnchorHoldOptions = {
  transcript: HTMLElement;
  /** The scrollTop this hold keeps; re-measured on each layout change. */
  target: () => number;
  write: (top: number, behavior: ScrollBehavior) => void;
  /** Open pins apply immediately. A reply glides on first layout. False keeps an existing position. */
  initial?: ScrollBehavior | false;
  /** The reader took over: their gesture owns the scroll from now on. */
  onReaderInterrupt?: (event: Event) => void;
};

const TRANSCRIPT_ANCHOR_READER_EVENTS = ["wheel", "touchstart", "pointerdown"] as const;

export function holdTranscriptAnchor(options: TranscriptAnchorHoldOptions): () => void {
  const { transcript } = options;
  let released = false;
  let behavior: ScrollBehavior = options.initial || "instant";
  let cancelPending: (() => void) | undefined;
  const apply = (firstFrame = false) => {
    if (released || !transcript.isConnected) return;
    if (isMotionActive() && !(firstFrame && behavior === "instant")) {
      cancelPending ??= afterMotion(() => {
        cancelPending = undefined;
        apply();
      });
      return;
    }
    const height = transcript.clientHeight;
    if (height <= 0) return;
    const maxScrollTop = Math.max(0, transcript.scrollHeight - height);
    const top = Math.min(maxScrollTop, Math.max(0, options.target()));
    if (Math.abs(top - transcript.scrollTop) >= 1) options.write(top, behavior);
    behavior = "instant";
  };
  // The first delivery comes in the frame the hold starts, after layout.
  let placed = false;
  const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(() => {
    const firstFrame = !placed && transcript.clientHeight > 0;
    placed ||= firstFrame;
    apply(firstFrame);
  });
  const release = () => {
    if (released) return;
    released = true;
    cancelPending?.();
    observer?.disconnect();
    for (const type of TRANSCRIPT_ANCHOR_READER_EVENTS) {
      transcript.removeEventListener(type, onReader);
    }
  };
  function onReader(event: Event) {
    release();
    options.onReaderInterrupt?.(event);
  }
  if (options.initial !== false && (!observer || behavior === "instant")) apply(true);
  observer?.observe(transcript);
  if (transcript.firstElementChild) observer?.observe(transcript.firstElementChild);
  for (const type of TRANSCRIPT_ANCHOR_READER_EVENTS) {
    transcript.addEventListener(type, onReader, { passive: true });
  }
  return release;
}

/**
 * The finished-turn reveal: armed when the person sends, live while One
 * answers, and due once when the turn settles. Streaming growth never moves
 * the thread; the settled answer is brought above the composer exactly once.
 */
export type TurnSettleRevealPhase = "idle" | "armed" | "live";

export function advanceTurnSettleReveal(
  phase: TurnSettleRevealPhase,
  turnLive: boolean,
): { phase: TurnSettleRevealPhase; reveal: boolean } {
  if (phase === "armed") return { phase: turnLive ? "live" : "armed", reveal: false };
  if (phase === "live" && !turnLive) return { phase: "idle", reveal: true };
  return { phase, reveal: false };
}
