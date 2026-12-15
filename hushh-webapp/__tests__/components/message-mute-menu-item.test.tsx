import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { MessageMuteMenuItem } from "@/components/direct-messages/message-mute-menu-item";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const api = vi.hoisted(() => ({ get: vi.fn(), setMuted: vi.fn() }));
vi.mock("@/lib/services/direct-message-preferences-service", () => ({ DirectMessagePreferencesService: api }));

function view(conversationId = "chat", getIdToken = async () => "owner-token") {
  return <DropdownMenu open><DropdownMenuTrigger>Chat options</DropdownMenuTrigger><DropdownMenuContent>
    <MessageMuteMenuItem ownerId="alice" conversationId={conversationId} getIdToken={getIdToken} />
  </DropdownMenuContent></DropdownMenu>;
}

beforeEach(() => {
  vi.resetAllMocks(); publishValidatedAuthSessionOwner("alice");
  api.get.mockResolvedValue({ conversationId: "chat", muted: false });
  api.setMuted.mockResolvedValue({ conversationId: "chat", muted: true });
});
afterEach(() => { cleanup(); publishValidatedAuthSessionOwner(null); });

it("confirms a saved mute, coalesces taps and reloads it on reopening", async () => {
  let finish!: (value: { conversationId: string; muted: boolean }) => void;
  api.setMuted.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
  const first = render(view());
  const mute = await screen.findByRole("menuitem", { name: "Mute chat" });
  fireEvent.click(mute); fireEvent.click(mute);
  await waitFor(() => expect(api.setMuted).toHaveBeenCalledTimes(1));
  expect(screen.getByRole("menuitem", { name: "Saving notifications…" })).toHaveAttribute("data-disabled");
  await act(async () => finish({ conversationId: "chat", muted: true }));
  expect(await screen.findByRole("menuitem", { name: "Unmute chat" })).toBeVisible();
  first.unmount(); api.get.mockResolvedValueOnce({ conversationId: "chat", muted: true });
  render(view());
  expect(await screen.findByRole("menuitem", { name: "Unmute chat" })).toBeVisible();
  expect(api.get).toHaveBeenCalledTimes(2);
});

it("reads again after an uncertain write instead of inventing an unmuted state", async () => {
  api.setMuted.mockRejectedValueOnce(new Error("transport interrupted"));
  render(view());
  fireEvent.click(await screen.findByRole("menuitem", { name: "Mute chat" }));
  const retry = await screen.findByRole("menuitem", { name: "Retry chat notifications" });
  expect(screen.queryByRole("menuitem", { name: "Mute chat" })).toBeNull();
  api.get.mockResolvedValueOnce({ conversationId: "chat", muted: true });
  fireEvent.click(retry);
  expect(await screen.findByRole("menuitem", { name: "Unmute chat" })).toBeVisible();
  expect(api.setMuted).toHaveBeenCalledTimes(1);
});

it("keeps failed initial reads unknown and retries without a setter", async () => {
  api.get.mockRejectedValueOnce(new Error("unavailable"));
  render(view());
  fireEvent.click(await screen.findByRole("menuitem", { name: "Retry chat notifications" }));
  expect(await screen.findByRole("menuitem", { name: "Mute chat" })).toBeVisible();
  expect(api.setMuted).not.toHaveBeenCalled();
});

it.each(["account", "vault"])("retires a held token before a write on %s change", async boundary => {
  let release!: (token: string) => void;
  const getToken = vi.fn().mockResolvedValueOnce("token").mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  render(view("chat", getToken));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Mute chat" }));
  await waitFor(() => expect(getToken).toHaveBeenCalledTimes(2));
  act(() => { if (boundary === "account") publishValidatedAuthSessionOwner("bob"); else advanceVaultSessionEpoch(); });
  await act(async () => release("late-token"));
  expect(api.setMuted).not.toHaveBeenCalled();
  expect(screen.getByRole("menuitem", { name: "Chat settings unavailable" })).toHaveAttribute("data-disabled");
});

it("ignores an old chat read after changing conversations", async () => {
  let release!: (value: { conversationId: string; muted: boolean }) => void;
  api.get.mockReturnValueOnce(new Promise(resolve => { release = resolve; }));
  const current = render(view());
  await waitFor(() => expect(api.get).toHaveBeenCalledTimes(1));
  api.get.mockResolvedValueOnce({ conversationId: "new-chat", muted: true });
  current.rerender(view("new-chat"));
  expect(await screen.findByRole("menuitem", { name: "Unmute chat" })).toBeVisible();
  await act(async () => release({ conversationId: "chat", muted: false }));
  expect(screen.queryByRole("menuitem", { name: "Mute chat" })).toBeNull();
});
