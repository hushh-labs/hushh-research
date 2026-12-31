import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { LongListEnd, useLongList } from "@/components/app-ui/long-list";

let reach: (() => void) | null = null;
beforeEach(() => {
  reach = null;
  vi.stubGlobal("IntersectionObserver", class {
    constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
      reach = () => callback([{ isIntersecting: true }]);
    }
    observe() {}
    disconnect() { reach = null; }
  });
});
afterEach(() => vi.unstubAllGlobals());

function List({ total, owner = "a" }: { total: number; owner?: string }) {
  const rows = useLongList(total, owner);
  return <>
    <ul>{Array.from({ length: rows.count }, (_, index) => <li key={index}>{index}</li>)}</ul>
    <LongListEnd shown={rows.count} hasMore={rows.hasMore} onMore={rows.showMore} />
  </>;
}
const shown = () => screen.queryAllByRole("listitem").length;

it("opens small pages near the end, keeps them on refresh and starts again for another owner", () => {
  const view = render(<List total={50} />);
  expect(shown()).toBe(20);
  act(() => reach!());
  expect(shown()).toBe(40);
  view.rerender(<List total={52} />);
  expect(shown()).toBe(40);
  fireEvent.click(screen.getByRole("button", { name: "Show more" }));
  expect(shown()).toBe(52);
  expect(screen.queryByTestId("long-list-end")).toBeNull();
  view.rerender(<List total={50} owner="b" />);
  expect(shown()).toBe(20);
});

it("does not ask again by itself after an error", () => {
  const onMore = vi.fn();
  render(<LongListEnd shown={20} hasMore onMore={onMore} error="More could not be loaded." />);
  expect(reach).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  expect(onMore).toHaveBeenCalledTimes(1);
});
