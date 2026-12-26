// @vitest-environment jsdom
import { Activity } from "react";
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { RetainedDeckMain, RetainedTabActiveProvider } from "@/components/app-ui/retained-tab-activity-context";

describe("Retained primary tab <main> landmark uniqueness (CON-13)", () => {
  it("renders only one <main> element when inactive retained panes are mounted", () => {
    const { container } = render(
      <>
        <RetainedTabActiveProvider active={false}>
          <AppPageShell as="main">Dashboard pane</AppPageShell>
        </RetainedTabActiveProvider>
        <RetainedTabActiveProvider active={true}>
          <AppPageShell as="main">Connect pane</AppPageShell>
        </RetainedTabActiveProvider>
        <RetainedTabActiveProvider active={false}>
          <AppPageShell as="main">Feed pane</AppPageShell>
        </RetainedTabActiveProvider>
      </>,
    );

    const mains = container.querySelectorAll("main");
    expect(mains).toHaveLength(1);
    expect(mains[0]).toHaveTextContent("Connect pane");
  });

  it("preserves the same row and draft through Activity hide and reveal", () => {
    const deck = (selected: string | null) => (
      <RetainedDeckMain hidden={selected === null}>
        {["Feed", "Connect"].map(name => (
          <RetainedTabActiveProvider key={name} active={selected === name}>
            <Activity mode={selected === name ? "visible" : "hidden"}>
              <AppPageShell as="main">
                <input aria-label={name} />
              </AppPageShell>
            </Activity>
          </RetainedTabActiveProvider>
        ))}
      </RetainedDeckMain>
    );
    const view = render(deck("Feed"));
    const feed = view.getByRole("textbox", { name: "Feed" });
    (feed as HTMLInputElement).value = "Unsent";
    view.rerender(deck("Connect"));
    expect(view.container.querySelectorAll("main")).toHaveLength(1);
    expect(view.getByRole("main")).toContainElement(view.getByRole("textbox", { name: "Connect" }));
    expect(view.queryByRole("textbox", { name: "Feed" })).toBeNull();
    view.rerender(deck(null));
    expect(view.queryByRole("main")).toBeNull();
    view.rerender(deck("Feed"));
    expect(view.getByRole("textbox", { name: "Feed" })).toBe(feed);
    expect(feed).toHaveValue("Unsent");
  });
});
