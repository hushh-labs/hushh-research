import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { SubscriptionProposal } from "../subscription-proposal";
import { SubscriptionRecords } from "../subscription-records";
import { apiJson } from "@/lib/services/api-client";

vi.mock("@/lib/services/api-client", () => ({ apiJson: vi.fn() }));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

it("keeps proposed terms local and invalidates the preview when the owner edits them", () => {
  render(<SubscriptionProposal expanded />);
  const submit = screen.getByRole("button", { name: "Preview my terms" });
  fireEvent.change(screen.getByLabelText("Preference to offer"), {
    target: { value: "Repairable audio gear" },
  });
  fireEvent.change(screen.getByLabelText("Buyer you would consider"), {
    target: { value: "A buyer I choose" },
  });
  const price = screen.getByLabelText("Monthly asking price (USD)");
  fireEvent.change(price, { target: { value: "-1" } });
  expect(submit).toBeDisabled();
  fireEvent.change(price, { target: { value: "2.50" } });
  fireEvent.click(submit);
  expect(screen.getByText(/Private proposal.*\$2.50 per month/)).toBeVisible();
  expect(
    screen.getByText("Recommend offers matching this preference"),
  ).toBeVisible();
  fireEvent.change(price, { target: { value: "7" } });
  expect(screen.queryByText(/Private proposal/)).toBeNull();
  expect(apiJson).not.toHaveBeenCalled();
});

it("loads actual records on demand and requires confirmation before stopping access", async () => {
  const subscription = {
    subscription_id: "123",
    consent_request_id: "grant",
    subscriber_id: "named-buyer",
    piece_ref: "preference:product",
    scope: "attr.shopping.preferences.product",
    cadence: "monthly",
    price_amount_cents: 250,
    price_currency: "USD",
    term_ends_at: "2027-01-28T12:00:00Z",
    status: "active",
  };
  vi.mocked(apiJson)
    .mockResolvedValueOnce({ report: [{ subscription, flows: [] }] })
    .mockResolvedValueOnce({
      subscription: { ...subscription, status: "revoked" },
      backing_grant: { message: "Original consent remains active." },
    });
  render(<SubscriptionRecords token="owner" />);
  expect(apiJson).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "View my subscriptions" }),
  );
  fireEvent.click(await screen.findByText("named-buyer · active"));
  fireEvent.click(screen.getByRole("button", { name: "Stop subscription" }));
  fireEvent.click(screen.getByRole("button", { name: "Keep subscription" }));
  expect(apiJson).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole("button", { name: "Stop subscription" }));
  fireEvent.click(screen.getByRole("button", { name: "Confirm stop" }));
  expect(await screen.findByText("named-buyer · revoked")).toBeVisible();
  expect(screen.getByRole("status")).toHaveTextContent(
    "Original consent remains active.",
  );
  expect(apiJson).toHaveBeenLastCalledWith(
    "/api/one/shopping/subscriptions/123/stop",
    {
      headers: { Authorization: "Bearer owner" },
      cache: "no-store",
      method: "POST",
    },
  );
});
