import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("@/components/navbar", () => ({ Navbar: () => <nav /> }));
vi.mock("@/components/agent/native-agent-dock", () => ({ NativeAgentDock: () => null, useNativeDockFrame: () => null }));
vi.mock("@/components/agent/agent-bar", () => ({ AgentBar: () => <div /> }));

import { AppBottomShell } from "@/components/app-ui/app-bottom-shell";

let height = 110;
let resized: Array<() => void> = [];
const root = document.documentElement;
const published = (element: HTMLElement) => element.style.getPropertyValue("--app-bottom-shell-height");

beforeEach(() => {
  height = 110;
  resized = [];
  root.removeAttribute("style");
  vi.stubGlobal("ResizeObserver", class {
    constructor(callback: ResizeObserverCallback) { resized.push(() => callback([], this as unknown as ResizeObserver)); }
    observe() {} unobserve() {} disconnect() {}
  });
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    return { height: this.hasAttribute("data-app-bottom-shell") ? height : 0 } as DOMRect;
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); root.removeAttribute("style"); });

const grow = (to: number) => act(() => { height = to; resized.forEach((run) => run()); });
const chat = { navigationHidden: false, agentBarHidden: true, retainedChatHeightScoped: true };

it("leaves the page alone while Chat's message box grows, tells the notices, and catches up on leaving", () => {
  const view = (model: typeof chat) => <><div data-notice-frame="" data-testid="notices" /><AppBottomShell model={model} /></>;
  const { container, rerender, getByTestId } = render(view(chat));
  expect(published(root)).toBe("110px");
  const write = vi.spyOn(root.style, "setProperty");
  grow(157);
  grow(181);
  expect(write).not.toHaveBeenCalled();
  expect(published(getByTestId("notices"))).toBe("181px");
  const observe = vi.spyOn(ResizeObserver.prototype, "observe");
  const unobserve = vi.spyOn(ResizeObserver.prototype, "unobserve");
  const shell = container.querySelector("[data-app-bottom-shell]");
  rerender(view({ ...chat, agentBarHidden: false }));
  expect(unobserve).toHaveBeenCalledWith(shell);
  expect(observe).toHaveBeenCalledWith(shell);
  expect(write).not.toHaveBeenCalled();
  grow(181);
  expect(published(root)).toBe("181px");

  rerender(view(chat));
  grow(220);
  write.mockClear();
  rerender(view({ ...chat, agentBarHidden: false }));
  grow(181);
  expect(write).not.toHaveBeenCalled();
  expect(published(getByTestId("notices"))).toBe("181px");
});

it("still publishes every size where the page itself makes room", () => {
  render(<AppBottomShell model={{ navigationHidden: false, agentBarHidden: false }} />);
  grow(157);
  expect(published(root)).toBe("157px");
});
