import { beginMotion } from "@hushh/morphy/physics/closed-form-spring";
import { act, render } from "@testing-library/react";
import { useRef } from "react";
import { expect, it, vi } from "vitest";
import { useComposerFieldSize, useComposerMotion } from "@/components/agent/composer-layout";

function Composer({ value }: { value: string }) {
  const ref = useRef<HTMLTextAreaElement>(null);
  useComposerFieldSize(ref, null, true, value, "Message");
  useComposerMotion(ref, null, true, "chat");
  return (
    <div data-one-editor={value ? "draft" : "idle"}>
      <div className="one-editor-text">
        <textarea ref={ref} readOnly rows={1} value={value} />
      </div>
    </div>
  );
}

it("returns to the empty composer without measuring during a spring and resizes the next draft", () => {
  const observers = new Map<Element, Set<ResizeObserverCallback>>();
  vi.stubGlobal("ResizeObserver", class {
    constructor(private callback: ResizeObserverCallback) {}
    observe(element: Element) {
      if (!observers.has(element)) observers.set(element, new Set());
      observers.get(element)!.add(this.callback);
    }
    disconnect() { for (const group of observers.values()) group.delete(this.callback); }
  });
  const height = vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockReturnValue(44);
  const width = vi.spyOn(HTMLElement.prototype, "offsetWidth", "get").mockReturnValue(300);
  const client = vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  const offset = vi.spyOn(HTMLElement.prototype, "offsetLeft", "get").mockReturnValue(0);
  const scroll = vi.spyOn(Element.prototype, "scrollHeight", "get").mockReturnValue(68);
  vi.stubGlobal("CSS", { supports: () => false });
  const view = render(<Composer value="" />);
  const frame = view.container.firstElementChild!;
  const field = frame.querySelector("textarea")!;
  const notify = (size: number) => act(() => {
    for (const [target, group] of observers) {
      const inlineSize = target === frame ? 300 : size;
      const entry = { target, borderBoxSize: [{ inlineSize, blockSize: 44 }], contentRect: { width: inlineSize } };
      for (const callback of group) callback([entry as unknown as ResizeObserverEntry], {} as ResizeObserver);
    }
  });
  try {
    notify(250);
    view.rerender(<Composer value="draft" />);
    notify(200);
    const end = beginMotion();
    try {
      for (const read of [height, width, client, offset, scroll]) read.mockClear();
      view.rerender(<Composer value="" />);
      notify(250);
      expect(field.style.height).toBe("");
      for (const read of [height, width, client, offset, scroll]) expect(read).not.toHaveBeenCalled();
    } finally {
      act(end);
    }
    expect(height).not.toHaveBeenCalled();
    expect(offset).not.toHaveBeenCalled();
    view.rerender(<Composer value={"next\nline"} />);
    expect(field.style.height).toBe("68px");
  } finally {
    view.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

it("retargets a second wrap from the moving composer without measuring during motion", () => {
  let resize!: ResizeObserverCallback;
  vi.stubGlobal("CSS", { supports: () => true });
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resize = callback; }
    observe() {}
    disconnect() {}
  });
  const view = render(<Composer value="draft" />);
  const frame = view.container.firstElementChild as HTMLElement;
  frame.dataset.oneEditor = "expanded";
  const text = frame.firstElementChild as HTMLElement;
  const cancel = vi.fn();
  const animate = vi.fn((_frames: Keyframe[]) => ({ currentTime: 60, cancel }));
  Object.assign(frame, { animate });
  Object.assign(text, { animate: () => ({ cancel: vi.fn() }) });
  const notify = (blockSize: number) => act(() => resize(
    [frame, text].map(target => ({
      target, borderBoxSize: [{ inlineSize: 300, blockSize }],
    } as unknown as ResizeObserverEntry)),
    {} as ResizeObserver,
  ));
  try {
    notify(44);
    notify(68);
    expect(animate).toHaveBeenCalledOnce();
    const reads = (["offsetParent", "offsetLeft", "offsetTop", "offsetHeight", "offsetWidth"] as const)
      .map(key => vi.spyOn(HTMLElement.prototype, key, "get"));
    notify(92);
    expect(animate).toHaveBeenCalledTimes(2);
    expect(cancel).toHaveBeenCalledOnce();
    const first = String(animate.mock.calls[1]![0][0]!.transform);
    const drawn = Number(first.match(/scaleY\(([^)]+)\)/)?.[1]) * 92;
    expect(drawn).toBeGreaterThan(44);
    expect(drawn).toBeLessThan(68);
    for (const read of reads) expect(read).not.toHaveBeenCalled();
  } finally {
    view.unmount();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
