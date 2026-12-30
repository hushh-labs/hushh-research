// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { registerBackLayer } from "@/lib/navigation/back-layers";
import { beginBackDrag, hasDraggableBackLayer } from "@/lib/navigation/back-stage";

const springMock = vi.hoisted(() => ({
  run: vi.fn(
    (options: {
      tracks: Array<{ element: HTMLElement; property: string; format: (v: number, velocity: number) => string }>;
      to: number;
      onComplete?: () => void;
    }) => {
      for (const track of options.tracks) {
        track.element.style.setProperty(track.property, track.format(options.to, 0));
      }
      options.onComplete?.();
      return {
        cancel: vi.fn(),
        getState: () => ({ running: false, value: options.to, velocity: 0 }),
      };
    },
  ),
}));

vi.mock("@hushh/morphy/physics/closed-form-spring", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@hushh/morphy/physics/closed-form-spring")>()),
  runCompositorSpring: springMock.run,
}));

function mountPeopleConversation({ split = false }: { split?: boolean } = {}) {
  const page = document.createElement("section");
  page.setAttribute("data-direct-message-page", "true");
  page.setAttribute("data-chat-lane", "people");
  page.setAttribute("data-chat-open", "true");
  Object.defineProperty(page, "clientWidth", { configurable: true, value: 390 });

  const list = document.createElement("aside");
  list.setAttribute("data-lane-list", "people");
  list.style.display = split ? "flex" : "none";

  const thread = document.createElement("section");
  thread.setAttribute("aria-label", "Conversation");
  thread.style.display = "flex";

  page.append(list, thread);
  document.body.append(page);
  return { page, list, thread };
}

function mountCircleConversation() {
  const page = document.createElement("section");
  page.setAttribute("data-direct-message-page", "true");
  page.setAttribute("data-chat-lane", "circles");
  page.setAttribute("data-chat-open", "true");

  const pane = document.createElement("div");
  Object.defineProperty(pane, "clientWidth", { configurable: true, value: 390 });

  const list = document.createElement("aside");
  list.setAttribute("data-lane-list", "circles");
  list.setAttribute("data-thread-open", "true");
  list.style.display = "none";

  const thread = document.createElement("section");
  thread.setAttribute("data-thread-open", "true");
  thread.style.display = "flex";

  pane.append(list, thread);
  page.append(pane);
  document.body.append(page);
  return { page, pane, list, thread };
}

describe("back-stage conversation swipe back", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/one/messages");
    springMock.run.mockClear();
    vi.spyOn(window, "requestAnimationFrame").mockImplementation((cb) => {
      cb(performance.now());
      return 1;
    });
    vi.spyOn(window, "cancelAnimationFrame").mockImplementation(() => {});
  });

  afterEach(() => {
    document.body.innerHTML = "";
    window.history.replaceState(null, "", "/");
    vi.restoreAllMocks();
  });

  it("tracks finger motion on a single-pane People conversation and unwinds on commit", () => {
    const { page, list, thread } = mountPeopleConversation();
    const back = vi.fn(() => true);
    const release = registerBackLayer({ pathname: "/one/messages", depth: 1, back });

    try {
      expect(hasDraggableBackLayer("/one/messages", new URLSearchParams())).toBe(true);
      const drag = beginBackDrag();
      expect(drag).not.toBeNull();

      drag!.move(120);
      expect(thread.style.transform).toBe("translate3d(120px, 0, 0)");
      expect(list.style.display).toBe("flex");
      expect(page.querySelector("[data-back-stage-shade]")).not.toBeNull();

      const navigate = vi.fn(() => true);
      drag!.commit(600, navigate);
      expect(navigate).toHaveBeenCalledOnce();
      expect(page.querySelector("[data-back-stage-shade]")).toBeNull();
      expect(thread.style.transform).toBe("");
    } finally {
      release();
    }
  });

  it("restores the conversation cleanly when the drag is cancelled early", () => {
    const { page, list, thread } = mountPeopleConversation();
    const release = registerBackLayer({ pathname: "/one/messages", depth: 1, back: () => true });

    try {
      const drag = beginBackDrag();
      expect(drag).not.toBeNull();
      drag!.move(64);
      expect(thread.style.transform).toBe("translate3d(64px, 0, 0)");

      drag!.cancel(0);
      expect(thread.style.transform).toBe("");
      expect(list.style.display).toBe("none");
      expect(page.querySelector("[data-back-stage-shade]")).toBeNull();
    } finally {
      release();
    }
  });

  it("tracks finger motion on a single-pane Circle conversation", () => {
    const { pane, list, thread } = mountCircleConversation();
    const release = registerBackLayer({ pathname: "/one/messages", depth: 1, back: () => true });

    try {
      expect(hasDraggableBackLayer("/one/messages", new URLSearchParams())).toBe(true);
      const drag = beginBackDrag();
      expect(drag).not.toBeNull();
      drag!.move(95);
      expect(thread.style.transform).toBe("translate3d(95px, 0, 0)");
      expect(list.style.display).toBe("flex");
      expect(pane.querySelector("[data-back-stage-shade]")).not.toBeNull();
      drag!.cancel(0);
    } finally {
      release();
    }
  });

  it("returns null for desktop split view, deeper sublayers, dialogs, and non-conversation back layers", () => {
    // Desktop split view keeps list visible side by side.
    mountPeopleConversation({ split: true });
    const releaseSplit = registerBackLayer({ pathname: "/one/messages", depth: 1, back: () => true });
    expect(hasDraggableBackLayer("/one/messages", new URLSearchParams())).toBe(false);
    expect(beginBackDrag()).toBeNull();
    releaseSplit();

    // Depth-2 sublayer (e.g., contact info / message search) keeps ordinary Back.
    document.body.innerHTML = "";
    mountPeopleConversation();
    const releaseDepth1 = registerBackLayer({ pathname: "/one/messages", depth: 1, back: () => true });
    const releaseDepth2 = registerBackLayer({ pathname: "/one/messages", depth: 2, back: () => true });
    expect(hasDraggableBackLayer("/one/messages", new URLSearchParams())).toBe(false);
    expect(beginBackDrag()).toBeNull();
    releaseDepth2();

    // Open blocking dialog refuses drag.
    const dialog = document.createElement("div");
    dialog.setAttribute("role", "dialog");
    dialog.setAttribute("data-state", "open");
    document.body.append(dialog);
    expect(hasDraggableBackLayer("/one/messages", new URLSearchParams())).toBe(false);
    expect(beginBackDrag()).toBeNull();
    dialog.remove();
    releaseDepth1();

    // Non-conversation screen owning Back keeps ordinary Back.
    window.history.replaceState(null, "", "/one/location");
    const releaseLocation = registerBackLayer({ pathname: "/one/location", depth: 1, back: () => true });
    expect(hasDraggableBackLayer("/one/location", new URLSearchParams())).toBe(false);
    expect(beginBackDrag()).toBeNull();
    releaseLocation();
  });
});
