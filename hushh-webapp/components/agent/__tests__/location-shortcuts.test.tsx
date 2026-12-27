// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { parseMainLocationProposal } from "@/lib/agent/main-chat-location-contract";
import { LocationChatActionPanel } from "../location-chat-action-panel";

vi.mock("@/components/agent/location-chat-action/location-chat-workspace", () => ({
  LocationChatWorkspace: ({ mode }: { mode: string }) => <p>Inline workspace {mode}</p>,
}));

const offer = { type: "location.chat_action", action: "share_options", showShortcuts: true,
  id: "cc159fb2-5dc1-4d79-9284-a98c0f4cdcba" };
const proposal = parseMainLocationProposal(offer)!;
const props = { proposal, ownerId: "owner", token: null, allowReview: true, onUnlock: vi.fn() };

afterEach(cleanup);

it("cannot carry a target, an automatic action or extra terms into Location shortcuts", () => {
  expect(parseMainLocationProposal({ ...offer, people: ["Asha"] })).toBeNull();
  expect(parseMainLocationProposal({ ...offer, autoExecute: true })).toBeNull();
  expect(parseMainLocationProposal({ ...offer, action: "sos_review" })).toBeNull();
  expect(parseMainLocationProposal({ ...offer, durationHours: 1, placeOp: "delete" })).toEqual(proposal);
  expect(parseMainLocationProposal({ ...offer, showShortcuts: false })?.showShortcuts).toBeUndefined();
});

it.each(["Share", "Request", "Circles", "Places"])("opens a guarded %s flow without granting access", async label => {
  render(<LocationChatActionPanel {...props} />);
  expect(screen.getAllByRole("button")).toHaveLength(4);
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(screen.queryByRole("region", { name: "Location shortcuts" })).toBeNull();
  expect(await screen.findByRole("button", { name: /unlock/i })).toBeTruthy();
  expect(props.onUnlock).not.toHaveBeenCalled();
});

it("disables interaction on paused, historical and settled menus", () => {
  const view = render(<LocationChatActionPanel {...props} paused />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<LocationChatActionPanel {...props} allowReview={false} />);
  expect(screen.queryByRole("button")).toBeNull();
  view.rerender(<LocationChatActionPanel {...props} persistedSettlement={{ status: "done" }} />);
  expect(screen.queryByRole("button")).toBeNull();
});

it.each([["Circles", "circles"], ["Places", "saved_places"]])("opens only the chosen %s workspace", async (label, mode) => {
  render(<LocationChatActionPanel {...props} token="session" vaultKey="unlocked" />);
  fireEvent.click(screen.getByRole("button", { name: label }));
  expect(await screen.findByText("Inline workspace " + mode)).toBeTruthy();
});

it.each([["Share", "share_options"], ["Request", "ask"]])("starts the %s picker with no audience", async (label, action) => {
  const continuation = vi.fn();
  render(<LocationChatActionPanel {...props} token="session" onContinuationChange={continuation} />);
  fireEvent.click(screen.getByRole("button", { name: label }));
  await vi.waitFor(() => expect(continuation).toHaveBeenCalledWith(proposal.id,
    expect.objectContaining({ action, people: [], circles: [] })));
});
