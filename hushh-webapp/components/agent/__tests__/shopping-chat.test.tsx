import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ConnectedShoppingAnswer } from "@/components/shopping/connected-shopping-answer";
import { reading } from "@/components/shopping/chat-answer";
import type { Comparison } from "@/components/shopping/comparison";
import { AgentBubble } from "@/components/agent/workspace/agent-bubble";
import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";
import { apiJson } from "@/lib/services/api-client";

vi.mock("@/lib/services/api-client", async (original) => ({
  ...(await original<typeof import("@/lib/services/api-client")>()),
  apiJson: vi.fn(),
}));

vi.mock("next/navigation", async (original) => ({
  ...(await original<typeof import("next/navigation")>()),
  useRouter: () => ({ push: vi.fn() }),
}));

import { consumeNativeAdkFrames, createNativeAdkTurnOutput } from "@/lib/a2ui/native-adk-visual-stream";

function toolResult(name: string, status: string, partial = false) {
  const event = { author: "one", partial, content: { parts: [
    { functionResponse: { name, response: { status } } },
  ] } };
  return consumeNativeAdkFrames(createNativeAdkTurnOutput(), `data: ${JSON.stringify(event)}\n\n`).output.shoppingChecked;
}

const message: AgentMessage = {
  shoppingChecked: toolResult("compare_hd600_offers", "checked"),
  id: "retail-lookup",
  role: "assistant",
  status: "done",
  timestamp: "10:00",
  text: "Here is what the stores reported.",
};

afterEach(() => {
  cleanup();
  vi.mocked(apiJson).mockReset();
});

it("waits for the owner to request prices and handles a failed lookup", async () => {
  render(<AgentBubble message={message} vaultOwnerToken="test-owner" />);
  const check = await screen.findByRole("button", {
    name: "Check live prices",
  }, { timeout: 10000 });
  vi.mocked(apiJson).mockRejectedValueOnce(new Error("offline"));
  expect(apiJson).not.toHaveBeenCalled();
  fireEvent.click(check);
  expect(
    await screen.findByText("Prices could not be verified. Try again."),
  ).toBeVisible();
  expect(apiJson).toHaveBeenCalledWith("/api/one/shopping/hd600", {
    cache: "no-store",
    headers: { Authorization: "Bearer test-owner" },
  });
});

it("keeps shopping controls out of a user message and a locked account cannot refresh", async () => {
  const { rerender } = render(
    <AgentBubble message={{ ...message, role: "user" }} />,
  );
  expect(
    screen.queryByRole("region", { name: "Headphone price comparison" }),
  ).toBeNull();
  rerender(<AgentBubble message={message} />);
  expect(
    await screen.findByText("Unlock your vault to check live prices."),
  ).toBeVisible();
  expect(
    screen.queryByRole("button", { name: "Check live prices" }),
  ).toBeNull();
});

const snapshot: Comparison = {
  model: "Sennheiser HD 600",
  upc: "615104340459",
  checkedAt: "2026-12-28T12:00:00Z",
  listings: [
    { retailer: "Store B", url: "https://b.example/", status: "available", cents: 15000 },
    { retailer: "Store A", url: "https://a.example/", status: "available", cents: 15000 },
    { retailer: "Store C", url: "https://c.example/", status: "sold_out" },
  ],
};

it("shows both tied retailers in stable order and excludes a sold-out listing from ranking", () => {
  expect(reading(snapshot).rows.map((row) => row.retailer)).toEqual(["Store A", "Store B"]);
});

it("coalesces repeated refresh clicks and removes a previous quote after a failed refresh", async () => {
  let finish!: (data: Comparison) => void;
  const pending = new Promise<Comparison>((resolve) => { finish = resolve; });
  vi.mocked(apiJson).mockReturnValueOnce(pending).mockRejectedValueOnce(new Error("offline"));
  render(<ConnectedShoppingAnswer token="test-owner" />);
  const refresh = screen.getByRole("button", { name: "Check live prices" });
  fireEvent.click(refresh);
  fireEvent.click(refresh);
  expect(apiJson).toHaveBeenCalledTimes(1);
  await act(async () => { finish(snapshot); });
  expect(screen.getByRole("link", { name: /Store A/ })).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Check live prices" }));
  expect(await screen.findByText("Prices could not be verified. Try again.")).toBeVisible();
  expect(screen.queryByRole("link", { name: /Store A/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Check live prices" })).toBeEnabled();
});

it("shows no winning price or estimated cash back when all stores are unavailable", async () => {
  vi.mocked(apiJson).mockResolvedValueOnce({
    ...snapshot,
    listings: snapshot.listings.map(({ retailer, url }) => ({ retailer, url, status: "unavailable" })),
  });
  render(<ConnectedShoppingAnswer token="test-owner" />);
  fireEvent.click(screen.getByRole("button", { name: "Check live prices" }));
  expect(await screen.findByText("No verified price available.")).toBeVisible();
  expect(screen.queryByText(/\$[0-9]/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Card rewards" }));
  expect(screen.queryByText(/\$[0-9]/)).toBeNull();
});

it("a typed link, another tool, a partial event and a denied lookup cannot open shopping controls", () => {
  for (const shoppingChecked of [undefined, toolResult("another_tool", "checked"),
    toolResult("compare_hd600_offers", "checked", true), toolResult("compare_hd600_offers", "unlock_required")]) {
    expect(shoppingChecked).toBeUndefined();
    const view = render(<AgentBubble message={{ ...message, shoppingChecked, text: "[Prices](/one/shopping)" }} />);
    expect(screen.queryByRole("region", { name: "Headphone price comparison" })).toBeNull();
    view.unmount();
  }
  expect(apiJson).not.toHaveBeenCalled();
});
