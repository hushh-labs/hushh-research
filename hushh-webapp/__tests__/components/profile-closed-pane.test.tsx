import { act, render, screen } from "@testing-library/react";
import { memo } from "react";
import { flushSync } from "react-dom";
import { expect, it } from "vitest";

import { CatchUpLater } from "@/components/profile/profile-workspace-page";

const Row = memo(function Row({ status }: { status: string }) { return <p>{status}</p>; });
const pane = (closed: boolean, status: string) => <CatchUpLater closed={closed}><Row status={status} /></CatchUpLater>;

// Guards: a status change behind the closed Profile pane never blocks a tap.
it("draws a closed pane after the update that woke it, and an open one with it", () => {
  const view = render(pane(true, "loading"));
  act(() => {
    flushSync(() => view.rerender(pane(true, "connected")));
    expect(screen.queryByText("connected")).toBeNull();
  });
  expect(screen.getByText("connected")).toBeTruthy();
  act(() => {
    flushSync(() => view.rerender(pane(false, "live")));
    expect(screen.getByText("live")).toBeTruthy();
  });
});
