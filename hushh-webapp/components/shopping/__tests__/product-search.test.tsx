import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { ProductSearch } from "../product-search";
import { ApiService } from "@/lib/services/api-service";

const cache = vi.hoisted(() => ({ restored: null as unknown }));
const session = vi.hoisted(() => ({ capture: () => () => true }));
vi.mock("@/components/consent/use-commerce-session", () => ({ useCommerceSession: () => session }));
vi.mock("@/lib/cache/use-sealed-display", () => ({ useSealedDisplay: (_owner: string, _key: string, live: unknown) => live ?? cache.restored }));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: vi.fn() } }));
afterEach(() => { cleanup(); cache.restored = null; vi.resetAllMocks(); });
const pod = vi.mocked(ApiService.ownerPodRequest);
const result = { status: "found", checkedAt: "2026-09-18T11:00:00Z", source: "store.example", partial: false,
  offers: [{ product: "Camping kettle", variant: "Steel", retailer: "store.example", url: "https://store.example/products/kettle?variant=14", cents: 13500 }] };
async function openSearch() {
  pod.mockResolvedValueOnce(Response.json({ catalogs: [{ id: "outdoors", label: "Outdoor shop" }] }));
  render(<ProductSearch ownerId="owner" />);
  fireEvent.click(screen.getByRole("button", { name: "Search products" }));
  fireEvent.change(await screen.findByLabelText("Product"), { target: { value: "camping kettle" } });
  await waitFor(() => expect(screen.getByRole("button", { name: "Check prices" })).toBeEnabled());
}

it("quotes the returned variant and computes an optional reward locally", async () => {
  await openSearch();
  fireEvent.change(screen.getByLabelText("Your card reward (%)"), { target: { value: "2" } });
  pod.mockResolvedValueOnce(Response.json(result));
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(await screen.findByRole("link", { name: "Camping kettle" })).toHaveAttribute("href", result.offers[0].url);
  expect(screen.getByText(/Estimated reward \$2.70/)).toBeVisible();
  expect(pod.mock.calls[1][0]).toBe("shopping/search");
  expect(pod.mock.calls[1][1]?.body).toBe(JSON.stringify({ product: "camping kettle", catalog: "outdoors", budget_cents: null }));
  expect(pod.mock.calls[1][1]?.headers).toEqual({ "Content-Type": "application/json" });
  pod.mockRejectedValueOnce(new Error("retailer offline"));
  fireEvent.click(screen.getByRole("button", { name: "Check again" }));
  expect(await screen.findByText(/Showing the last check/)).toBeVisible();
  expect(screen.getByRole("link", { name: "Camping kettle" })).toBeVisible();
});
it("rejects an off-origin merchant link and allows a fresh search", async () => {
  await openSearch();
  pod.mockResolvedValueOnce(Response.json({ ...result, offers: [{ ...result.offers[0], url: "https://wrong.example/checkout" }] }));
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(await screen.findByText(/Could not verify/)).toBeVisible();
  expect(screen.queryByRole("link", { name: "Camping kettle" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Search products" }));
  pod.mockResolvedValueOnce(Response.json({ ...result, status: "no_match", offers: [] }));
  fireEvent.click(screen.getByRole("button", { name: "Check prices" }));
  expect(await screen.findByText(/No available matches/)).toBeVisible();
});

it("paints restored prices without permitting merchant navigation or replaying a saved query", async () => {
  cache.restored = {query: {product: "old query", catalog: "outdoors", budget_cents: null}, result, rewardRate: "99"};
  render(<ProductSearch ownerId="owner" />);
  expect(screen.getByText("Camping kettle")).toBeVisible();
  expect(screen.queryByRole("link", {name:"Camping kettle"})).toBeNull();
  expect(screen.queryByRole("button", {name:"Check again"})).toBeNull();
  expect(pod).not.toHaveBeenCalled();
  pod.mockResolvedValueOnce(Response.json({catalogs:[{id:"outdoors", label:"Outdoor shop"}]}));
  fireEvent.click(screen.getByRole("button", {name:"Search products"}));
  expect(await screen.findByLabelText("Your card reward (%)")).toHaveValue(null);
  expect(screen.getByLabelText("Product")).toHaveValue("");
  fireEvent.change(screen.getByLabelText("Product"), {target:{value:"camping kettle"}});
  await waitFor(() => expect(screen.getByRole("button", {name:"Check prices"})).toBeEnabled());
  pod.mockResolvedValueOnce(Response.json(result));
  fireEvent.click(screen.getByRole("button", {name:"Check prices"}));
  expect(await screen.findByRole("link", {name:"Camping kettle"})).toHaveAttribute("href", result.offers[0]!.url);
  expect(screen.getByRole("button", {name:"Check again"})).toBeEnabled();
});
