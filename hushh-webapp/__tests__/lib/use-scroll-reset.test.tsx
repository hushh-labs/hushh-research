import { Activity } from "react";
import { act, render, renderHook } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { useScrollReset } from "@/lib/navigation/use-scroll-reset";

afterEach(() => {
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});

it("skips a fresh shell root, resets a reused one and drops stale navigation", () => {
  const root = document.createElement("div");
  root.dataset.appScrollRoot = "true";
  document.body.append(root);
  root.scrollTo = vi.fn();
  const frames: Array<() => void> = [];
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: () => void) { frames.push(callback); }
    observe() {}
    disconnect() {}
  });
  const view = renderHook((key: string) => useScrollReset(key, { afterLayout: true }), {
    initialProps: "messages",
  });
  expect(root.scrollTo).not.toHaveBeenCalled();
  act(() => frames[0]());
  expect(root.scrollTo).not.toHaveBeenCalled();
  root.scrollTop = 90;
  view.rerender("calendar");
  view.rerender("mail");
  act(() => frames[1]());
  expect(root.scrollTo).not.toHaveBeenCalled();
  act(() => frames[2]());
  expect(root.scrollTo).toHaveBeenCalledExactlyOnceWith({ top: 0, behavior: "auto" });
  view.rerender("files");
  view.unmount();
  act(() => frames[3]());
  expect(root.scrollTo).toHaveBeenCalledOnce();
});

it("preserves a retained pane on reveal but still resets a changed subview", () => {
  function Page({ tab }: { tab: string }) {
    useScrollReset(tab);
    return <div data-app-scroll-root="true" />;
  }
  const tree = (mode: "hidden" | "visible", tab = "people") => (
    <div data-retained-tab-pane="connect">
      <Activity mode={mode}><Page tab={tab} /></Activity>
    </div>
  );
  const view = render(tree("visible"));
  const root = view.container.querySelector<HTMLElement>("[data-app-scroll-root]")!;
  root.scrollTop = 183;
  view.rerender(tree("hidden"));
  view.rerender(tree("visible"));
  expect(root.scrollTop).toBe(183);
  view.rerender(tree("visible", "circles"));
  expect(root.scrollTop).toBe(0);
  view.unmount();
});
