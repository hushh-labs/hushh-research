import { cleanup, render, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import {
  NativeDockPortProvider,
  useNativeDockPort,
  useNativeDockPorts,
  type NativeDockPort,
} from "@/components/agent/native-dock-port";
import { needsHeaderRefresh } from "@/components/app-ui/top-app-bar";
import {
  TopBarRouteExtension,
  TopBarRouteExtensionHost,
} from "@/components/app-ui/top-bar-route-extension";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  document.documentElement.style.removeProperty("--top-shell-extension-h");
  delete document.documentElement.dataset.topShellHasExtension;
});

describe("retained tab shell", () => {
  it("skips unrelated dock renders, keeps callbacks fresh and releases only its own projection", () => {
    const port: NativeDockPort = {
      projection: {
        context: "command-voice", mode: "voice", text: "", placeholder: "Talk",
        expanded: false, editable: false, sendEnabled: false, micEnabled: true,
        cancelEnabled: false, recording: false, recordingReady: false, muted: false,
        attachments: [], attachmentRevision: 0, editorRevision: 0,
      },
      onAction: vi.fn(),
    };
    const { result, rerender, unmount } = renderHook(
      (input: NativeDockPort) => {
        useNativeDockPort("voice", input);
        return useNativeDockPorts();
      },
      { initialProps: port, wrapper: NativeDockPortProvider },
    );
    const host = result.current!;
    const publish = vi.spyOn(host, "publish");
    const before = host.getSnapshot();
    rerender({ ...port });
    expect(publish).not.toHaveBeenCalled();
    const onAction = vi.fn();
    rerender({ projection: { ...port.projection, attachments: [] }, onAction });
    expect(host.get("voice")?.onAction).toBe(onAction);
    expect(host.getSnapshot()).toBe(before);
    rerender({ projection: { ...port.projection, recording: true }, onAction });
    expect(host.getSnapshot()).toBe(before + 1);
    unmount();
    expect(host.get("voice")).toBeUndefined();
  });

  it("filters active and hidden body churn but notices new primary headers and root swaps", () => {
    const { container } = render(
      <main>
        <div data-retained-tab-pane="chat"><div data-app-scroll-root="true" /></div>
        <div data-retained-tab-pane="feed" hidden><div /></div>
      </main>,
    );
    const root = container.querySelector<HTMLElement>("[data-app-scroll-root]")!;
    const hidden = container.querySelector<HTMLElement>("[hidden]")!;
    const observer = new MutationObserver(() => {});
    observer.observe(container, { subtree: true, childList: true, attributeFilter: ["data-app-scroll-root"] });
    const needsRefresh = (header: HTMLElement | null = null) =>
      needsHeaderRefresh(observer.takeRecords(), root, header);
    root.append(document.createElement("article"));
    hidden.innerHTML = '<header data-slot="page-header" data-page-primary="true"></header>';
    expect(needsRefresh()).toBe(false);
    const section = document.createElement("section");
    section.innerHTML = '<header data-slot="page-header" data-page-primary="true"></header>';
    root.append(section);
    expect(needsRefresh()).toBe(true);
    const header = root.querySelector("header")!;
    root.append(document.createTextNode("update"));
    expect(needsRefresh(header)).toBe(false);
    header.remove();
    expect(needsRefresh(header)).toBe(true);
    root.removeAttribute("data-app-scroll-root");
    expect(needsRefresh()).toBe(true);
    observer.disconnect();
  });

  it("ignores unrelated mutations inside the top bar itself while still noticing added collapse consumers", () => {
    const { container } = render(
      <div data-app-shell-root="true">
        <div data-app-top-bar="" />
        <div data-retained-tab-pane="feed">
          <div data-app-scroll-root="true" />
        </div>
      </div>,
    );
    const topBar = container.querySelector<HTMLElement>("[data-app-top-bar]")!;
    const scrollRoot = container.querySelector<HTMLElement>("[data-app-scroll-root]")!;
    const observer = new MutationObserver(() => {});
    observer.observe(container, { subtree: true, childList: true, attributeFilter: ["data-app-scroll-root"] });

    topBar.append(document.createElement("span"));
    expect(needsHeaderRefresh(observer.takeRecords(), scrollRoot, null)).toBe(false);

    const consumer = document.createElement("div");
    consumer.setAttribute("data-top-chrome-collapse-consumer", "");
    topBar.append(consumer);
    expect(needsHeaderRefresh(observer.takeRecords(), scrollRoot, null)).toBe(true);
    observer.disconnect();
  });

  it("draws no controls inside a tab that leaves for a screen without a top bar", () => {
    const { container, rerender } = render(<TopBarRouteExtension><div>tabs</div></TopBarRouteExtension>);
    expect(container.textContent).toBe("tabs");
    rerender(<TopBarRouteExtension active={false}><div>tabs</div></TopBarRouteExtension>);
    expect(container.textContent).toBe("");
  });

  it("does not clear or republish extension height between equal-height owners", () => {
    const rect = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect");
    vi.stubGlobal("ResizeObserver", class {
      constructor(private report: (entries: unknown[]) => void) {}
      observe(node: Element) {
        this.report([{ borderBoxSize: [{ blockSize: node.childElementCount ? 84 : 0 }] }]);
      }
      unobserve() {}
      disconnect() {}
    });
    const tree = (id: string) => (
      <>
        <TopBarRouteExtensionHost />
        <TopBarRouteExtension key={id}><div>{id}</div></TopBarRouteExtension>
      </>
    );
    const { rerender, unmount } = render(tree("first"));
    const style = document.documentElement.style;
    expect(style.getPropertyValue("--top-shell-extension-h")).toBe("84px");
    const write = vi.spyOn(style, "setProperty");
    rerender(tree("next"));
    expect(style.getPropertyValue("--top-shell-extension-h")).toBe("84px");
    expect(write).not.toHaveBeenCalledWith("--top-shell-extension-h", expect.anything());
    expect(rect).not.toHaveBeenCalled();
    unmount();
    expect(style.getPropertyValue("--top-shell-extension-h")).toBe("0px");
  });
});
