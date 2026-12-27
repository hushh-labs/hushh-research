import { act, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ProfileStackNavigator } from "@/components/profile/profile-stack-navigator";

function mountScrollRoot(attribute: string) {
  const root = document.createElement("div");
  root.setAttribute(attribute, "true");
  const scrollTo = vi.fn((options: ScrollToOptions) => {
    root.scrollTop = options.top ?? 0;
  });
  Object.defineProperty(root, "scrollTo", {
    configurable: true,
    value: scrollTo,
  });
  document.body.append(root);
  return { root, scrollTo };
}

describe("ProfileStackNavigator", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    document
      .querySelectorAll(
        '[data-profile-pane-scroll-root="true"], [data-app-scroll-root="true"]',
      )
      .forEach((root) => root.remove());
  });

  it.each(["visible", "hidden"] as const)("slides a pushed screen in from its own side without waiting for a frame when the page is %s", visibility => {
    vi.spyOn(document, "visibilityState", "get").mockReturnValue(visibility);
    const frame = vi.spyOn(window, "requestAnimationFrame").mockReturnValue(42);
    const active = vi.fn();
    const entry = { key: "panel:connectors", title: "Connectors", content: <button>Calendar</button> };
    const view = render(<ProfileStackNavigator rootContent={<button>Root</button>} entries={[]} onActiveEntryChange={active} />);
    // The screen must have been laid out off to the side first, or the browser
    // has no starting position and the slide becomes a jump.
    const laidOutAt: Array<string | undefined> = [];
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function measure(this: HTMLElement) {
      if (this.dataset.profileStack) {
        laidOutAt.push(this.querySelector<HTMLElement>('[data-profile-stack-screen="panel:connectors"]')?.style.transform);
      }
      return new DOMRect();
    });
    view.rerender(<ProfileStackNavigator rootContent={<button>Root</button>} entries={[entry]} onActiveEntryChange={active} />);
    const panel = screen.getByText("Calendar").closest<HTMLElement>("[data-profile-stack-screen]")!;
    const root = screen.getByText("Root").closest<HTMLElement>("[data-profile-stack-screen]")!;
    expect(frame).not.toHaveBeenCalled();
    expect(laidOutAt).toEqual(["translate3d(100%, 0, 0)"]);
    expect(panel.style.transform).toBe("translate3d(0%, 0, 0)");
    expect(panel.className).toContain("--morphy-spring-route-push-duration");
    expect(panel).toHaveAttribute("data-profile-stack-active", "true");
    expect(panel).not.toHaveAttribute("inert");
    expect(panel).not.toHaveAttribute("aria-hidden");
    expect(root).toHaveAttribute("inert");
    expect(root).toHaveAttribute("aria-hidden", "true");
    expect(active).toHaveBeenLastCalledWith({ key: entry.key, title: entry.title });
    view.rerender(<ProfileStackNavigator rootContent={<button>Root</button>} entries={[]} onActiveEntryChange={active} />);
    expect(root).toHaveAttribute("data-profile-stack-active", "true");
    expect(root.className).toContain("--morphy-spring-route-pop-duration");
  });

  it("cannot prune a reopened panel from an older pop", () => {
    vi.useFakeTimers();
    const entry = { key: "security", title: "Security", content: <div>Method controls</div> };
    const detail = { key: "detail", title: "Method", content: <div>Details</div> };
    const stack = (entries: typeof entry[]) => <ProfileStackNavigator rootContent={<div>Root</div>} entries={entries} />;
    const view = render(stack([entry]));
    view.rerender(stack([]));
    view.rerender(stack([entry]));
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByText("Method controls").closest("[data-profile-stack-screen]")).toHaveAttribute("data-profile-stack-active", "true");
    view.rerender(stack([entry, detail]));
    view.rerender(stack([entry]));
    // The closing screen stays mounted while it slides away, then goes.
    expect(screen.getByText("Details")).toBeInTheDocument();
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.queryByText("Details")).toBeNull();
    expect(screen.getByText("Method controls").closest("[data-profile-stack-screen]")).toHaveAttribute("data-profile-stack-active", "true");
    view.rerender(stack([]));
    view.unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("keeps shared stack screens live when their content updates", () => {
    const { rerender } = render(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        entries={[
          {
            key: "panel:my-data",
            title: "Personal Knowledge Model",
            content: <div>Checking your saved domains</div>,
          },
        ]}
      />,
    );

    expect(screen.getByText("Checking your saved domains")).toBeTruthy();

    rerender(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        entries={[
          {
            key: "panel:my-data",
            title: "Personal Knowledge Model",
            content: <div>Financial domain ready</div>,
          },
        ]}
      />,
    );

    expect(screen.queryByText("Checking your saved domains")).toBeNull();
    expect(screen.getByText("Financial domain ready")).toBeTruthy();
  });
  it("preserves root rendering stability with empty stack entries", () => {
    render(
      <ProfileStackNavigator
        rootContent={<div>Root workspace</div>}
        entries={[]}
      />,
    );

    expect(screen.getByText("Root workspace")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /back/i })).toBeNull();
  });

  it("resets the route scroll root even while a closing Profile pane remains mounted", async () => {
    const appRoot = mountScrollRoot("data-app-scroll-root");
    const paneRoot = mountScrollRoot("data-profile-pane-scroll-root");
    const { rerender } = render(
      <ProfileStackNavigator rootContent={<div>Root</div>} entries={[]} />,
    );

    appRoot.scrollTo.mockClear();
    paneRoot.scrollTo.mockClear();
    appRoot.root.scrollTop = 96;
    paneRoot.root.scrollTop = 48;

    rerender(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        entries={[
          {
            key: "panel:security",
            title: "Security & privacy",
            content: <div>Security content</div>,
          },
        ]}
      />,
    );

    await waitFor(() => expect(appRoot.scrollTo).toHaveBeenCalledWith({
      top: 0,
      behavior: "auto",
    }));
    expect(paneRoot.scrollTo).not.toHaveBeenCalled();
  });

  it("uses the pane scroll root for in-pane Profile navigation", async () => {
    const appRoot = mountScrollRoot("data-app-scroll-root");
    const paneRoot = mountScrollRoot("data-profile-pane-scroll-root");
    const { rerender } = render(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        entries={[]}
        resetScroll={false}
      />,
    );

    appRoot.scrollTo.mockClear();
    paneRoot.scrollTo.mockClear();
    paneRoot.root.scrollTop = 48;

    rerender(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        resetScroll={false}
        entries={[
          {
            key: "panel:security",
            title: "Security & privacy",
            content: <div>Security content</div>,
          },
        ]}
      />,
    );

    await waitFor(() => expect(paneRoot.scrollTo).toHaveBeenCalledWith({
      top: 0,
      behavior: "auto",
    }));
    expect(appRoot.scrollTo).not.toHaveBeenCalled();
  });

  it("owns native detail scrolling without touching a retained web pane or Chat", () => {
    const appRoot = mountScrollRoot("data-app-scroll-root");
    const stalePane = mountScrollRoot("data-profile-pane-scroll-root");
    const nativeRoot = mountScrollRoot("data-native-feature-scroll-root");
    const activeEntry = vi.fn();
    const view = render(<ProfileStackNavigator rootContent={<div>Root</div>} entries={[]} resetScroll={false} onActiveEntryChange={activeEntry} />,
      { container: nativeRoot.root });
    activeEntry.mockClear();
    nativeRoot.scrollTo.mockClear();
    nativeRoot.root.scrollTop = 72;
    view.rerender(<ProfileStackNavigator rootContent={<div>Root</div>} resetScroll={false} onActiveEntryChange={activeEntry}
      entries={[{ key: "preferences", title: "Preferences", content: <div>Public controls</div> }]} />);
    expect(activeEntry).toHaveBeenLastCalledWith({ key: "preferences", title: "Preferences" });
    expect(nativeRoot.scrollTo).toHaveBeenCalledWith({ top: 0, behavior: "auto" });
    nativeRoot.root.scrollTop = 24;
    nativeRoot.scrollTo.mockClear();
    view.rerender(<ProfileStackNavigator rootContent={<div>Root</div>} resetScroll={false} entries={[]} onActiveEntryChange={activeEntry} />);
    expect(activeEntry).toHaveBeenLastCalledWith(null);
    expect(nativeRoot.root.scrollTop).toBe(72);
    expect(appRoot.scrollTo).not.toHaveBeenCalled();
    expect(stalePane.scrollTo).not.toHaveBeenCalled();
    nativeRoot.root.remove();
  });

  it("resets scroll to top on same-key detail drill-in via scrollKey and restores list scroll on back", async () => {
    const paneRoot = mountScrollRoot("data-profile-pane-scroll-root");
    const { rerender } = render(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        resetScroll={false}
        entries={[
          {
            key: "panel:connectors",
            scrollKey: "panel:connectors",
            title: "Connectors",
            content: <div>Connectors list</div>,
          },
        ]}
      />,
    );

    paneRoot.scrollTo.mockClear();
    paneRoot.root.scrollTop = 420;

    rerender(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        resetScroll={false}
        entries={[
          {
            key: "panel:connectors",
            scrollKey: "panel:connectors:detail:stripe",
            title: "Connectors",
            content: <div>Stripe detail</div>,
          },
        ]}
      />,
    );

    await waitFor(() =>
      expect(paneRoot.scrollTo).toHaveBeenCalledWith({
        top: 0,
        behavior: "auto",
      }),
    );

    paneRoot.root.scrollTop = 90;
    paneRoot.scrollTo.mockClear();

    rerender(
      <ProfileStackNavigator
        rootContent={<div>Root</div>}
        resetScroll={false}
        entries={[
          {
            key: "panel:connectors",
            scrollKey: "panel:connectors",
            title: "Connectors",
            content: <div>Connectors list</div>,
          },
        ]}
      />,
    );

    await waitFor(() =>
      expect(paneRoot.scrollTo).toHaveBeenCalledWith({
        top: 420,
        behavior: "auto",
      }),
    );
  });
});
