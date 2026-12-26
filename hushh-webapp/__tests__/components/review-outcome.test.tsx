import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";

import { ReviewOutcomes } from "@/components/agent/review-outcome";
import { readActionCards } from "@/lib/agent/chat-action-cards";
import { forgetChatCardLedger, rememberAnsweredChatCards, reviewRow, saveOutcome } from "@/lib/agent/chat-card-ledger";
import { ApiService } from "@/lib/services/api-service";

const name = "Menasri Vale";
const person = { name, relationship: "none", personRef: `cp1.${"n".repeat(80)}` };
const row = reviewRow("thread", "people-1", 0);
const again = "Review again for Menasri Vale";

function show(current = () => true) {
  const [card] = readActionCards([{ id: "people-1", tool: "app_record", payload: { names: [name] } }]);
  return render(<ReviewOutcomes card={card!} receipts={new Set()} owner="ana" thread="thread"
    current={current} opened={new Set()} onOpenConnect={vi.fn()} onPrepare={vi.fn()} onSent={vi.fn()} />);
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  forgetChatCardLedger("ana");
});

it.each(["accepted", "rejected", "cancelled", "sent"])("recovers one %s receipt without any controls", state => {
  saveOutcome("ana", row, state);
  const view = show();
  expect(screen.getByRole("status")).toHaveTextContent(name);
  expect(screen.queryByRole("button")).toBeNull();
  view.unmount();
});

it("keeps a legacy answer neutral and a newer outcome inert", () => {
  rememberAnsweredChatCards("ana", ["people-1"]);
  const first = show();
  expect(first.container.textContent).toBe("");
  first.unmount();
  rememberAnsweredChatCards("ana", [`${row}.v2.declined`]);
  show();
  expect(screen.getByText("Review unavailable")).toBeVisible();
  expect(screen.queryByRole("button")).toBeNull();
});

it.each([
  { ...person, name: "Rowan Grove" },
  { ...person, relationship: "pending_outgoing" },
  { ...person, personRef: "unverified" },
])("does not offer the wrong or unavailable recipient", async review => {
  saveOutcome("ana", row, "declined");
  vi.spyOn(ApiService, "getFirebaseIdToken").mockResolvedValue("fixture");
  const api = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(Response.json({ review }));
  show();
  fireEvent.click(screen.getByRole("button", { name: again }));
  await screen.findByText(/Couldn’t verify/);
  expect(screen.queryByTestId("connect-person-send")).toBeNull();
  expect(api).toHaveBeenCalledTimes(1);
});

it.each(["relock", "unmount", "another answer"])("drops a review after %s during token refresh", async reason => {
  saveOutcome("ana", row, "declined");
  let current = true;
  const token = Promise.withResolvers<string>();
  vi.spyOn(ApiService, "getFirebaseIdToken").mockReturnValue(token.promise);
  const api = vi.spyOn(ApiService, "apiFetch").mockResolvedValue(Response.json({ review: person }));
  const view = show(() => current);
  const button = screen.getByRole("button", { name: again });
  fireEvent.click(button);
  fireEvent.click(button);
  expect(ApiService.getFirebaseIdToken).toHaveBeenCalledOnce();
  if (reason === "relock") current = false;
  if (reason === "unmount") view.unmount();
  if (reason === "another answer") saveOutcome("ana", row, "sent");
  await act(async () => { token.resolve("fixture"); });
  expect(api).not.toHaveBeenCalled();
});
