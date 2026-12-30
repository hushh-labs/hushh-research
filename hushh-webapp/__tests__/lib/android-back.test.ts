import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

import {
  dismissTopmostOverlay,
  pushAndroidBackHandler,
  resolveAndroidBack,
  useAndroidBack,
} from "@/lib/navigation/android-back";
import { registerBackLayer } from "@/lib/navigation/back-layers";
import { requestInternalAppNavigation } from "@/lib/utils/browser-navigation";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const native = vi.hoisted(() => ({ back: null as null | ((event: { canGoBack: boolean }) => void), minimize: vi.fn(), remove: vi.fn() }));
vi.mock("@capacitor/core", () => ({ Capacitor: { getPlatform: () => "android" } }));
vi.mock("@capacitor/app", () => ({ App: {
  addListener: async (_name: string, back: typeof native.back) => { native.back = back; return { remove: native.remove }; },
  minimizeApp: native.minimize,
} }));
const stage = vi.hoisted(() => ({ begin: vi.fn(), draggable: vi.fn(() => false) }));
vi.mock("@/lib/navigation/back-stage", () => ({
  beginBackDrag: stage.begin,
  hasDraggableBackLayer: stage.draggable,
}));
vi.mock("@/lib/utils/browser-navigation", () => ({ requestInternalAppNavigation: vi.fn() }));

function mountDialog(id: string, state = "open", role = "dialog") {
  const el = document.createElement("div");
  el.setAttribute("role", role);
  el.setAttribute("data-state", state);
  el.id = id;
  document.body.appendChild(el);
  return el;
}

describe("android back", () => {
  afterEach(() => {
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
    vi.clearAllMocks();
  });

  it("the real native listener climbs a cold Settings circle and minimises only at a root", async () => {
    window.history.replaceState(null, "", "/one/location?action=circle-detail&source=settings&circleId=sample");
    native.back = null;
    const hook = renderHook(() => useAndroidBack());
    await waitFor(() => expect(native.back).not.toBeNull());
    act(() => native.back!({ canGoBack: false }));
    expect(requestInternalAppNavigation).toHaveBeenCalledWith(expect.objectContaining({ href: "/one/location?action=settings", replace: true, transitionMode: "contextual" }));
    expect(native.minimize).not.toHaveBeenCalled();
    window.history.replaceState(null, "", "/one");
    act(() => native.back!({ canGoBack: true }));
    expect(native.minimize).toHaveBeenCalledOnce();
    hook.unmount();
    expect(native.remove).toHaveBeenCalledOnce();
  });

  it("closes the topmost open sheet through Escape and goes nowhere else", () => {
    mountDialog("below");
    const top = mountDialog("top");
    const seen: string[] = [];
    document.addEventListener("keydown", (event) => {
      if (event.key === "Escape") seen.push((event.target as HTMLElement).id);
    });
    const navigateParent = vi.fn().mockReturnValue(true);
    const minimize = vi.fn();

    expect(resolveAndroidBack(true, { navigateParent, minimize })).toBe("overlay");
    expect(seen).toEqual([top.id]);
    expect(navigateParent).not.toHaveBeenCalled();
  });

  it("ignores closed dialogs and counts alert dialogs", () => {
    mountDialog("closed", "closed");
    expect(dismissTopmostOverlay()).toBe(false);
    mountDialog("alert", "open", "alertdialog");
    expect(dismissTopmostOverlay()).toBe(true);
  });

  it("lets the most recent screen own Back when nothing is open", () => {
    const first = vi.fn();
    const second = vi.fn();
    const releaseFirst = pushAndroidBackHandler(first);
    const releaseSecond = pushAndroidBackHandler(second);
    const navigateParent = vi.fn().mockReturnValue(true);

    expect(resolveAndroidBack(true, { navigateParent, minimize: vi.fn() })).toBe("screen");
    expect(second).toHaveBeenCalledOnce();
    expect(first).not.toHaveBeenCalled();
    expect(navigateParent).not.toHaveBeenCalled();

    releaseSecond();
    releaseFirst();
  });

  it("uses the authored parent regardless of browser history, and minimises only at root", () => {
    const navigateParent = vi.fn().mockReturnValue(true);
    const minimize = vi.fn();
    expect(resolveAndroidBack(true, { navigateParent, minimize })).toBe("parent");
    navigateParent.mockReturnValue(false);
    expect(resolveAndroidBack(true, { navigateParent, minimize })).toBe("minimize");
    expect(navigateParent).toHaveBeenCalledTimes(2);
    expect(minimize).toHaveBeenCalledOnce();
  });
});

describe("android back gesture that follows the finger", () => {
  const CHILD = "/one/location?action=circle-detail&source=settings&circleId=sample";
  const WIDTH = 400;
  let unmount: () => void;
  let clock: number;

  /** Exactly what BackGestureForwarder.kt runs: true when the page took the gesture. */
  function send(phase: string, progress = 0) {
    clock += 16;
    return !window.dispatchEvent(new CustomEvent("hushh-native-back", {
      cancelable: true, detail: { phase, progress, progressAt: clock, at: clock },
    }));
  }

  function newDrag() {
    const drag = { move: vi.fn(), cancel: vi.fn(), commit: vi.fn() };
    stage.begin.mockReturnValueOnce(drag);
    return drag;
  }

  beforeEach(async () => {
    clock = 1000;
    window.innerWidth = WIDTH;
    window.history.replaceState(null, "", CHILD);
    stage.begin.mockReset().mockReturnValue(null);
    native.back = null;
    ({ unmount } = renderHook(() => useAndroidBack()));
    await waitFor(() => expect(native.back).not.toBeNull());
  });

  afterEach(() => {
    unmount();
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
    vi.clearAllMocks();
  });

  it("moves with the pull and navigates once, only when the stage finishes", () => {
    const drag = newDrag();
    expect(send("start")).toBe(true);
    send("progress", 0.25);
    send("progress", 0.5);
    expect(drag.move.mock.calls).toEqual([[100], [200]]);
    expect(send("commit", 0.5)).toBe(true);

    expect(drag.commit).toHaveBeenCalledOnce();
    const [velocity, navigate] = drag.commit.mock.calls[0]!;
    expect(velocity).toBeGreaterThan(0);
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();

    expect(navigate()).toBe(true);
    navigate();
    send("progress", 0.9);
    send("cancel");
    expect(requestInternalAppNavigation).toHaveBeenCalledOnce();
    expect(drag.move).not.toHaveBeenCalledWith(360);
    expect(drag.cancel).not.toHaveBeenCalled();
  });

  it("opens the parent without a second page transition, also from a packaged path", () => {
    window.history.replaceState(null, "", "/one/finance/?tab=market");
    const drag = newDrag();
    send("start");
    send("commit", 0.5);
    expect(drag.commit.mock.calls[0]![1]()).toBe(true);
    expect(requestInternalAppNavigation).toHaveBeenCalledWith(expect.objectContaining({ href: "/one", transitionMode: "contextual" }));
  });

  it("returns the screen and navigates nowhere when the pull is let go", () => {
    const drag = newDrag();
    send("start");
    send("progress", 0.4);
    send("progress", 0.2);
    send("cancel", 0.2);
    expect(drag.cancel).toHaveBeenCalledOnce();
    expect(drag.cancel.mock.calls[0]![0]).toBeTypeOf("number");
    expect(drag.commit).not.toHaveBeenCalled();
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
  });

  it("closes an open sheet without ever starting a drag", () => {
    mountDialog("sheet");
    const escape = vi.fn();
    document.addEventListener("keydown", escape, { once: true });
    send("start");
    send("progress", 0.5);
    send("commit", 0.5);
    expect(stage.begin).not.toHaveBeenCalled();
    expect(escape).toHaveBeenCalledOnce();
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
  });

  it("lets a screen that owns Back answer without starting a drag", () => {
    const back = vi.fn(() => true);
    const release = registerBackLayer({ pathname: "/one/location", depth: 1, back });
    send("start");
    send("commit", 0.5);
    release();
    expect(stage.begin).not.toHaveBeenCalled();
    expect(back).toHaveBeenCalledOnce();
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
  });

  it("drags a single-pane conversation back layer and unwinds it on commit", () => {
    window.history.replaceState(null, "", "/one/messages");
    const back = vi.fn(() => true);
    const release = registerBackLayer({ pathname: "/one/messages", depth: 1, back });
    stage.draggable.mockReturnValue(true);
    const drag = newDrag();
    try {
      send("start");
      send("progress", 0.45);
      send("commit", 0.45);
      expect(stage.begin).toHaveBeenCalledOnce();
      expect(drag.move).toHaveBeenCalled();
      expect(drag.commit).toHaveBeenCalledOnce();
      expect(back).not.toHaveBeenCalled();
      const [, navigate] = drag.commit.mock.calls[0]!;
      expect(navigate()).toBe(true);
      expect(back).toHaveBeenCalledOnce();
      expect(requestInternalAppNavigation).not.toHaveBeenCalled();
    } finally {
      stage.draggable.mockReturnValue(false);
      release();
    }
  });

  it("gives Back to a sheet that opened during the pull, and puts the page back", () => {
    const drag = newDrag();
    send("start");
    send("progress", 0.5);
    mountDialog("late");
    send("commit", 0.5);
    expect(drag.cancel).toHaveBeenCalledOnce();
    expect(drag.commit).not.toHaveBeenCalled();
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
  });

  it("is an ordinary Back when nothing can be shown underneath", () => {
    send("start");
    send("progress", 0.5);
    send("cancel");
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
    send("start");
    send("commit", 0.5);
    expect(requestInternalAppNavigation).toHaveBeenCalledOnce();
  });

  it("handles a Back button, which reports only the finished press", () => {
    expect(send("commit")).toBe(true);
    expect(stage.begin).not.toHaveBeenCalled();
    expect(requestInternalAppNavigation).toHaveBeenCalledOnce();
    window.history.replaceState(null, "", "/one");
    send("commit");
    expect(native.minimize).toHaveBeenCalledOnce();
    expect(requestInternalAppNavigation).toHaveBeenCalledOnce();
  });

  it("puts the first screen back when a second gesture starts midway", () => {
    const first = newDrag();
    send("start");
    send("progress", 0.5);
    const second = newDrag();
    send("start");
    send("progress", 0.25);
    send("commit", 0.25);
    expect(first.cancel).toHaveBeenCalledOnce();
    expect(first.commit).not.toHaveBeenCalled();
    expect(second.commit).toHaveBeenCalledOnce();
  });

  it("does not hold the screen when the app is hidden, the vault locks or the hook unmounts", () => {
    const hidden = newDrag();
    send("start");
    vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(hidden.cancel).toHaveBeenCalledOnce();
    send("progress", 0.5);
    send("cancel");
    expect(hidden.move).not.toHaveBeenCalled();
    expect(hidden.cancel).toHaveBeenCalledOnce();

    const locked = newDrag();
    send("start");
    advanceVaultSessionEpoch({ renewal: true });
    expect(locked.cancel).not.toHaveBeenCalled();
    advanceVaultSessionEpoch();
    expect(locked.cancel).toHaveBeenCalledOnce();

    const unmounted = newDrag();
    send("start");
    unmount();
    expect(unmounted.cancel).toHaveBeenCalledOnce();
    expect(send("commit")).toBe(false);
    expect(requestInternalAppNavigation).not.toHaveBeenCalled();
  });
});
