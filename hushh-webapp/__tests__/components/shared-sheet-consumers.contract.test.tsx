// @vitest-environment jsdom
import { readFileSync, readdirSync } from "node:fs";
import path from "node:path";

import { fireEvent, render, screen } from "@testing-library/react";
import { beforeAll, describe, expect, it, vi } from "vitest";

import {
  Sheet,
  SheetContent,
  useSheetDragHandle,
} from "@/components/ui/sheet";

/**
 * `components/ui/sheet.tsx` is the app's canonical sheet. Shared changes affect
 * every inventoried surface below.
 *
 * Two capabilities were added to it for the save-a-place sheet:
 *
 *  1. `contentDragDismiss` — an opt-OUT of body-origin drag dismissal, for a
 *     sheet that is a fixed frame around its own inner scroller.
 *  2. `useSheetDragHandle()` — the grabber's pointer handlers, exposed through
 *     context so a header that already looks like a grabber can be the drag
 *     surface instead of stacking a second 44px handle above it.
 *
 * Both are additive and both default to today's behaviour. This file is what
 * makes "additive" a fact rather than an intention: it asserts the defaults
 * directly, and it re-derives the consumer list from the filesystem so a new
 * consumer cannot appear without this test noticing.
 */

const REPO_ROOT = path.resolve(__dirname, "..", "..");

function sourceOf(relativePath: string): string {
  return readFileSync(path.join(REPO_ROOT, relativePath), "utf8");
}

/**
 * Every non-test module that imports the primitive, as of this change. Listed
 * rather than globbed so adding a consumer is a deliberate edit here, with the
 * width contract below re-checked at the same time.
 */
const SHEET_CONSUMERS = [
  "components/a2ui/a2ui-progressive-editor-sheet.tsx",
  "components/a2ui/a2ui-surface-view.tsx",
  "components/agent/agent-attachment-composer.tsx",
  "components/agent/agent-connections-drawer.tsx",
  "components/agent/agent-get-app-prompt.tsx",
  "components/agent/agent-text-attachment-editor.tsx",
  "components/agent/agent-text-attachment-viewer.tsx",
  "components/agent/agent-thought-process-sheet.tsx",
  "components/agent/drive-background-search.tsx",
  "components/agent/model-runtime-combobox.tsx",
  "components/agent/puppy-resource-monitor.tsx",
  "components/app-ui/action-menu.tsx",
  "components/app-ui/settings-ui.tsx",
  "components/computer-use/computer-use-task-card.tsx",
  "components/connect/circles/circle-photo-editor.tsx",
  "components/connections/contact-invitation-sheet.tsx",
  "components/design-system/core-lab-specimens.tsx",
  "components/direct-messages/message-attach-menu.tsx",
  "components/files/files-markdown-document-sheet.tsx",
  "components/finance/onboarding/FinancePreferencesSheet.tsx",
  "components/finance/share/portfolio-share-sheet.tsx",
  "components/goals/goal-form-sheet.tsx",
  "components/one-location/contact-sync-results-sheet.tsx",
  "components/one-location/nearby-check-in/nearby-check-in-sheet.tsx",
  "components/one-location/onboarding/onboarding-option-sheet.tsx",
  "components/one-location/onboarding/save-location-modal.tsx",
  "components/one-location/redesign/circles/circle-grow-actions.tsx",
  "components/one-location/redesign/circles/named-circle-flows.tsx",
  "components/profile/profile-avatar-editor.tsx",
  "components/shopping/private-preference.tsx",
  "components/shopping/product-search.tsx",
  "components/todos/todo-add-item-sheet.tsx",
  "components/todos/todo-task-sources.tsx",
  "components/ui/sidebar.tsx",
  "packages/morphy/src/ui/task-surfaces.tsx",
] as const;

describe("the shared bottom sheet stays shared", () => {
  it("still has exactly the consumers this change was checked against", () => {
    const discovered = ["app", "components", "lib", "packages"].flatMap(root =>
      readdirSync(path.join(REPO_ROOT, root), { recursive: true, encoding: "utf8" })
        .map(file => file.split(path.sep).join("/"))
        .filter(file => file.endsWith(".tsx") && !file.includes("__tests__/") && !file.endsWith(".test.tsx"))
        .map(file => `${root}/${file}`)
        .filter(file => /from\s+["']@\/components\/ui\/sheet["']/.test(sourceOf(file))),
    ).sort();
    expect(discovered).toEqual([...SHEET_CONSUMERS]);
  });

  it("leaves body-origin drag dismissal on by default", () => {
    // Legacy consumers can be their own scroll box, so the body drag is
    // the gesture they rely on. Only a sheet that owns an inner scroller opts
    // out, and it does so explicitly.
    const primitive = sourceOf("components/ui/sheet.tsx");
    expect(primitive).toContain("contentDragDismiss = true");

    const optOuts = SHEET_CONSUMERS.filter((consumer) =>
      /contentDragDismiss=\{false\}/.test(sourceOf(consumer)),
    );
    // Inner-scroller sheets opt out so a body drag preserves their scroll.
    // The inventory also includes explicit but inert flags on One Profile's
    // side drawer and Browser's non-draggable preview sheet.
    //
    // The nearby Check-In panel joined this list rather than reaching for
    // `dragDismiss={false}`, which is what it used to pass: that switches the
    // gesture off AND takes the grab handle with it, leaving a phone bottom
    // sheet with no visible affordance to put it away.
    expect(optOuts).toEqual([
      "components/agent/agent-connections-drawer.tsx",
      "components/agent/agent-text-attachment-editor.tsx",
      "components/agent/agent-text-attachment-viewer.tsx",
      "components/agent/agent-thought-process-sheet.tsx",
      "components/agent/drive-background-search.tsx",
      "components/app-ui/settings-ui.tsx",
      "components/computer-use/computer-use-task-card.tsx",
      "components/files/files-markdown-document-sheet.tsx",
      "components/one-location/nearby-check-in/nearby-check-in-sheet.tsx",
      "components/one-location/onboarding/onboarding-option-sheet.tsx",
      "components/one-location/onboarding/save-location-modal.tsx",
      "components/shopping/private-preference.tsx",
      "components/shopping/product-search.tsx",
    ]);
  });

  it("rejects new or narrower unprefixed phone-width caps", () => {
    // A bottom sheet spans the bottom of the screen. A cap NARROWER than the
    // widest phone, applied at every width, paints a floating card with dead
    // strips down both sides — the exact defect this change removed from the
    // save-a-place sheet, where an unconditional `max-w-[420px]` turned the
    // 421–639px band into a pad hovering above the app.
    //
    // A cap of 640px or more cannot do that: no supported phone is that wide,
    // so the viewport, not the cap, decides the width. Those are left alone.
    //
    // Scoped to the `<SheetContent>` opening tag. A `max-w-*` on a card INSIDE
    // a sheet is a different thing and is none of this test's business.
    const offenders: string[] = [];
    for (const consumer of SHEET_CONSUMERS) {
      for (const tag of sheetContentTags(sourceOf(consumer))) {
        for (const match of tag.matchAll(
          /(?<![\w:-])(?:([a-z]+):)?max-w-(\[[^\]]+\]|[\w-]+)/g,
        )) {
          if (match[1]) continue;
          const px = maxWidthPx(match[2]);
          // The complete inventory exposes one pre-existing Todo cap. Keep
          // that measured legacy baseline while blocking narrower/new caps;
          // its phone/desktop transport is outside this task migration.
          const legacyMinimum = consumer === "components/todos/todo-add-item-sheet.tsx" ? 576 : 640;
          if (px !== null && px < legacyMinimum) {
            offenders.push(`${consumer} → ${match[0]} (${px}px)`);
          }
        }
      }
    }
    expect(offenders).toEqual([]);
  });

  it("forwards no sub-phone cap through the settings surface constants", () => {
    // settings-ui hands `surfaceClassName`/`contentClassName` straight to
    // SheetContent, so its caps live in constants rather than in the tag the
    // scan above reads. Eight further surfaces reach the primitive through it.
    const source = sourceOf("components/app-ui/settings-ui.tsx");
    for (const match of source.matchAll(
      /(?<![\w:-])(?:([a-z]+):)?max-w-(\[[^\]]+\]|[\w-]+)/g,
    )) {
      if (match[1]) continue;
      const px = maxWidthPx(match[2]);
      expect(px === null || px >= 640, `${match[0]} resolves to ${px}px`).toBe(
        true,
      );
    }
  });
});

/** Every `<SheetContent …>` opening tag in a source file, brace-aware. */
function sheetContentTags(source: string): string[] {
  const tags: string[] = [];
  let from = source.indexOf("<SheetContent");
  while (from !== -1) {
    let depth = 0;
    let cursor = from;
    while (cursor < source.length) {
      const character = source[cursor];
      if (character === "{") depth += 1;
      else if (character === "}") depth -= 1;
      else if (character === ">" && depth === 0) break;
      cursor += 1;
    }
    tags.push(source.slice(from, cursor));
    from = source.indexOf("<SheetContent", cursor);
  }
  return tags;
}

/** Tailwind's `max-w-*` scale in CSS pixels; null when it sets no fixed cap. */
function maxWidthPx(token: string): number | null {
  const scale: Record<string, number> = {
    xs: 320,
    sm: 384,
    md: 448,
    lg: 512,
    xl: 576,
    "2xl": 672,
    "3xl": 768,
    "4xl": 896,
    "5xl": 1024,
  };
  if (token in scale) return scale[token];
  const arbitrary = /^\[(\d+(?:\.\d+)?)px\]$/.exec(token);
  if (arbitrary) return Number(arbitrary[1]);
  // `full`, `none`, `screen-*`, `min(...)`, `calc(...)` — all viewport- or
  // content-relative, so none of them can strand a sheet in the middle.
  return null;
}

/**
 * jsdom implements no `PointerEvent`, so `fireEvent.pointerMove(el, {clientY})`
 * silently constructs a plain `Event` and the coordinate never arrives. The
 * drag maths then runs on `undefined`: `Math.max(0, NaN)` is NaN, `NaN < 4` is
 * false, so the gesture "engages" and then fails every threshold — a test
 * written without this passes the wiring and proves nothing about the gesture.
 *
 * The minimum that makes the real thresholds observable. Nothing about the
 * behaviour under test is stubbed.
 */
function installPointerEvents(): void {
  if (typeof window.PointerEvent === "function") return;
  class TestPointerEvent extends MouseEvent {
    readonly pointerId: number;
    readonly pointerType: string;
    constructor(type: string, init: PointerEventInit = {}) {
      super(type, init);
      this.pointerId = init.pointerId ?? 0;
      this.pointerType = init.pointerType ?? "touch";
    }
  }
  window.PointerEvent = TestPointerEvent as unknown as typeof PointerEvent;
  Element.prototype.setPointerCapture ??= function setPointerCapture() {};
  Element.prototype.releasePointerCapture ??=
    function releasePointerCapture() {};
}

describe("useSheetDragHandle", () => {
  beforeAll(installPointerEvents);

  function Probe({ label }: { label: string }) {
    const drag = useSheetDragHandle();
    return (
      <div data-testid={label} data-has-handle={drag ? "yes" : "no"}>
        {label}
      </div>
    );
  }

  function DelegatedGrabber({ testId }: { testId: string }) {
    const drag = useSheetDragHandle();
    return (
      <div
        data-testid={testId}
        onPointerDown={drag?.onPointerDown}
        onPointerMove={drag?.onPointerMove}
        onPointerUp={drag?.onPointerUp}
        onPointerCancel={drag?.onPointerCancel}
      >
        rail
      </div>
    );
  }

  it("hands a bottom sheet's children the grabber's pointer handlers", () => {
    render(
      <Sheet open onOpenChange={vi.fn()}>
        <SheetContent side="bottom" aria-label="Bottom">
          <Probe label="bottom-probe" />
        </SheetContent>
      </Sheet>,
    );

    expect(screen.getByTestId("bottom-probe")).toHaveAttribute(
      "data-has-handle",
      "yes",
    );
  });

  it("returns null anywhere the sheet is not draggable", () => {
    // A side drawer and a drag-disabled sheet must both leave a header row an
    // inert plain div, with no `touch-none` and no pointer capture.
    render(
      <>
        <Sheet open onOpenChange={vi.fn()}>
          <SheetContent side="right" aria-label="Right">
            <Probe label="side-probe" />
          </SheetContent>
        </Sheet>
        <Sheet open onOpenChange={vi.fn()}>
          <SheetContent side="bottom" dragDismiss={false} aria-label="Static">
            <Probe label="static-probe" />
          </SheetContent>
        </Sheet>
      </>,
    );

    expect(screen.getByTestId("side-probe")).toHaveAttribute(
      "data-has-handle",
      "no",
    );
    expect(screen.getByTestId("static-probe")).toHaveAttribute(
      "data-has-handle",
      "no",
    );
  });

  it("still renders the built-in handle for a sheet that did not opt out", () => {
    // The new context is an ADDITION. A consumer that never calls the hook
    // keeps the 44px handle the primitive has always drawn for it.
    render(
      <Sheet open onOpenChange={vi.fn()}>
        <SheetContent side="bottom" aria-label="Default">
          <p>Body</p>
        </SheetContent>
      </Sheet>,
    );

    expect(
      screen.getByRole("button", { name: "Drag down to close" }),
    ).toBeInTheDocument();
  });

  it("dismisses the sheet from a real downward drag on the delegated row", () => {
    // The point of exposing the handlers at all. A row that LOOKS like a
    // grabber but does not move the sheet is worse than no grabber: it teaches
    // the gesture and then refuses it.
    const onOpenChange = vi.fn();

    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          showDragHandle={false}
          contentDragDismiss={false}
          aria-label="Delegated"
        >
          <DelegatedGrabber testId="delegated-grabber" />
        </SheetContent>
      </Sheet>,
    );

    const rail = screen.getByTestId("delegated-grabber");

    // Faked BEFORE the gesture: the primitive defers the close by 220ms so its
    // transform can finish, and a timer scheduled on the real clock cannot be
    // advanced by a fake one installed afterwards.
    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(rail, { clientY: 100, pointerId: 1 });
      fireEvent.pointerMove(rail, { clientY: 140, pointerId: 1 });
      fireEvent.pointerMove(rail, { clientY: 260, pointerId: 1 });
      fireEvent.pointerUp(rail, { clientY: 260, pointerId: 1 });

      // 160px of travel clears the primitive's 96px dismiss threshold.
      expect(onOpenChange).not.toHaveBeenCalled();
      vi.advanceTimersByTime(400);
    } finally {
      vi.useRealTimers();
    }
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("snaps back instead of dismissing when the drag is too short", () => {
    const onOpenChange = vi.fn();

    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent
          side="bottom"
          showDragHandle={false}
          contentDragDismiss={false}
          aria-label="Short"
        >
          <DelegatedGrabber testId="short-grabber" />
        </SheetContent>
      </Sheet>,
    );

    const rail = screen.getByTestId("short-grabber");

    fireEvent.pointerDown(rail, { clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(rail, { clientY: 130, pointerId: 1 });
    // Slowly, so velocity cannot carry it over the line either.
    fireEvent.pointerUp(rail, { clientY: 130, pointerId: 1, timeStamp: 5_000 });

    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("cancellation and close/reopen cannot commit an older drag settlement", () => {
    const close = vi.fn();
    function Header() {
      const drag = useSheetDragHandle();
      return <div data-testid="race-grabber" {...drag}>rail</div>;
    }
    const content = (open: boolean) => <Sheet open={open} onOpenChange={close}>
      <SheetContent side="bottom" showDragHandle={false} contentDragDismiss={false} aria-label="Race">
        <Header />
      </SheetContent>
    </Sheet>;
    vi.useFakeTimers();
    const view = render(content(true));
    const drag = (release: "pointerCancel" | "pointerUp") => {
      const rail = screen.getByTestId("race-grabber");
      fireEvent.pointerDown(rail, { clientY: 100, pointerId: 1, button: 0 });
      fireEvent.pointerMove(rail, { clientY: 260, pointerId: 1 });
      fireEvent[release](rail, { clientY: 260, pointerId: 1 });
    };
    try {
      drag("pointerCancel");
      vi.advanceTimersByTime(400);
      expect(close).not.toHaveBeenCalled();
      drag("pointerUp");
      view.rerender(content(false));
      view.rerender(content(true));
      vi.advanceTimersByTime(400);
      expect(close).not.toHaveBeenCalled();
      drag("pointerUp"); // Negative control: an actual release still closes once.
      vi.advanceTimersByTime(400);
      expect(close).toHaveBeenCalledExactlyOnceWith(false);
    } finally { view.unmount(); vi.useRealTimers(); }

  });

  it("drags only the sheet a gesture starts in, never the sheet beneath it", () => {
    // A price sheet opened from inside the Consent Center's request sheet is a
    // portal out of that sheet's DOM, but React still bubbles its pointer
    // events up through the outer sheet's handlers. Without an ownership
    // check, swiping the inner sheet down dismissed the request under it too.
    const outerOpenChange = vi.fn();
    const innerOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={outerOpenChange}>
        <SheetContent side="bottom" aria-label="Request">
          <p>Request</p>
          <Sheet open onOpenChange={innerOpenChange}>
            <SheetContent side="bottom" aria-label="Price">
              <p data-testid="inner-body">Price</p>
            </SheetContent>
          </Sheet>
        </SheetContent>
      </Sheet>,
    );
    const [outer, inner] = Array.from(
      document.querySelectorAll<HTMLElement>('[data-slot="sheet-content"]'),
    );
    const innerHandle = inner!.querySelector<HTMLElement>(
      '[data-slot="sheet-drag-handle"]',
    )!;

    vi.useFakeTimers();
    try {
      for (const start of [screen.getByTestId("inner-body"), innerHandle]) {
        fireEvent.pointerDown(start, { clientY: 100, pointerId: 1 });
        fireEvent.pointerMove(start, { clientY: 140, pointerId: 1 });
        fireEvent.pointerMove(start, { clientY: 300, pointerId: 1 });
        expect(outer!.style.transform).toBe("");
        fireEvent.pointerUp(start, { clientY: 300, pointerId: 1 });
        vi.advanceTimersByTime(1_000);
      }
    } finally {
      vi.useRealTimers();
    }

    expect(innerOpenChange).toHaveBeenCalledWith(false);
    expect(outerOpenChange).not.toHaveBeenCalled();
    expect(outer!.style.transform).toBe("");
  });

  it("brings a sheet back when its owner refuses to close it", () => {
    // A decision in flight refuses dismissal. The swipe has already moved the
    // surface off-screen, and the controlled `open` never changes, so without
    // settling back the sheet stays open and invisible behind its scrim.
    const onOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom" aria-label="Busy">
          <p data-testid="busy-body">Allowing…</p>
        </SheetContent>
      </Sheet>,
    );
    const surface = document.querySelector<HTMLElement>(
      '[data-slot="sheet-content"]',
    )!;
    const body = screen.getByTestId("busy-body");

    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(body, { clientY: 100, pointerId: 1 });
      fireEvent.pointerMove(body, { clientY: 140, pointerId: 1 });
      fireEvent.pointerMove(body, { clientY: 300, pointerId: 1 });
      fireEvent.pointerUp(body, { clientY: 300, pointerId: 1 });
      vi.advanceTimersToNextTimer();
      for (let step = 0; step < 100 && onOpenChange.mock.calls.length === 0; step += 1) {
        vi.advanceTimersToNextTimer();
      }
      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(surface.style.transform).toBe("translate3d(0, 100%, 0)");
      vi.advanceTimersByTime(1_000);
    } finally {
      vi.useRealTimers();
    }

    expect(surface).toHaveAttribute("data-state", "open");
    expect(surface.style.transform).toBe("");
  });

  it("continues from where a sliding sheet is caught, and a short release there settles it open", () => {
    const onOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom" aria-label="Caught">
          <p data-testid="caught-body">Body</p>
        </SheetContent>
      </Sheet>,
    );
    const surface = document.querySelector<HTMLElement>('[data-slot="sheet-content"]')!;
    Object.defineProperty(surface, "offsetHeight", { value: 600 });
    const handle = screen.getByRole("button", { name: "Drag down to close" });
    const offset = () => Number(/translate3d\(0, ([\d.]+)px/.exec(surface.style.transform)?.[1]);

    vi.useFakeTimers();
    try {
      fireEvent.pointerDown(handle, { clientY: 100, pointerId: 1 });
      fireEvent.pointerMove(handle, { clientY: 180, pointerId: 1 });
      fireEvent.pointerCancel(handle, { clientY: 180, pointerId: 1 });
      vi.advanceTimersByTime(48);
      fireEvent.pointerDown(handle, { clientY: 300, pointerId: 2 });
      const caught = offset();
      expect(caught).toBeGreaterThan(0);
      expect(caught).toBeLessThan(80);
      fireEvent.pointerMove(handle, { clientY: 310, pointerId: 2 });
      expect(offset()).toBeCloseTo(caught + 10, 1);
      vi.advanceTimersByTime(500);
      fireEvent.pointerCancel(handle, { clientY: 310, pointerId: 2 });
      vi.advanceTimersByTime(1_500);
    } finally {
      vi.useRealTimers();
    }
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(surface.style.transform).toBe("");
  });

  it("times modal sheets on the route springs and leaves side panes on theirs", () => {
    const { unmount } = render(<Sheet open modal><SheetContent side="bottom" aria-label="Modal">x</SheetContent></Sheet>);
    for (const slot of ["sheet-content", "sheet-overlay"]) {
      expect(document.querySelector(`[data-slot="${slot}"]`)?.className).toContain("--morphy-spring-route-modal-duration");
    }
    unmount();
    render(<Sheet open modal><SheetContent side="right" aria-label="Side">x</SheetContent></Sheet>);
    for (const slot of ["sheet-content", "sheet-overlay"]) {
      expect(document.querySelector(`[data-slot="${slot}"]`)?.className).not.toContain("--morphy-spring-route-modal-duration");
    }
  });

  it("closes on the handle's keyboard affordance, as before", () => {
    const onOpenChange = vi.fn();
    render(
      <Sheet open onOpenChange={onOpenChange}>
        <SheetContent side="bottom" aria-label="Keyboard">
          <p>Body</p>
        </SheetContent>
      </Sheet>,
    );

    fireEvent.keyDown(
      screen.getByRole("button", { name: "Drag down to close" }),
      { key: "Escape" },
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});
