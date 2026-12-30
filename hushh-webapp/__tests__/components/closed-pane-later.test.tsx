import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { ClosedPaneLater } from "@/components/app-ui/closed-pane-later";

const drawn: string[] = [];
function Pane({ open, text }: { open: boolean; text: string }) {
  drawn.push(`${open ? "open" : "closed"} ${text}`);
  return <p data-open={open}>{text}</p>;
}

type Now = { open: boolean; text: string; scope: string };
function owner(now: Now) {
  return (
    <ClosedPaneLater open={now.open} scope={now.scope}>
      <Pane open={now.open} text={now.text} />
    </ClosedPaneLater>
  );
}

// Guards Send in Chat, and that a closed pane never keeps another account's content on screen.
it("catches up after the owner while closed, and is live when opened, closed or given a new scope", () => {
  const view = render(owner({ open: false, text: "one", scope: "a" }));
  const change = (next: Now) => view.rerender(owner(next));
  drawn.length = 0;
  change({ open: false, text: "two", scope: "a" });
  expect(drawn).toEqual(["closed two"]);
  expect(screen.getByText("two")).toBeInTheDocument();

  change({ open: true, text: "three", scope: "a" });
  expect(screen.getByText("three")).toHaveAttribute("data-open", "true");
  change({ open: false, text: "three", scope: "a" });
  expect(screen.getByText("three")).toHaveAttribute("data-open", "false");
  change({ open: false, text: "", scope: "b" });
  expect(screen.queryByText("three")).toBeNull();
});
