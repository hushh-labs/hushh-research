import { act, render } from "@testing-library/react";
import { Activity } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PreviousPageKeeper } from "@/components/app-ui/previous-page-keeper";
import { openPageSlide, resetPageSlideForTest, slidePageAway } from "@/lib/navigation/page-slide";

// Guards private data on screen: a signed-in tab is visible under a leaving
// page only while that page moves, and never after a cancel or a vault lock.
function Shell({ route, deck = true, updated = false }: { route: boolean; deck?: boolean; updated?: boolean }) {
  return (
    <div data-testid="frame">
      {deck ? (
        <main data-retained-tab-deck="" hidden={route}>
          <div data-retained-tab-pane="dashboard" hidden={route}>
            <div data-retained-scroll-top="120">
              <div data-retained-tab-content="">
                <Activity mode={route ? "hidden" : "visible"}>
                  <div data-retained-tab-sheet="" data-testid="private">
                    <span hidden>Private</span>
                    {updated ? <p>Updated balance</p> : "Balance"}
                  </div>
                </Activity>
              </div>
            </div>
          </div>
        </main>
      ) : null}
      {route ? <div data-app-route-stage="">Wallet</div> : null}
    </div>
  );
}
const asleep = (node: HTMLElement) => node.style.display === "none";

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "requestAnimationFrame", "cancelAnimationFrame", "performance"] });
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener() {}, removeEventListener() {} }));
});
afterEach(() => { resetPageSlideForTest(); vi.useRealTimers(); vi.unstubAllGlobals(); });

it("hides the tab again when the person lets go early, and leaves nothing behind", () => {
  const view = render(<Shell route />);
  const secret = view.getByTestId("private");
  expect(asleep(secret)).toBe(true);
  const slide = openPageSlide("/one")!;
  expect(asleep(secret)).toBe(false);
  slide.move(1);
  slide.cancel();
  act(() => { vi.advanceTimersByTime(1500); });
  expect(asleep(secret)).toBe(true);
  expect(view.container.querySelector("[data-page-slide], [data-page-slide-under], [data-page-slide-shade]")).toBeNull();
  expect(view.container.querySelector<HTMLElement>("[data-app-route-stage]")!.style.transform).toBe("");
});

it("keeps a hidden Activity update visible during Back and hides it again on cancel", async () => {
  const view = render(<Shell route />);
  const sheet = view.getByTestId("private");
  const slide = openPageSlide("/one")!;
  slide.move(1);
  expect(asleep(sheet)).toBe(false);
  await act(async () => { view.rerender(<Shell route updated />); });
  expect(view.getByText("Updated balance")).toBeInTheDocument();
  expect(asleep(sheet)).toBe(false);
  expect(view.getByText("Private")).toHaveAttribute("hidden");
  slide.cancel();
  act(() => { vi.advanceTimersByTime(1500); });
  expect(sheet.style.display).toBe("none");
  expect(sheet.style.getPropertyPriority("display")).toBe("important");
});

it("leaves once, after the page is away, and hands over to React without a trace", async () => {
  const view = render(<Shell route />);
  const leave = vi.fn();
  expect(slidePageAway("/one", leave)).toBe(true);
  expect(slidePageAway("/one", leave)).toBe(true);
  expect(leave).not.toHaveBeenCalled();
  act(() => { vi.advanceTimersByTime(900); });
  expect(leave).toHaveBeenCalledTimes(1);
  await act(async () => { view.rerender(<Shell route={false} />); });
  expect(asleep(view.getByTestId("private"))).toBe(false);
  expect(view.container.querySelector("[data-page-slide], [data-page-slide-under], [data-page-slide-shade]")).toBeNull();
  expect(view.container.querySelector<HTMLElement>("main")!.style.transform).toBe("");
});

it("stops at once when the vault locks and the tabs are removed", async () => {
  const view = render(<Shell route />);
  const leave = vi.fn();
  slidePageAway("/one", leave);
  await act(async () => { view.rerender(<Shell route deck={false} />); });
  act(() => { vi.advanceTimersByTime(2000); });
  expect(leave).not.toHaveBeenCalled();
  expect(view.container.querySelector("[data-page-slide], [data-page-slide-shade]")).toBeNull();
});

it("brings the page back when the new route never arrives", () => {
  const view = render(<Shell route />);
  slidePageAway("/one", () => undefined);
  act(() => { vi.advanceTimersByTime(4000); });
  expect(asleep(view.getByTestId("private"))).toBe(true);
  expect(view.container.querySelector("[data-page-slide]")).toBeNull();
});

it("shows the page before this one only while its owner stays unlocked", () => {
  const App = ({ path, owner }: { path: string; owner: string | null }) => (
    <div>
      <PreviousPageKeeper pathname={path} search="" owner={owner} />
      <main data-retained-tab-deck="" hidden />
      <div data-app-route-stage="">
        <div data-app-scroll-root="true"><div data-app-shell-content="true"><p key={path}>{path}</p></div></div>
      </div>
    </div>
  );
  const view = render(<App path="/one/pkm" owner="a" />);
  view.rerender(<App path="/one/vault" owner="a" />);
  const slide = openPageSlide("/one/pkm");
  expect(view.container.querySelector("[data-page-slide-kept]")).toHaveTextContent("/one/pkm");
  slide!.cancel();
  act(() => { vi.advanceTimersByTime(1500); });
  view.rerender(<App path="/one/vault" owner={null} />);
  view.rerender(<App path="/one/vault" owner="a" />);
  expect(openPageSlide("/one/pkm")).toBeNull();
  expect(view.container.querySelector("[data-page-slide-kept]")).toBeNull();
});
