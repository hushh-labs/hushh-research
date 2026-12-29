import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ShoppingBuyerRequests } from "../buyer-requests";
import { OneMarketplaceService } from "@/lib/one-marketplace/service";

vi.mock("@/lib/one-marketplace/service", () => ({
  OneMarketplaceService: { listRequests: vi.fn() },
}));
vi.mock("../owner-terms", () => ({
  OwnerTerms: ({
    requestId,
    expectedScope,
  }: {
    requestId: string;
    expectedScope: string;
  }) => (
    <p>
      {requestId} {expectedScope}
    </p>
  ),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const request = {
  id: "r1",
  domain: "shopping",
  ownerUserId: "owner",
  buyerUserId: "buyer",
  buyerLabel: "Buyer A",
  sliceName: "Durable goods",
  status: "pending" as const,
  metadata: {
    request_source: "marketplace",
    machine_scope: "attr.shopping.preferences.durability.*",
  },
};
it("shows authenticated pending shopping requests on demand and forwards exact scope for verification", async () => {
  vi.mocked(OneMarketplaceService.listRequests).mockResolvedValue([
    request,
    { ...request, id: "r2", status: "denied" },
    { ...request, id: "r3", buyerUserId: "owner" },
    {
      ...request,
      id: "r4",
      metadata: { ...request.metadata, machine_scope: "attr.shopping.*" },
    },
  ]);
  render(<ShoppingBuyerRequests token="owner-token" />);
  expect(OneMarketplaceService.listRequests).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: /Check buyer/ }));
  fireEvent.click(await screen.findByRole("button", { name: /Buyer A/ }));
  expect(
    screen.getByText("r1 attr.shopping.preferences.durability.*"),
  ).toBeVisible();
  expect(OneMarketplaceService.listRequests).toHaveBeenCalledWith({
    vaultOwnerToken: "owner-token",
    role: "owner",
    status: "pending",
  });
});
it("distinguishes a failed request from an empty owner inbox", async () => {
  vi.mocked(OneMarketplaceService.listRequests)
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce([]);
  render(<ShoppingBuyerRequests token="owner-token" />);
  const button = screen.getByRole("button", { name: /Check buyer/ });
  fireEvent.click(button);
  expect(await screen.findByText(/could not be loaded/)).toBeVisible();
  fireEvent.click(button);
  expect(await screen.findByText(/No pending requests/)).toBeVisible();
});
