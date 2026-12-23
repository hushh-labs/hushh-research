import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

vi.mock("@/lib/consent/use-consent-pending-summary-count", () => ({
  useConsentPendingSummaryCount: () => null,
}));

import { OneAgentRoster } from "@/components/dashboard/one-agent-roster";

afterEach(() => {
  window.localStorage.removeItem("hushh:one-agent-roster-view");
});

it("retains the Messages SVG as unread counts change in grid and list views", () => {
  const roster = (count: number) => (
    <OneAgentRoster capabilityStatusById={{}} messagesUnreadCount={count} />
  );
  const { rerender } = render(roster(1));
  const glyph = () => screen.getByTestId("one-agent-icon-messages").querySelector("svg");
  const messages = () => within(screen.getByRole("link", { name: "Open Messages" }));
  expect(messages().getByText("1")).toBeInTheDocument();

  for (const [view, count] of [["grid", 2], ["list", 3]] as const) {
    fireEvent.click(screen.getByLabelText(`Show agent ${view} view`));
    expect(screen.getByTestId(`one-agents-${view}`)).toBeInTheDocument();
    const before = glyph();
    expect(before).not.toBeNull();
    rerender(roster(count));
    expect(messages().getByText(String(count))).toBeInTheDocument();
    expect(glyph()).toBe(before);
  }
});
