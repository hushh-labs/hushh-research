// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { loadChatSosReview, sendChatSos, type ChatSosReview } from "@/lib/one-location/chat-sos";
import { OneLocationService } from "@/lib/one-location/service";
import { LocationChatSafety } from "../location-chat-safety";

vi.mock("@/lib/one-location/chat-sos", () => ({
  loadChatSosReview: vi.fn(),
  sendChatSos: vi.fn(),
}));
vi.mock("@/lib/one-location/service", () => ({
  OneLocationService: { captureCurrentPosition: vi.fn() },
}));
vi.mock("@/lib/one-location/one-location-state-events", () => ({
  subscribeToOneLocationStateChanges: () => () => {},
}));

const props = { action: "sos_review", ownerId: "owner", token: "fixture", allowReview: true } as const;
const empty: ChatSosReview = {
  ownerId: props.ownerId, generation: 0, contactUserIds: [], recipients: [], activeGrants: [], incident: null,
};
const person = {
  userId: "contact", displayName: "Sam", phoneVerified: true, keyAlgorithm: "ECDH-P256-AES256-GCM",
  canReceiveLocation: true, keyId: "fixture", publicKeyJwk: { kty: "EC" },
};

afterEach(() => {
  vi.useRealTimers();
  vi.clearAllMocks();
});

it("offers only preview and recovery when the roster is empty even with a stale recipient", async () => {
  vi.mocked(loadChatSosReview).mockResolvedValueOnce({ ...empty, recipients: [person] });
  const text = vi.fn();
  render(<LocationChatSafety {...props} onConversationText={text} />);
  expect(await screen.findByRole("link", { name: "Dial 112" })).toHaveAttribute("href", "tel:112");
  expect(text).toHaveBeenLastCalledWith(expect.stringContaining("Safe preview. No alert will be sent."));
  expect(screen.queryByRole("button", { name: /send/i })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(text).toHaveBeenLastCalledWith("Cancelled.");
  expect(OneLocationService.captureCurrentPosition).not.toHaveBeenCalled();
  expect(sendChatSos).not.toHaveBeenCalled();
});

it("bounds a stalled review and ignores its late result after retry", async () => {
  vi.useFakeTimers();
  let resolve!: (review: ChatSosReview) => void;
  vi.mocked(loadChatSosReview)
    .mockReturnValueOnce(new Promise(done => { resolve = done; }))
    .mockResolvedValueOnce(empty);
  const text = vi.fn();
  render(<LocationChatSafety {...props} onConversationText={text} />);
  expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await act(async () => { await vi.advanceTimersByTimeAsync(15_000); });
  expect(loadChatSosReview).toHaveBeenCalledTimes(1);
  await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Try again" })); });
  expect(loadChatSosReview).toHaveBeenCalledTimes(2);
  await act(async () => { resolve({ ...empty, contactUserIds: [person.userId], recipients: [person] }); });
  expect(text).toHaveBeenLastCalledWith(expect.stringContaining("Safe preview"));
  expect(sendChatSos).not.toHaveBeenCalled();
});

it("can leave an unresolved send without claiming it was cancelled or replaying it", async () => {
  vi.mocked(loadChatSosReview).mockResolvedValueOnce({ ...empty, contactUserIds: [person.userId], recipients: [person] });
  vi.mocked(sendChatSos).mockReturnValueOnce(new Promise(() => {}));
  const text = vi.fn();
  render(<LocationChatSafety {...props} onConversationText={text} />);
  fireEvent.click(await screen.findByRole("button", { name: "Send Save My Soul alert" }));
  await waitFor(() => expect(sendChatSos).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
  expect(text).toHaveBeenLastCalledWith(expect.stringContaining("Stopped waiting"));
  expect(vi.mocked(sendChatSos).mock.calls[0]?.[0].isCurrent?.()).toBe(false);
  expect(sendChatSos).toHaveBeenCalledTimes(1);
});
