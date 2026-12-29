import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProductSearch } from "../product-search";
import { apiJson } from "@/lib/services/api-client";

vi.mock("@/lib/services/api-client", () => ({ apiJson: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("shows the quoted variant and estimates rewards from the selected card", async () => {
  vi.mocked(apiJson).mockResolvedValue({
    status: "found",
    offers: [
      {
        product: "Steel kettle",
        variant: "Silver",
        cents: 15000,
        url: "https://store.example/products/kettle?variant=1",
      },
    ],
    cardOffers: [
      {
        id: "card",
        issuer: "Example",
        name: "Rewards",
        basisPoints: 200,
        reviewed: "2020-01-01",
        reviewUntil: "2099-01-01",
        termsUrl: "https://issuer.example/terms",
      },
    ],
  });
  render(<ProductSearch token="owner" />);
  fireEvent.change(screen.getByLabelText("Product"), {
    target: { value: "kettle" },
  });
  fireEvent.click(screen.getByRole("radio", { name: "Fellow · Kitchen" }));
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(
    await screen.findByRole("link", { name: "Steel kettle" }),
  ).toHaveAttribute("href", "https://store.example/products/kettle?variant=1");
  expect(screen.getByText(/Silver.*150.00/)).toBeVisible();
  expect(apiJson).toHaveBeenCalledWith(
    "/api/one/shopping/search",
    expect.objectContaining({
      body: JSON.stringify({
        product: "kettle",
        catalog: "kitchen",
        budget_cents: null,
      }),
    }),
  );
  fireEvent.click(screen.getByRole("radio", { name: "Example Rewards" }));
  expect(screen.getByText(/Estimated reward.*3.00/)).toBeVisible();
});

it("disables locked search and recovers from an unavailable retailer", async () => {
  const { rerender } = render(<ProductSearch token={null} />);
  expect(screen.getByRole("button", { name: "Check prices" })).toBeDisabled();
  vi.mocked(apiJson)
    .mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce({ status: "no_match" });
  rerender(<ProductSearch token="owner" />);
  fireEvent.change(screen.getByLabelText("Product"), {
    target: { value: "kettle" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(await screen.findByText(/Prices could not be verified/)).toBeVisible();
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(await screen.findByText(/No available matches/)).toBeVisible();
});
