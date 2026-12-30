import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useRef } from "react";

import { MessageAttachMenu } from "@/components/direct-messages/message-attach-menu";
import { SwipeReplyBadge } from "@/components/direct-messages/swipe-reply-badge";
import { useMessageRowSwipe } from "@/components/direct-messages/use-message-row-swipe";
import { useNewMessageEntrance } from "@/components/direct-messages/use-new-message-entrance";

const names = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"))
  .filter((name) => name && !["Add attachment", "Close", "Drag down to close"].includes(name));

describe("the plus menu of a conversation", () => {
  const width = window.innerWidth;
  afterEach(() => { window.innerWidth = width; fireEvent(window, new Event("resize")); });

  it.each([["a sheet on a phone", 390, "message-attach-sheet"], ["a popover on a wide screen", 1280, "message-attach-popover"]])(
    "opens as %s with the shared choices first and in one order", (_name, size, testId) => {
      window.innerWidth = size; fireEvent(window, new Event("resize"));
      const pick = vi.fn(), request = vi.fn();
      const circle = render(<MessageAttachMenu disabled={false} onPick={pick} />);
      fireEvent.click(screen.getByRole("button", { name: "Add attachment" }));
      expect(screen.getByTestId(testId)).toBeInTheDocument();
      expect(names()).toEqual(["Photo", "Video", "Document"]);
      circle.unmount();
      render(<MessageAttachMenu disabled={false} onPick={pick} onRequest={request} />);
      fireEvent.click(screen.getByRole("button", { name: "Add attachment" }));
      expect(names()).toEqual(["Photo", "Video", "Document", "Request a document", "Ask a question", "Request a card",
        "Share location", "Share Wallet card"]);
      fireEvent.click(screen.getByRole("button", { name: "Video" }));
      expect(pick).toHaveBeenCalledExactlyOnceWith("video");
      expect(request).not.toHaveBeenCalled();
    });
});

describe("swiping a message to reply", () => {
  const renders = vi.fn(), reply = vi.fn(), lock = vi.fn();
  function Row() {
    renders();
    const swipe = useMessageRowSwipe();
    return <div data-testid="row" onPointerDown={(event) => swipe.start(event, reply, lock)} onPointerMove={swipe.move}
      onPointerUp={swipe.end} onPointerCancel={swipe.cancel}><SwipeReplyBadge />Hello</div>;
  }
  // The test page has no PointerEvent, so a mouse event carries the touch's own fields.
  const send = (type: "down" | "move" | "up" | "cancel", x: number, y = 0) => fireEvent(screen.getByTestId("row"), Object.assign(
    new MouseEvent(`pointer${type}`, { bubbles: true, cancelable: true, clientX: 100 + x, clientY: 100 + y }),
    { pointerId: 1, pointerType: "touch", isPrimary: true }));
  beforeEach(() => {
    renders.mockClear(); reply.mockClear(); lock.mockClear();
    vi.useFakeTimers({ toFake: ["requestAnimationFrame", "cancelAnimationFrame"] });
  });
  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

  it("follows the finger without rendering, then replies past the threshold", () => {
    render(<Row />);
    const row = screen.getByTestId("row");
    send("down", 0);
    for (const x of [6, 14, 30, 48, 60]) send("move", x);
    vi.advanceTimersToNextFrame();
    expect(row.style.transform).toMatch(/translate3d\(5\d/);
    expect(row.querySelector("[data-swipe-reply-badge]")).toHaveAttribute("data-threshold-reached");
    expect(lock).toHaveBeenCalledTimes(1);
    send("up", 60);
    expect(reply).toHaveBeenCalledTimes(1);
    expect(row.style.transform).toBe("");
    expect(renders).toHaveBeenCalledTimes(1);
  });

  it("leaves vertical scrolling, a short swipe and a cancelled touch alone", () => {
    render(<Row />);
    const row = screen.getByTestId("row");
    send("down", 0);
    send("move", 8, 20); send("move", 80, 24);
    expect(row.style.transform).toBe("");
    send("up", 80, 24);
    send("down", 0); send("move", 30); send("up", 30);
    send("down", 0); send("move", 70); send("cancel", 70);
    expect(reply).not.toHaveBeenCalled();
  });
});

describe("a new message moves in once", () => {
  const moved = vi.fn();
  let now = 0;
  function List({ rows, settled = true, conversation = "maya" }: { rows: string[]; settled?: boolean; conversation?: string }) {
    const list = useRef<HTMLDivElement>(null);
    useNewMessageEntrance(list, conversation, rows, settled);
    return <div ref={list}>{rows.map((key) => <p key={key} data-message-row={key}>{key}</p>)}</div>;
  }
  beforeEach(() => {
    moved.mockClear(); now = 10_000;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    HTMLElement.prototype.animate = function animate(this: HTMLElement) { moved(this.dataset.messageRow); return {} as Animation; };
  });
  afterEach(() => { vi.restoreAllMocks(); delete (HTMLElement.prototype as Partial<HTMLElement>).animate; });

  it("never for saved history, a refresh, older pages or the change from sending to sent", () => {
    const view = render(<List rows={["b", "c"]} settled={false} />);
    view.rerender(<List rows={["b", "c", "missed-while-away"]} />);
    now += 5_000;
    view.rerender(<List rows={["b", "c", "missed-while-away"]} />);
    view.rerender(<List rows={["a", "b", "c", "missed-while-away"]} />);
    expect(moved).not.toHaveBeenCalled();
    view.rerender(<List rows={["a", "b", "c", "missed-while-away", "mine"]} />);
    view.rerender(<List rows={["a", "b", "c", "missed-while-away", "mine"]} />);
    expect(moved.mock.calls).toEqual([["mine"]]);
  });

  it("never when the screen comes back or another conversation opens", () => {
    const view = render(<List rows={["a"]} />);
    fireEvent(document, new Event("visibilitychange"));
    view.rerender(<List rows={["a", "arrived-meanwhile"]} />);
    now += 5_000;
    view.rerender(<List conversation="ravi" rows={["x", "y"]} />);
    expect(moved).not.toHaveBeenCalled();
    view.rerender(<List conversation="ravi" rows={["x", "y", "z"]} />);
    expect(moved.mock.calls).toEqual([["z"]]);
  });
});
