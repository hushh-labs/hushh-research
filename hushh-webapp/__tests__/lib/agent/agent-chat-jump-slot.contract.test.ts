import fs from "node:fs";
import path from "node:path";

import { describe, expect, it } from "vitest";

import { CHAT_COLUMN_CLASSNAME, CHAT_JUMP_CLASSNAME, CHAT_TRANSCRIPT_CLASSNAME } from "@/components/agent/chat-message-styles";
import {
  LATEST_RESPONSE_CONTROLS_SELECTOR,
  TRANSCRIPT_JUMP_SLOT_PX,
  TRANSCRIPT_REVEAL_GAP_PX,
  latestResponseControlsReached,
  measureTranscriptReveal,
  transcriptBottomOccluder,
  transcriptRevealScrollTop,
} from "@/lib/agent/agent-chat-transcript-scroll";

/**
 * QA (13 Dec, repeated 18 Dec, IMG_0260/0261, R207-05): on a 390 pt iPhone the
 * "Jump to latest" pill and the composer covered the choice chips at the end
 * of One's latest answer. The pill floats in a slot above the dock, but the
 * transcript's reserved bottom band and every reveal measured only the dock,
 * and the native dock occlusion path reserved no slot at all.
 *
 * Geometry for the reveal cases: a 390 x 844 viewport whose transcript spans
 * y 0..844, scrolled to 1000 of a 3000 px thread, with the dock (composer plus
 * navigation) covering y 700..844. The pill then sits at y 650..686.
 */
const root = process.cwd();
const read = (relative: string) => fs.readFileSync(path.join(root, relative), "utf8");
const REM_PX = 16;

type Rect = { top: number; bottom: number; left?: number; right?: number };

function rectOf({ top, bottom, left = 0, right = 390 }: Rect): DOMRect {
  return {
    x: left, y: top, top, bottom, left, right,
    width: right - left, height: bottom - top, toJSON: () => ({}),
  } as DOMRect;
}

function element(rect: Rect): HTMLElement {
  const node = document.createElement("div");
  node.getBoundingClientRect = () => rectOf(rect);
  return node;
}

function transcriptWith(rect: Rect = { top: 0, bottom: 844 }): HTMLElement {
  const transcript = element(rect);
  Object.defineProperty(transcript, "scrollTop", { value: 1_000, writable: true });
  Object.defineProperty(transcript, "scrollHeight", { value: 3_000 });
  Object.defineProperty(transcript, "clientHeight", { value: rect.bottom - rect.top });
  return transcript;
}

const DOCK = { top: 700, bottom: 844 };
const PILL = { top: DOCK.top - TRANSCRIPT_JUMP_SLOT_PX, bottom: DOCK.top - 14 };

function rootToken(css: string, name: string): string {
  const rootBlock = css.slice(css.indexOf(":root {"));
  const match = rootBlock.match(new RegExp(`${name}:\\s*([^;]+);`));
  if (!match) throw new Error(`${name} is not declared on :root`);
  return match[1].trim();
}

describe("Jump to latest slot: one shared geometry token", () => {
  it("declares the pill height and lift once on :root, and the TS slot equals their sum", () => {
    const css = read("app/globals.css");
    const height = rootToken(css, "--agent-chat-jump-height");
    const gap = rootToken(css, "--agent-chat-jump-gap");
    expect(height).toBe("2.25rem");
    expect(gap).toBe("0.875rem");
    expect(rootToken(css, "--agent-chat-jump-slot")).toBe(
      "calc(var(--agent-chat-jump-height) + var(--agent-chat-jump-gap))",
    );
    expect((Number.parseFloat(height) + Number.parseFloat(gap)) * REM_PX).toBe(TRANSCRIPT_JUMP_SLOT_PX);
  });

  it("sizes and lifts the pill from those tokens on every surface, never a literal", () => {
    expect(CHAT_JUMP_CLASSNAME).toContain("h-[var(--agent-chat-jump-height)]");
    expect(CHAT_JUMP_CLASSNAME).not.toMatch(/(^|\s)h-9(\s|$)/);
    const workspace = read("components/agent/agent-chat-workspace.tsx");
    const puppy = read("components/agent/private-puppy-inference-panel.tsx");
    const wrappers = [...workspace.matchAll(/<div className="one-card-swap-enter pointer-events-none[^"]*"/g)].map((m) => m[0]);
    expect(wrappers).toHaveLength(2);
    for (const wrapper of wrappers) {
      expect(wrapper).toContain("mb-[var(--agent-chat-jump-gap)]");
      expect(wrapper).not.toContain("mb-3.5");
    }
    expect(puppy).toContain("bottom-full z-20 mx-auto mb-[var(--agent-chat-jump-gap)]");
  });
});

describe("transcript bottom inset: one canonical reserve for dock plus pill", () => {
  const inset = CHAT_TRANSCRIPT_CLASSNAME.match(/\[--agent-chat-transcript-bottom-inset:([^\s]+)\]/)?.[1] ?? "";

  it("pads and scroll-pads the transcript by the same declared inset", () => {
    expect(inset).not.toBe("");
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain("pb-[var(--agent-chat-transcript-bottom-inset)]");
    expect(CHAT_TRANSCRIPT_CLASSNAME).toContain("scroll-pb-[var(--agent-chat-transcript-bottom-inset)]");
    // Declared on the transcript itself, where the stage's measured stack
    // height and native occlusion inherit; a :root declaration would freeze
    // them at their fallbacks.
    expect(read("app/globals.css")).not.toContain("--agent-chat-transcript-bottom-inset:");
  });

  it("ends the dock variables below the scrollport, before the message rows", () => {
    for (const name of [
      "agent-chat-composer-stack-height", "agent-chat-native-occlusion", "agent-chat-transcript-bottom-inset",
    ]) {
      expect(CHAT_COLUMN_CLASSNAME).toContain(`[--${name}:initial]`);
      expect(CHAT_TRANSCRIPT_CLASSNAME).not.toContain(`[--${name}:initial]`);
    }
  });

  it("adds the pill slot outside the native-occlusion max, so the native dock reserves it too", () => {
    // Regression shape: max(occlusion, calc(composer + ... + 5.5rem)) let a
    // native dock occlusion win with no room for the pill.
    expect(inset.startsWith("calc(max(var(--agent-chat-native-occlusion,0px),")).toBe(true);
    const occlusionMax = inset.slice("calc(".length, inset.indexOf(")_+_var(--agent-chat-jump-slot)") + 1);
    expect(occlusionMax).not.toContain("--agent-chat-jump-slot");
    expect(inset).toMatch(/\)_\+_var\(--agent-chat-jump-slot\)_\+_2\.5rem\)$/);
    // The bar's measured height counts once. A minimum on top of it would leave
    // an empty band under the last message.
    expect(inset).toContain("_+_var(--agent-chat-composer-stack-height,4.5rem))");
    expect(inset).toContain("var(--agent-chat-composer-bottom,5rem)");
  });

  it("leaves the reveal band, the pill and a reading gap clear above the dock at the end of the thread", () => {
    // Above the dock the inset reserves slot + 2.5rem; a reveal needs slot + gap.
    const reservedAboveDock = TRANSCRIPT_JUMP_SLOT_PX + 2.5 * REM_PX;
    expect(reservedAboveDock).toBeGreaterThanOrEqual(TRANSCRIPT_JUMP_SLOT_PX + TRANSCRIPT_REVEAL_GAP_PX);
  });
});

describe("transcriptBottomOccluder", () => {
  it("extends the dock upward by the pill slot and keeps its bottom edge", () => {
    const occluder = transcriptBottomOccluder(() => element(DOCK));
    const rect = occluder.getBoundingClientRect();
    expect(rect.top).toBe(PILL.top);
    expect(rect.bottom).toBe(DOCK.bottom);
    expect(rect.height).toBe(DOCK.bottom - PILL.top);
  });

  it("reports an empty rectangle for a missing or collapsed dock, so reveals use the transcript edge", () => {
    expect(transcriptBottomOccluder(() => null).getBoundingClientRect().height).toBe(0);
    expect(transcriptBottomOccluder(() => element({ top: 844, bottom: 844 })).getBoundingClientRect().height).toBe(0);
    const geometry = measureTranscriptReveal(transcriptWith(), element({ top: 10, bottom: 20 }), transcriptBottomOccluder(() => null));
    expect(geometry.visibleBottom).toBe(844);
  });

  it("lands a revealed row (the choice chips) above the pill, not merely above the composer", () => {
    const chips = { top: 900, bottom: 1_076 };
    const transcript = transcriptWith();
    const top = transcriptRevealScrollTop(
      measureTranscriptReveal(transcript, element(chips), transcriptBottomOccluder(() => element(DOCK))),
    );
    const chipsBottomAfter = chips.bottom - (top - 1_000);
    expect(chipsBottomAfter).toBe(PILL.top - TRANSCRIPT_REVEAL_GAP_PX);
    expect(chipsBottomAfter).toBeLessThanOrEqual(PILL.top);

    // Negative control: the dock alone lands the chips 16 px above the
    // composer, inside the pill's 650..686 band.
    const dockOnlyTop = transcriptRevealScrollTop(measureTranscriptReveal(transcript, element(chips), element(DOCK)));
    const dockOnlyBottom = chips.bottom - (dockOnlyTop - 1_000);
    expect(dockOnlyBottom).toBeGreaterThan(PILL.top);
    expect(dockOnlyBottom).toBeLessThan(PILL.bottom);
  });
});

describe("latestResponseControlsReached", () => {
  function transcriptWithControls(controls: Rect | null): HTMLElement {
    const transcript = transcriptWith();
    if (controls) {
      const node = element(controls);
      node.setAttribute("data-chat-latest-controls", "true");
      transcript.appendChild(node);
    }
    return transcript;
  }
  const occluder = transcriptBottomOccluder(() => element(DOCK));

  it("is reached once the latest answer's choices rise above the pill", () => {
    expect(latestResponseControlsReached(transcriptWithControls({ top: 600, bottom: 776 }), occluder)).toBe(true);
  });

  it("is not reached while the choices are still under the pill or the composer", () => {
    expect(latestResponseControlsReached(transcriptWithControls({ top: 660, bottom: 836 }), occluder)).toBe(false);
    expect(latestResponseControlsReached(transcriptWithControls({ top: 900, bottom: 1_076 }), occluder)).toBe(false);
  });

  it("never hides the pill for a thread with no choices on its latest answer", () => {
    expect(latestResponseControlsReached(transcriptWithControls(null), occluder)).toBe(false);
  });

  it("is the marker the follow-up chips carry, and the workspace hides the pill on it", () => {
    expect(LATEST_RESPONSE_CONTROLS_SELECTOR).toBe('[data-chat-latest-controls="true"]');
    const suggestions = read("components/agent/agent-follow-up-suggestions.tsx");
    expect(suggestions).toContain('data-chat-latest-controls={latestControls ? "true" : undefined}');
    expect(suggestions).toMatch(/testId="agent-follow-up-suggestions"\s+latestControls/);
    const workspace = read("components/agent/agent-chat-workspace.tsx");
    expect(workspace).toMatch(/if \(latestResponseControlsReached\(transcript, overlay\)\) \{[\s\S]{0,400}setIsAwayFromBottom\(\(current\) => \(current \? false : current\)\);\s*return;/);
    // Every transcript reveal and "in view" check measures the one occluder.
    expect(workspace).not.toContain("isCanonicalChatRoute ? agentDockOccluder : composerStackRef.current,");
    expect(workspace).not.toMatch(/const overlay = isCanonicalChatRoute \? agentDockOccluder/);
    expect(workspace).not.toContain("measureTranscriptReveal(transcript, end, agentDockOccluder)");
  });
});
