// @vitest-environment jsdom
import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";

import { AppPageShell } from "@/components/app-ui/app-page-shell";
import { RetainedTabActiveProvider } from "@/components/app-ui/retained-tab-activity-context";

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
});
