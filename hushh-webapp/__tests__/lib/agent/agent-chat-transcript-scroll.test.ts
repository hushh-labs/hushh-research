import { beginMotion } from "@hushh/morphy/physics/motion-activity";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { sendsAsNextTurn, type QueuedAgentPrompt } from "@/lib/agent/agent-chat-prompt-queue";
import {
  advanceTurnSettleReveal,
  computeSendRevealScrollTop,
  computeSettledTurnRevealScrollTop,
  countUnseenTranscriptMessages,
  findLatestUserTurn,
  holdTranscriptAnchor,
  formatTranscriptMessageCount,
  findPendingAssistantTurn,
  latestResponseControlsReached,
  measureTranscriptReveal,
  observeTranscriptRevealTopInset,
  prepareSeenTranscriptMessages,
  resolveTranscriptRevealTopInset,
  transcriptBottomOccluder,
  transcriptFollowsLatest,
  transcriptRevealScrollTop,
  type TranscriptFollowState,
  type TranscriptRevealGeometry,
  type TurnSettleRevealPhase,
} from "@/lib/agent/agent-chat-transcript-scroll";

/**
 * Founder report (2026-09-27): after sending a long prompt, the view stopped
 * at the end of the person's own message and "One is preparing your response"
 * sat below the fold. The composer overlays the transcript's reserved bottom
 * band; the old `scrollIntoView({ block: "end" })` aligned rows with the
 * bottom of the scrollport, which is inside that band.
 *
 * Geometry for these cases: an 800 px transcript (viewport y 0..800) whose
 * composer covers y 640..800, scrolled to 1000 of a 3000 px history.
 */
function geometry(element: { top: number; bottom: number }): TranscriptRevealGeometry {
  return {
    scrollTop: 1_000,
    scrollHeight: 3_000,
    clientHeight: 800,
    viewportTop: 0,
    visibleBottom: 640,
    elementTop: element.top,
    elementBottom: element.bottom,
  };
}

describe("transcriptRevealScrollTop", () => {
  it("lifts the pending turn above the composer, not merely into the scrollport", () => {
    // The pending row sits at y 900..960: below the fold entirely.
    const top = transcriptRevealScrollTop(geometry({ top: 900, bottom: 960 }));
    // Its bottom lands 16 px above the composer's top edge (640 - 16 = 624).
    expect(960 - (top - 1_000)).toBe(624);

    // Negative control: aligning with the scrollport's bottom (the old
    // block:"end") leaves the row under the composer band (y 640..800).
    const scrollportAligned = 1_000 + (960 - 800);
    const rowBottomThen = 960 - (scrollportAligned - 1_000);
    expect(rowBottomThen).toBeGreaterThan(640);
  });

  it("does not move a row that is already visible above the composer", () => {
    expect(transcriptRevealScrollTop(geometry({ top: 300, bottom: 360 }))).toBe(1_000);
  });

  it("recognizes the latest end as seen above the composer despite reserved bottom space", () => {
    const endAboveComposer: TranscriptRevealGeometry = {
      scrollTop: 2_100,
      scrollHeight: 3_000,
      clientHeight: 800,
      viewportTop: 0,
      visibleBottom: 640,
      elementTop: 620,
      elementBottom: 620,
    };
    // Raw distance is larger than the old 96 px cutoff, although the end is visible.
    expect(endAboveComposer.scrollHeight - endAboveComposer.clientHeight - endAboveComposer.scrollTop)
      .toBe(100);
    expect(transcriptRevealScrollTop(endAboveComposer)).toBe(2_100);
  });

  it("shows the start of a row taller than the visible band", () => {
    const top = transcriptRevealScrollTop(geometry({ top: 700, bottom: 1_700 }));
    expect(700 - (top - 1_000)).toBe(16);
  });

  it("never scrolls past the end of the history", () => {
    expect(transcriptRevealScrollTop(geometry({ top: 5_000, bottom: 5_060 }))).toBe(2_200);
  });

  it("clears the floating header when visibleTop is provided", () => {
    const withHeader: TranscriptRevealGeometry = {
      ...geometry({ top: 90, bottom: 150 }),
      visibleTop: 140,
    };
    const top = transcriptRevealScrollTop(withHeader);
    // Row top moves down to visibleTop + gap (140 + 16 = 156).
    expect(90 - (top - 1_000)).toBe(156);

    // Tall prompt clears visibleTop + gap rather than tucking under the header.
    const tallWithHeader: TranscriptRevealGeometry = {
      ...geometry({ top: 700, bottom: 1_500 }),
      visibleTop: 140,
    };
    const tallTop = transcriptRevealScrollTop(tallWithHeader);
    expect(700 - (tallTop - 1_000)).toBe(156);
  });
});

describe("transcriptFollowsLatest", () => {
  const baseState: TranscriptFollowState = {
    userScrolled: false,
    submittedTurn: false,
  };

  it("only reveals on an explicit submittedTurn and never auto-follows streaming growth", () => {
    expect(transcriptFollowsLatest({ ...baseState, submittedTurn: true })).toBe(true);
    expect(transcriptFollowsLatest(baseState)).toBe(false);
  });

  it("never pulls a reader who scrolled away, even when submittedTurn is set", () => {
    expect(transcriptFollowsLatest({ ...baseState, userScrolled: true, submittedTurn: true })).toBe(false);
    expect(transcriptFollowsLatest({ ...baseState, userScrolled: true })).toBe(false);
  });
});

/**
 * Founder iPhone report (TestFlight 211, One tab): after returning to One or
 * unlocking the vault the thread painted at its latest message, then moved
 * about 125 pt one to three seconds later when the history refresh and late
 * rows landed. The old open pin held for 320 ms and was torn down by the next
 * `messages` change.
 */
describe("holdTranscriptAnchor", () => {
  type Layout = { scrollHeight: number; clientHeight: number };
  let observers: Array<{ callback: () => void; targets: Element[]; disconnected: boolean }> = [];

  class FakeResizeObserver {
    private readonly entry: (typeof observers)[number];
    constructor(callback: () => void) {
      this.entry = { callback, targets: [], disconnected: false };
      observers.push(this.entry);
    }
    observe(target: Element) { this.entry.targets.push(target); }
    disconnect() { this.entry.disconnected = true; }
    unobserve() {}
  }

  function transcriptWith(layout: Layout) {
    const transcript = document.createElement("div");
    transcript.appendChild(document.createElement("div"));
    document.body.appendChild(transcript);
    Object.defineProperty(transcript, "scrollHeight", { get: () => layout.scrollHeight });
    Object.defineProperty(transcript, "clientHeight", { get: () => layout.clientHeight });
    return transcript;
  }

  /** The browser delivering a layout change to every live observer. */
  function layoutChanged() {
    for (const observer of observers) if (!observer.disconnected) observer.callback();
  }

  function hold(transcript: HTMLElement, onReaderInterrupt = vi.fn()) {
    const writes: number[] = [];
    const release = holdTranscriptAnchor({
      transcript,
      target: () => transcript.scrollHeight - transcript.clientHeight,
      write: (top) => {
        writes.push(top);
        transcript.scrollTop = top;
      },
      onReaderInterrupt,
    });
    return { writes, release, onReaderInterrupt };
  }

  beforeEach(() => {
    observers = [];
    vi.stubGlobal("ResizeObserver", FakeResizeObserver);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    document.body.innerHTML = "";
  });

  it("reuses the settled header inset on Send and waits out motion before measuring a resize", () => {
    const transcript = transcriptWith({ scrollHeight: 900, clientHeight: 500 });
    const split = document.createElement("section");
    split.dataset.oneChatSplitSection = "";
    const header = document.createElement("header");
    header.className = "agent-chat-header";
    split.append(header, transcript);
    document.body.append(split);
    transcript.style.paddingTop = "140px";
    transcript.style.setProperty("--agent-chat-header-height", "64px");
    const style = vi.spyOn(window, "getComputedStyle");
    const stop = observeTranscriptRevealTopInset(transcript)!;
    try {
      expect(observers[0]?.targets).toContain(header);
      layoutChanged();
      style.mockClear();
      transcript.appendChild(document.createElement("article"));
      expect(resolveTranscriptRevealTopInset(transcript)).toBe(76);
      const finish = beginMotion();
      try {
        transcript.style.setProperty("--agent-chat-header-height", "80px");
        layoutChanged();
        expect(resolveTranscriptRevealTopInset(transcript)).toBe(76);
        expect(style).not.toHaveBeenCalled();
      } finally {
        finish();
      }
      expect(resolveTranscriptRevealTopInset(transcript)).toBe(92);
      expect(style).toHaveBeenCalledTimes(1);
    } finally {
      stop();
      style.mockRestore();
    }
    expect(observers[0]?.disconnected).toBe(true);
    transcript.style.setProperty("--agent-chat-header-height", "56px");
    expect(resolveTranscriptRevealTopInset(transcript)).toBe(68);
  });

  it("places an instant hold on its first frame while a tab slides in, and later changes after it", () => {
    const layout = { scrollHeight: 3_000, clientHeight: 800 };
    const finish = beginMotion();
    let writes: number[] = [];
    try {
      ({ writes } = hold(transcriptWith(layout)));
      expect(writes).toEqual([2_200]);
      // Rows get their real height in the same frame: still before the paint.
      layout.scrollHeight = 3_100;
      layoutChanged();
      expect(writes).toEqual([2_200, 2_300]);
      layout.scrollHeight = 3_200;
      layoutChanged();
      expect(writes).toEqual([2_200, 2_300]);
    } finally {
      finish();
    }
    expect(writes).toEqual([2_200, 2_300, 2_400]);
  });

  it("glides once on the first settled layout and yields pending corrections to the reader", () => {
    const layout = { scrollHeight: 3_000, clientHeight: 800 };
    const transcript = transcriptWith(layout);
    const target = vi.fn(() => layout.scrollHeight - layout.clientHeight);
    const write = vi.fn();
    holdTranscriptAnchor({ transcript, target, write, initial: "smooth" });
    expect(target).not.toHaveBeenCalled();
    layoutChanged();
    expect(target).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenLastCalledWith(2_200, "smooth");
    layout.scrollHeight += 125;
    layoutChanged();
    expect(write).toHaveBeenLastCalledWith(2_325, "instant");
    const finish = beginMotion();
    try {
      layoutChanged();
      transcript.dispatchEvent(new Event("touchstart"));
    } finally {
      finish();
    }
    expect(target).toHaveBeenCalledTimes(2);
    vi.stubGlobal("ResizeObserver", undefined);
    const release = holdTranscriptAnchor({ transcript, target, write, initial: "auto" });
    expect(write).toHaveBeenLastCalledWith(2_325, "auto");
    release();
  });

  it("keeps the latest message settled while late rows land seconds after the open", () => {
    const layout = { scrollHeight: 3_000, clientHeight: 800 };
    const transcript = transcriptWith(layout);
    const { writes } = hold(transcript);
    // The first frame already sits at the latest message.
    expect(transcript.scrollTop).toBe(2_200);
    // It observes the scroller and its content column.
    expect(observers[0]!.targets).toEqual([transcript, transcript.firstElementChild]);

    // The history refresh lands 1 to 3 s later and adds 125 px of rows.
    layout.scrollHeight += 125;
    layoutChanged();
    expect(transcript.scrollTop).toBe(2_325);
    // Negative control: without a live hold the measured defect returns,
    // the end sits 125 px below the fold.
    expect(layout.scrollHeight - layout.clientHeight - 2_200).toBe(125);
    expect(writes).toEqual([2_200, 2_325]);
  });

  it("yields to the reader's first touch and never pulls them back", () => {
    const layout = { scrollHeight: 3_000, clientHeight: 800 };
    const transcript = transcriptWith(layout);
    const { onReaderInterrupt } = hold(transcript);
    transcript.dispatchEvent(new Event("touchstart"));
    expect(onReaderInterrupt).toHaveBeenCalledTimes(1);
    transcript.scrollTop = 1_400;
    layout.scrollHeight += 400;
    layoutChanged();
    expect(transcript.scrollTop).toBe(1_400);
  });

  it("does nothing while the tab is hidden, and stops on release", () => {
    const layout = { scrollHeight: 3_000, clientHeight: 0 };
    const transcript = transcriptWith(layout);
    transcript.scrollTop = 900;
    const { writes, release } = hold(transcript);
    // A hidden tab has no layout box: writing would lose the reader's place.
    expect(writes).toEqual([]);
    layout.clientHeight = 800;
    layoutChanged();
    expect(transcript.scrollTop).toBe(2_200);
    release();
    layout.scrollHeight += 300;
    layoutChanged();
    expect(transcript.scrollTop).toBe(2_200);
    expect(observers[0]!.disconnected).toBe(true);
  });
});

/**
 * Founder iPhone report: a finished answer ended behind the composer with the
 * "Jump to latest" pill over its last line. Streaming never moves the thread;
 * the settled turn is revealed once.
 */
describe("advanceTurnSettleReveal", () => {
  const run = (phase: TurnSettleRevealPhase, live: boolean[]) =>
    live.reduce<{ phase: TurnSettleRevealPhase; reveals: number }>((state, turnLive) => {
      const step = advanceTurnSettleReveal(state.phase, turnLive);
      return { phase: step.phase, reveals: state.reveals + Number(step.reveal) };
    }, { phase, reveals: 0 });

  it("reveals a sent turn exactly once, when it settles", () => {
    expect(run("armed", [false, true, true, true, false])).toEqual({ phase: "idle", reveals: 1 });
    expect(run("armed", [true, false, false])).toEqual({ phase: "idle", reveals: 1 });
  });

  it("never reveals while streaming, before the turn starts, or without a send", () => {
    expect(run("armed", [true, true])).toEqual({ phase: "live", reveals: 0 });
    // A refused send never went live: nothing to reveal.
    expect(run("armed", [false, false])).toEqual({ phase: "armed", reveals: 0 });
    // A turn the person did not send (a reattached run) settles untouched.
    expect(run("idle", [true, false])).toEqual({ phase: "idle", reveals: 0 });
  });
});

/**
 * Founder iPhone report: after Send the thread stayed mid-history about
 * 2.5 s before the person's own message appeared, because the bubble was
 * first written by the turn runner after the queue's readiness waits.
 */
describe("sendsAsNextTurn", () => {
  const typed: QueuedAgentPrompt = {
    id: "p1", text: "What is on today?", createdAtMs: 1_000, joinable: true, placement: "waiting",
  };
  const idle = { prompt: typed, turnLive: false, agentWaking: false, queuedAhead: 0 };

  it("shows plain typed text as sent from the tap when it goes out next", () => {
    expect(sendsAsNextTurn(idle)).toBe(true);
  });

  it("keeps the queued stack for anything that waits or carries its own authority", () => {
    expect(sendsAsNextTurn({ ...idle, turnLive: true })).toBe(false);
    expect(sendsAsNextTurn({ ...idle, agentWaking: true })).toBe(false);
    expect(sendsAsNextTurn({ ...idle, queuedAhead: 1 })).toBe(false);
    expect(sendsAsNextTurn({ ...idle, prompt: { ...typed, joinable: false } })).toBe(false);
    expect(sendsAsNextTurn({ ...idle, prompt: { ...typed, driveSearchSelection: { jobId: "j", position: 0 } } })).toBe(false);
  });
});

describe("findLatestUserTurn and findPendingAssistantTurn", () => {
  it("measures topInsetPx into visibleTop and clamps negative values to viewportTop", () => {
    const transcript = document.createElement("div");
    const row = document.createElement("div");
    const rect = (top: number, bottom: number) => ({ top, bottom, height: bottom - top } as DOMRect);
    vi.spyOn(transcript, "getBoundingClientRect").mockReturnValue(rect(40, 840));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(120, 180));

    expect(measureTranscriptReveal(transcript, row, null).visibleTop).toBe(40);
    expect(measureTranscriptReveal(transcript, row, null, 140).visibleTop).toBe(180);
    expect(measureTranscriptReveal(transcript, row, null, -25).visibleTop).toBe(40);
  });

  it("targets the newest user turn in the transcript", () => {
    const transcript = document.createElement("div");
    expect(findLatestUserTurn(transcript)).toBeNull();
    transcript.innerHTML = `
      <div data-message-role="user" id="u1"></div>
      <div data-message-role="assistant" data-message-status="done" id="a1"></div>
      <div data-message-role="user" id="u2"></div>
      <div data-message-role="assistant" data-message-status="streaming" id="a2"></div>`;
    expect(findLatestUserTurn(transcript)?.id).toBe("u2");
  });

  it("reveals above the visible dock even when its form is hidden, clamping to the transcript", () => {
    const transcript = document.createElement("div");
    const row = document.createElement("div");
    const dock = document.createElement("div");
    const hiddenForm = document.createElement("div");
    const rect = (top: number, bottom: number) => ({ top, bottom, height: bottom - top } as DOMRect);
    vi.spyOn(transcript, "getBoundingClientRect").mockReturnValue(rect(100, 800));
    vi.spyOn(row, "getBoundingClientRect").mockReturnValue(rect(620, 680));
    vi.spyOn(hiddenForm, "getBoundingClientRect").mockReturnValue(rect(0, 0));
    const bounds = vi.spyOn(dock, "getBoundingClientRect").mockReturnValue(rect(500, 800));
    expect(measureTranscriptReveal(transcript, row, dock).visibleBottom).toBe(500);
    // Negative control: the old hidden-form measurement misses the voice panel.
    expect(measureTranscriptReveal(transcript, row, hiddenForm).visibleBottom).toBe(800);
    // UIKit can move at equal height while the retained DOM seat stays put.
    const nativeFrame = { getBoundingClientRect: () => rect(440, 492) };
    expect(measureTranscriptReveal(transcript, row, nativeFrame).visibleBottom).toBe(440);
    expect(measureTranscriptReveal(transcript, row, dock).visibleBottom).toBe(500);
    bounds.mockReturnValue(rect(50, 800));
    expect(measureTranscriptReveal(transcript, row, dock).visibleBottom).toBe(100);
  });
  it("targets the newest assistant row that is still streaming", () => {
    const transcript = document.createElement("div");
    transcript.innerHTML = `
      <div data-message-role="user" data-message-status="done" id="prompt"></div>
      <div data-message-role="assistant" data-message-status="done" id="older"></div>
      <div data-message-role="user" id="long-prompt"></div>
      <div data-message-role="assistant" data-message-status="streaming" id="pending"></div>`;
    expect(findPendingAssistantTurn(transcript)?.id).toBe("pending");

    transcript.querySelector("#pending")!.setAttribute("data-message-status", "done");
    expect(findPendingAssistantTurn(transcript)).toBeNull();
  });
});

describe("chat workspace send path", () => {
  const source = readFileSync(
    join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
    "utf8",
  );

  it("marks the submitted turn for Enter and for the Send button alike", () => {
    // The Send button calls submitComposerText directly; the marking used to
    // live only in the form's submit handler, so a click never scrolled.
    const submit = source.slice(
      source.indexOf("const submitComposerText = async"),
      source.indexOf("const handleSubmit = async"),
    );
    expect(submit).toContain("scrollToSubmittedTurnRef.current = true;");
    const handler = source.slice(
      source.indexOf("const handleSubmit = async"),
      source.indexOf("const handleComposerPaste = "),
    );
    expect(handler).not.toContain("scrollToSubmittedTurnRef");
  });

  it("uses one-shot user-owned send reveal with header clearance and removes streaming hijackers", () => {
    expect(source).toContain("if (!scrollToSubmittedTurnRef.current) return;");
    expect(source).toContain("computeSendRevealScrollTop(transcript, messagesEnd, overlay, topInsetPx)");
    expect(source).toContain("const shouldReveal = transcriptFollowsLatest({");
    expect(source).not.toMatch(/messagesEnd\.scrollIntoView\(/);
    expect(source).not.toContain("oneScrollTopRef.current <= 2 || distanceFromBottom <= 48");
    // No 1500ms streaming anchor-hold ResizeObserver or unconditional composer bottom snap.
    expect(source).not.toContain("performance.now() + 1500");
    expect(source).not.toContain("else if (atEnd && !transcriptUserScrollRef.current)");
    // Initial bottom pin starts disarmed and pins each restored conversation once.
    expect(source).toContain("const initialBottomPinPendingRef = useRef(false);");
    expect(source).toContain("const lastInitialPinnedConversationIdRef = useRef<string | null>(null);");
  });

  it("uses the composer-aware transcript end before counting messages below and skips programmatic glides", () => {
    expect(source).toContain("if (transcriptProgrammaticScrollRef.current) return;");
    expect(source).toContain("measureTranscriptReveal(transcript, end, overlay)");
    expect(source).toContain("if (endTargetTop <= transcript.scrollTop + 4)");
    expect(source).toContain("const [isAwayFromBottom, setIsAwayFromBottom] = useState(false);");
    expect(source).toContain('"Jump to latest"');
  });

  it("holds the open pin until the reader takes over, and reveals the settled turn once", () => {
    // The 320 ms timed hold, torn down by the next messages change, is gone.
    expect(source).not.toContain("initialBottomPinHoldUntilRef");
    expect(source).toContain("anchorTranscript(() => element.scrollHeight - element.clientHeight);");
    // A returning tab re-applies the held anchor before its first paint.
    expect(source).toContain("if (target && !transcriptAnchorReleaseRef.current && !transcriptPlaceHeldRef.current) {");
    expect(source).toContain('turnSettleRevealPhaseRef.current = "armed";');
    expect(source).toContain("advanceTurnSettleReveal(turnSettleRevealPhaseRef.current, transcriptTurnLive)");
  });

  it("shows the sent bubble from the tap and lands the stored turn under the same id", () => {
    expect(source).toContain("const latestMessageId = transcriptMessages[transcriptMessages.length - 1]?.id ?? null;");
    expect(source).toContain("if (sendsAsNextTurn({");
    expect(source).toContain("outgoingPromptId: current.outgoing ? current.id : undefined,");
    expect(source).toContain(
      "id: options.outgoingPromptId ? outgoingPromptMessageId(options.outgoingPromptId) : `msg-${turnId}-user`,",
    );
    expect(source).toContain("prompts={queuedStackPrompts}");
  });
});

describe("unseen transcript messages", () => {
  it("clears reached messages without counting them again when scrolling back", () => {
    const seen = new Set<string>();
    const rows = [1, 2, 3].map(id => ({ id: String(id), top: (id - 1) * 100, bottom: id * 100 }));
    expect(countUnseenTranscriptMessages(rows, -50, seen)).toBe(3);
    expect(countUnseenTranscriptMessages(rows, 201, seen)).toBe(1);
    expect(countUnseenTranscriptMessages(rows, 300, seen)).toBe(0);
    expect(countUnseenTranscriptMessages(rows, 50, seen)).toBe(0);
    // Negative control: the old geometry-only counter reintroduces seen rows.
    expect(rows.filter(row => row.bottom > 54)).toHaveLength(3);
    expect(countUnseenTranscriptMessages([...rows, { id: "new", top: 300, bottom: 400 }], 50, seen)).toBe(1);
  });
  it("does not count a seen streaming row again when its content grows", () => {
    const seen = new Set<string>();
    expect(countUnseenTranscriptMessages([{ id: "reply", top: 150, bottom: 200 }], 200, seen)).toBe(0);
    expect(countUnseenTranscriptMessages([{ id: "reply", top: 150, bottom: 500 }], 200, seen)).toBe(0);
    expect(countUnseenTranscriptMessages([{ id: "other", top: 250, bottom: 500 }], 200, new Set())).toBe(1);
  });
  it("acknowledges a tall message when visible, but not one covered by the composer", () => {
    const seen = new Set<string>();
    expect(countUnseenTranscriptMessages([
      { id: "tall", top: 100, bottom: 900 },
      { id: "covered", top: 640, bottom: 700 },
    ], 640, seen)).toBe(1);
    expect(seen.has("tall")).toBe(true);
    expect(seen.has("covered")).toBe(false);
  });
  it("preserves a draft's first ID but isolates other conversations and owner sessions", () => {
    const draft = { scope: "owner:epoch-1", conversationId: null, ids: new Set(["seen"]) };
    const assigned = prepareSeenTranscriptMessages(draft, draft.scope, "chat-a");
    expect(assigned.ids).toBe(draft.ids);
    expect(prepareSeenTranscriptMessages(assigned, draft.scope, "chat-a").ids.has("seen")).toBe(true);
    expect(prepareSeenTranscriptMessages(assigned, draft.scope, "chat-b").ids.size).toBe(0);
    expect(prepareSeenTranscriptMessages(assigned, draft.scope, null).ids.size).toBe(0);
    expect(prepareSeenTranscriptMessages(assigned, "other-owner:epoch-1", "chat-a").ids.size).toBe(0);
    expect(prepareSeenTranscriptMessages(assigned, "owner:epoch-2", "chat-a").ids.size).toBe(0);
  });
  it("caps the visible count after 99", () => {
    expect([1, 3, 99, 100, 120].map(formatTranscriptMessageCount)).toEqual(["1", "3", "99", "99+", "99+"]);
  });
});

describe("resolveTranscriptRevealTopInset", () => {
  it("clears One's compacted centered face and pill rather than stopping at the compact bar height", () => {
    const split = document.createElement("section");
    split.setAttribute("data-one-chat-split-section", "true");
    const header = document.createElement("header");
    header.className = "agent-chat-header";
    header.dataset.oneCenteredHeader = "true";
    const transcript = document.createElement("div");
    split.appendChild(header);
    split.appendChild(transcript);
    document.body.appendChild(split);

    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      if (el === transcript) {
        return {
          paddingTop: "212px",
          scrollPaddingTop: "0px",
          getPropertyValue: (prop: string) => {
            if (prop === "--one-chat-top-bar-height") return "56px";
            if (prop === "--agent-chat-header-safe-top") return "64px";
            return "";
          },
        } as unknown as CSSStyleDeclaration;
      }
      if (el === header) {
        return {
          getPropertyValue: (prop: string) => {
            if (prop === "--one-header-pill-top") return "142px";
            if (prop === "--one-header-pill-lift") return "26px";
            if (prop === "--one-header-pill-height") return "40px";
            if (prop === "--one-header-pill-compact-scale") return "0.85";
            return "";
          },
        } as unknown as CSSStyleDeclaration;
      }
      return { getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    });

    try {
      // Compacted pill bottom = 142 - 26 + 40 * 0.85 = 150px -> +8px = 158px
      // (Old code used Math.min(212, 56 + 64 + 12) - 8 = 124px, hiding the prompt behind the pill.)
      expect(resolveTranscriptRevealTopInset(transcript)).toBe(158);
    } finally {
      styleSpy.mockRestore();
      split.remove();
    }
  });

  it("clears the live floating header actions cluster (model selector) and header height tokens", () => {
    const split = document.createElement("section");
    split.setAttribute("data-one-chat-split-section", "true");
    const header = document.createElement("div");
    header.className = "agent-chat-header";
    const actions = document.createElement("div");
    actions.setAttribute("data-agent-chat-header-region", "actions");
    header.appendChild(actions);
    const transcript = document.createElement("div");
    split.appendChild(header);
    split.appendChild(transcript);
    document.body.appendChild(split);

    const makeRect = (top: number, bottom: number): DOMRect =>
      ({
        top,
        bottom,
        left: 0,
        right: 390,
        width: 390,
        height: bottom - top,
        x: 0,
        y: top,
        toJSON: () => ({}),
      }) as DOMRect;
    vi.spyOn(transcript, "getBoundingClientRect").mockReturnValue(makeRect(0, 800));
    vi.spyOn(actions, "getBoundingClientRect").mockReturnValue(makeRect(15, 76));

    const styleSpy = vi.spyOn(window, "getComputedStyle").mockImplementation((el: Element) => {
      if (el === transcript) {
        return {
          paddingTop: "83px",
          scrollPaddingTop: "148px",
          getPropertyValue: (prop: string) => {
            if (prop === "--one-chat-top-bar-height") return "63px";
            if (prop === "--agent-chat-header-height") return "67px";
            if (prop === "--agent-chat-header-safe-top") return "0px";
            return "";
          },
        } as unknown as CSSStyleDeclaration;
      }
      return { getPropertyValue: () => "" } as unknown as CSSStyleDeclaration;
    });

    try {
      // Live actions (model selector) bottom is 76px -> +12px clearance = 88px,
      // which is NOT clamped down to the tighter 83px paddingTop fallback.
      expect(resolveTranscriptRevealTopInset(transcript)).toBe(88);
    } finally {
      styleSpy.mockRestore();
      split.remove();
    }
  });

  it("reserves desktop scroll-padding-top, column breathing room, and table scroll-margin-top below floating chrome", async () => {
    const { CHAT_COLUMN_CLASSNAME, CHAT_TRANSCRIPT_CLASSNAME } = await import(
      "@/components/agent/chat-message-styles"
    );
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain(
      "scroll-pt-[calc(148px+var(--agent-chat-header-safe-top,0px))]",
    );
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain(
      "md:scroll-pt-[max(calc(196px_+_var(--agent-chat-header-safe-top,0px)),calc(var(--agent-chat-header-height,67px)_+_1.5rem),calc(var(--top-shell-live-height,0px)_+_1rem))]",
    );
    expect(CHAT_COLUMN_CLASSNAME).toContain("pt-2 md:pt-3");

    const markdownSource = readFileSync(
      join(process.cwd(), "components/agent/agent-markdown.tsx"),
      "utf8",
    );
    expect(markdownSource).toContain("data-agent-table-scroll");
    expect(markdownSource).toContain(
      "scroll-mt-[max(calc(var(--one-chat-top-bar-height,56px)_+_var(--agent-chat-header-safe-top,0px)_+_1.5rem),calc(var(--agent-chat-header-height,67px)_+_1.5rem))]",
    );

    const workspaceSource = readFileSync(
      join(process.cwd(), "components/agent/agent-chat-workspace.tsx"),
      "utf8",
    );
    const revealStart = workspaceSource.indexOf("const revealInTranscript = useCallback(");
    expect(revealStart).toBeGreaterThan(0);
    const revealBlock = workspaceSource.slice(revealStart, revealStart + 900);
    expect(revealBlock).toContain("resolveTranscriptRevealTopInset(transcript)");
    expect(revealBlock).not.toContain("Math.min(rawTopInset, compactTopInset) - 8");
  });
});

describe("computeSettledTurnRevealScrollTop and multi-control latestResponseControlsReached", () => {
  const rect = (top: number, bottom: number): DOMRect =>
    ({
      x: 0,
      y: top,
      top,
      bottom,
      left: 0,
      right: 390,
      width: 390,
      height: bottom - top,
      toJSON: () => ({}),
    }) as DOMRect;

  it("reveals a tall interactive proposal card's bottom CTA row cleanly above the bottom occluder without clamping to maxSafeTop", () => {
    const transcript = document.createElement("div");
    Object.defineProperty(transcript, "scrollTop", { value: 1_000, writable: true });
    Object.defineProperty(transcript, "scrollHeight", { value: 3_000 });
    Object.defineProperty(transcript, "clientHeight", { value: 844 });
    transcript.getBoundingClientRect = vi.fn(() => rect(0, 844));

    // User turn sits near the top below the 158px header inset; tall proposal card extends below composer/pill.
    const userRow = document.createElement("div");
    userRow.setAttribute("data-message-role", "user");
    userRow.getBoundingClientRect = () => rect(174, 230);

    const cardCta = document.createElement("div");
    cardCta.setAttribute("data-chat-latest-controls", "true");
    cardCta.getBoundingClientRect = () => rect(700, 748);

    const messagesEnd = document.createElement("div");
    messagesEnd.getBoundingClientRect = () => rect(768, 768);

    transcript.append(userRow, cardCta, messagesEnd);
    const dock = document.createElement("div");
    dock.getBoundingClientRect = vi.fn(() => rect(700, 844));
    const occluder = transcriptBottomOccluder(() => dock); // visibleBottom = 650

    // Negative control: send reveal clamps to maxSafeTop (1000), leaving CTA row under the pill (700..748 > 650).
    const sendTop = computeSendRevealScrollTop(transcript, messagesEnd, occluder, 158);
    expect(sendTop).toBe(1_000);
    expect.soft(transcript.getBoundingClientRect).toHaveBeenCalledTimes(1);
    expect.soft(dock.getBoundingClientRect).toHaveBeenCalledTimes(1);

    // Settled turn reveal scrolls down so CTA row and card end sit cleanly above visibleBottom - 16 (634).
    const settledTop = computeSettledTurnRevealScrollTop(transcript, messagesEnd, occluder, 158);
    expect(settledTop).toBe(1_134);
    expect.soft(transcript.getBoundingClientRect).toHaveBeenCalledTimes(2);
    expect.soft(dock.getBoundingClientRect).toHaveBeenCalledTimes(2);
    const ctaBottomAfter = 748 - (settledTop - 1_000);
    expect(ctaBottomAfter).toBeLessThanOrEqual(634);
  });

  it("preserves maxSafeTop clamping for long plain-text answers with no active interactive controls", () => {
    const transcript = document.createElement("div");
    Object.defineProperty(transcript, "scrollTop", { value: 1_000, writable: true });
    Object.defineProperty(transcript, "scrollHeight", { value: 3_000 });
    Object.defineProperty(transcript, "clientHeight", { value: 844 });
    transcript.getBoundingClientRect = () => rect(0, 844);

    const userRow = document.createElement("div");
    userRow.setAttribute("data-message-role", "user");
    userRow.getBoundingClientRect = () => rect(174, 230);

    const messagesEnd = document.createElement("div");
    messagesEnd.getBoundingClientRect = () => rect(1_100, 1_100);

    transcript.append(userRow, messagesEnd);
    const dock = document.createElement("div");
    dock.getBoundingClientRect = () => rect(700, 844);
    const occluder = transcriptBottomOccluder(() => dock);

    expect(computeSettledTurnRevealScrollTop(transcript, messagesEnd, occluder, 158)).toBe(
      computeSendRevealScrollTop(transcript, messagesEnd, occluder, 158),
    );
  });

  it("checks the last visible controls row when older controls exist earlier in the transcript", () => {
    const transcript = document.createElement("div");
    transcript.getBoundingClientRect = () => rect(0, 844);

    const oldControls = document.createElement("div");
    oldControls.setAttribute("data-chat-latest-controls", "true");
    oldControls.getBoundingClientRect = () => rect(120, 164);

    const newestControls = document.createElement("div");
    newestControls.setAttribute("data-chat-latest-controls", "true");
    newestControls.getBoundingClientRect = () => rect(720, 764);

    transcript.append(oldControls, newestControls);
    const dock = document.createElement("div");
    dock.getBoundingClientRect = () => rect(700, 844);
    const occluder = transcriptBottomOccluder(() => dock); // visibleBottom = 650

    // Newest controls are still covered (top 720 >= 650), so not reached yet.
    expect(latestResponseControlsReached(transcript, occluder)).toBe(false);

    // Once scrolled into view above the pill slot (top 580 < 650), reached is true.
    newestControls.getBoundingClientRect = () => rect(580, 624);
    expect(latestResponseControlsReached(transcript, occluder)).toBe(true);
  });
});
