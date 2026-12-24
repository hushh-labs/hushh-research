import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

import { MarketplaceChatMessageList } from "@/components/one-marketplace/marketplace-chat-message-list";

vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

describe("MarketplaceChatMessageList", () => {
  it("contains wide assistant tables, filters unsafe links and leaves user text literal", () => {
    render(
      <MarketplaceChatMessageList
        busy={false}
        messages={[
          { id: "1", role: "user", text: "**Compare**" },
          {
            id: "2",
            role: "assistant",
            text: [
              "| Listing | Price |",
              "| --- | --- |",
              `| ${"A".repeat(100)} | $25 |`,
              "",
              "[Seller](https://example.com/shop) or [Blocked](javascript:alert)",
            ].join("\n"),
          },
        ]}
      />,
    );

    expect(screen.getByText("**Compare**")).toBeInTheDocument();
    const table = screen.getByRole("region", { name: "Table" });
    expect(table).toHaveClass("max-w-full", "overflow-x-auto");
    expect(screen.getByRole("link", { name: "Seller" })).toHaveAttribute("rel", "noopener noreferrer");
    expect(screen.getByText("Blocked").closest("a")).toBeNull();
  });

  it("keeps earlier answers intact during the next request", () => {
    render(
      <MarketplaceChatMessageList
        busy
        messages={[
          { id: "1", role: "assistant", text: "Item code __blue" },
          { id: "2", role: "user", text: "How much?" },
        ]}
      />,
    );
    expect(screen.getByText("Item code __blue")).toBeInTheDocument();
    expect(screen.getByTestId("marketplace-chat-typing")).toBeInTheDocument();
  });

  it("keeps retry available after a failed reply", () => {
    const onRetry = vi.fn();
    render(
      <MarketplaceChatMessageList
        busy={false}
        messages={[{ id: "1", role: "assistant", text: "Failed", errored: true }]}
        onRetry={onRetry}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });
});
