import { Activity } from "react";
import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useExitPresence } from "../src/ui/hooks/use-exit-presence";

type Playback = {
  cancel: ReturnType<typeof vi.fn>;
  currentTime: number;
  onfinish?: () => void;
  frames: Array<Record<string, string>>;
};

const plays: Playback[] = [];
const animate = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "animate");

beforeEach(() => {
  plays.length = 0;
  Object.defineProperty(HTMLElement.prototype, "animate", {
    configurable: true,
    value(frames: Playback["frames"]) {
      const playback = { frames, cancel: vi.fn(), currentTime: 45 };
      plays.push(playback);
      return playback;
    },
  });
});

afterEach(() => {
  if (animate) Object.defineProperty(HTMLElement.prototype, "animate", animate);
  else Reflect.deleteProperty(HTMLElement.prototype, "animate");
  vi.unstubAllGlobals();
});

function Layer({ live, scope = "owner", complete, disabled = false }: {
  live: string | null;
  scope?: string | null;
  complete: () => void;
  disabled?: boolean;
}) {
  const { target, closing, rootRef, panelRef } = useExitPresence(live, {
    scope, preset: "sheet", onExitComplete: complete, disabled,
  });
  return target === null ? null : (
    <div ref={rootRef} inert={closing} style={{ pointerEvents: closing ? "none" : undefined }}>
      <div ref={panelRef}>{target}</div>
    </div>
  );
}

function finish(index: number) {
  act(() => plays[index]!.onfinish!());
}

describe("useExitPresence", () => {
  it("starts both tracks in the close commit and retires only after the current exit", () => {
    const complete = vi.fn();
    const view = render(<Layer live={null} complete={complete} />);
    expect(plays).toHaveLength(0);
    view.rerender(<Layer live="first" complete={complete} />);
    finish(0);
    view.rerender(<Layer live={null} complete={complete} />);
    expect(plays).toHaveLength(4);
    expect(plays[2]!.frames.at(-1)).toEqual({ opacity: "0" });
    expect(plays[3]!.frames.at(-1)).toEqual({ transform: "translate3d(0, 100%, 0)" });
    const root = screen.getByText("first").parentElement!;
    expect(root).toHaveAttribute("inert");
    expect(root.style.pointerEvents).toBe("none");
    expect(complete).not.toHaveBeenCalled();
    const latest = vi.fn();
    view.rerender(<Layer live={null} complete={latest} />);
    finish(2);
    expect(screen.queryByText("first")).toBeNull();
    expect(complete).not.toHaveBeenCalled();
    expect(latest).toHaveBeenCalledOnce();
  });

  it("reverses a closing motion from its sampled position and ignores stale completion", () => {
    const complete = vi.fn();
    const view = render(<Layer live="first" complete={complete} />);
    finish(0);
    view.rerender(<Layer live={null} complete={complete} />);
    view.rerender(<Layer live="second" complete={complete} />);
    expect(plays[2]!.cancel).toHaveBeenCalled();
    const start = Number(plays[4]!.frames[0]!.opacity);
    expect(start).toBeGreaterThan(0);
    expect(start).toBeLessThan(1);
    finish(2);
    expect(complete).not.toHaveBeenCalled();
    expect(screen.getByText("second").parentElement).not.toHaveAttribute("inert");
    finish(4);
    view.rerender(<Layer live={null} complete={complete} />);
    finish(6);
    expect(complete).toHaveBeenCalledOnce();
  });

  it.each([null, "another-owner"])("clears immediately for scope %s without restoring focus", scope => {
    const complete = vi.fn();
    const view = render(<Layer live="private" complete={complete} />);
    view.rerender(<Layer live={null} complete={complete} />);
    view.rerender(<Layer live={null} scope={scope} complete={complete} />);
    expect(screen.queryByText("private")).toBeNull();
    finish(2);
    expect(complete).not.toHaveBeenCalled();
    view.rerender(<Layer live={null} complete={complete} />);
    expect(screen.queryByText("private")).toBeNull();
  });

  it.each(["reduced", "disabled", "unsupported"])("closes synchronously for %s animation", mode => {
    if (mode === "reduced") vi.stubGlobal("matchMedia", () => ({ matches: true }));
    if (mode === "unsupported") Reflect.deleteProperty(HTMLElement.prototype, "animate");
    const complete = vi.fn();
    const view = render(<Layer live="visible" disabled={mode === "disabled"} complete={complete} />);
    view.rerender(<Layer live={null} disabled={mode === "disabled"} complete={complete} />);
    expect(screen.queryByText("visible")).toBeNull();
    expect(complete).toHaveBeenCalledOnce();
    expect(plays).toHaveLength(0);
  });

  it("does not replay a disconnected Activity exit or its focus callback", () => {
    const complete = vi.fn();
    const pane = (live: string | null, mode: "hidden" | "visible") => (
      <Activity mode={mode}><Layer live={live} complete={complete} /></Activity>
    );
    const view = render(pane("private", "visible"));
    view.rerender(pane(null, "visible"));
    view.rerender(pane(null, "hidden"));
    expect(plays[2]!.cancel).toHaveBeenCalled();
    finish(2);
    view.rerender(pane(null, "visible"));
    expect(plays).toHaveLength(4);
    expect(screen.queryByText("private")).toBeNull();
    expect(complete).not.toHaveBeenCalled();
  });
});
