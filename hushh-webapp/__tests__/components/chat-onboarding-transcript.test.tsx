import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, expect, it, vi } from "vitest";
import { FirstChatGreeting } from "@/components/agent/chat-onboarding/chat-onboarding-transcript";
import { useChatOnboarding } from "@/lib/agent/chat-onboarding/use-chat-onboarding";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const ports = vi.hoisted(() => ({
  getCachedBootstrapState: vi.fn(), bootstrapState: vi.fn(), syncOneChatOnboarding: vi.fn(), saveMergedDomain: vi.fn(),
}));
vi.mock("@/lib/services/pre-vault-user-state-service", () => ({ PreVaultUserStateService: ports }));
vi.mock("@/lib/services/pkm-write-coordinator", () => ({ PkmWriteCoordinator: ports }));
const fresh = { setupCompleted: true, oneChatOnboarding: { version: 1, firstChat: true, status: "in_progress", answered: [], skipped: ["tone", "focus"] } };
const greeting = "Hi, I'm One. What would you like to call me?";
function Chat({ owner = "a", unlocked = true, name = "One" }) {
  const controller = useChatOnboarding({ userId: owner, vaultKey: "key", vaultOwnerToken: "token", isVaultUnlocked: unlocked, displayName: name });
  return <>
    {controller.pending && <FirstChatGreeting key={owner} controller={controller} />}
    <button onClick={() => controller.acceptTask("first")}>Send task</button>
    {controller.isFirstReplyRetry("first") && <p>Retry with context</p>}
    {controller.isFirstReplyRetry("other") && <p>Wrong context</p>}
  </>;
}
beforeEach(() => {
  vi.resetAllMocks();
  ports.getCachedBootstrapState.mockReturnValue(fresh);
  ports.syncOneChatOnboarding.mockImplementation(async (_, progress) => {
    ports.getCachedBootstrapState.mockReturnValue({ ...fresh, oneChatOnboarding: progress });
  });
  ports.saveMergedDomain.mockResolvedValue({ success: true });
});
it.each(["One", "Jack", "Sam", "Custom"])("settles %s once without asking about tone", async (pick) => {
  const view = render(<Chat />);
  expect(screen.getByText(greeting)).toBeVisible();
  expect(ports.bootstrapState).not.toHaveBeenCalled();
  fireEvent.click(screen.getByText(pick));
  if (pick === "Custom") {
    const field = screen.getByRole("textbox");
    expect(field).toHaveAttribute("maxlength", "16");
    fireEvent.change(field, { target: { value: "<bad>" } });
    fireEvent.click(screen.getByText("Save name"));
    expect(screen.getByRole("alert")).toBeVisible();
    expect(ports.saveMergedDomain).not.toHaveBeenCalled();
    fireEvent.change(field, { target: { value: "Nova" } });
    fireEvent.click(screen.getByText("Save name"));
  }
  await waitFor(() => expect(ports.syncOneChatOnboarding).toHaveBeenCalledOnce());
  expect(ports.syncOneChatOnboarding).toHaveBeenCalledWith("a", expect.objectContaining({ status: "completed", answered: ["name"] }));
  expect(screen.queryByText(greeting)).toBeNull();
  if (pick === "One") expect(ports.saveMergedDomain).not.toHaveBeenCalled();
  else {
    const { build, userId } = ports.saveMergedDomain.mock.calls[0][0];
    expect(userId).toBe("a");
    const data = { communication_preferences: { tone: "warm" } };
    const { domainData } = build({ currentDomainData: data });
    expect(domainData).toEqual({ ...data, _private_agent_preferences: { display_name: pick === "Custom" ? "Nova" : pick } });
    expect(build({ currentDomainData: domainData }).unchanged).toBe(true);
    expect(() => build({ currentDomainData: { _private_agent_preferences: { display_name: "Existing" } } })).toThrow();
  }
  view.unmount();
  render(<Chat />);
  expect(screen.queryByText(greeting)).toBeNull();
});
it("a task completes once and never writes identity or nags on remount", () => {
  const view = render(<Chat />);
  fireEvent.click(screen.getByText("Send task"));
  fireEvent.click(screen.getByText("Send task"));
  view.unmount();
  render(<Chat />);
  expect(ports.syncOneChatOnboarding).toHaveBeenCalledOnce();
  expect(ports.saveMergedDomain).not.toHaveBeenCalled();
  expect(screen.queryByText(greeting)).toBeNull();
});
it.each([{ unlocked: false }, { owner: "" }, { owner: "b" }, { name: "Existing" }])(
  "keeps retry context only for the original reply in this unlocked session (%j)", (props) => {
    const view = render(<Chat />);
    fireEvent.click(screen.getByText("Send task"));
    expect(screen.getByText("Retry with context")).toBeVisible();
    expect(screen.queryByText("Wrong context")).toBeNull();
    view.rerender(<Chat {...props} />);
    expect(screen.queryByText("Retry with context")).toBeNull();
    expect(ports.syncOneChatOnboarding).toHaveBeenCalledOnce();
  },
);
it("ignores saved names and clears drafts at lock, logout and account switch", () => {
  const view = render(<Chat name="Existing" />);
  expect(screen.queryByText(greeting)).toBeNull();
  for (const props of [{ unlocked: false }, { owner: "" }, { owner: "b" }]) {
    view.rerender(<Chat />);
    fireEvent.click(screen.getByText("Custom"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Private" } });
    view.rerender(<Chat {...props} />);
    expect(screen.queryByRole("textbox")).toBeNull();
  }
  expect(ports.syncOneChatOnboarding).not.toHaveBeenCalled();
});
it("does not settle failed saves or publish after revocation", async () => {
  ports.saveMergedDomain.mockResolvedValueOnce({ success: false });
  render(<Chat />);
  fireEvent.click(screen.getByText("Sam"));
  await screen.findByRole("alert");
  advanceVaultSessionEpoch();
  fireEvent.click(screen.getByText("Jack"));
  expect(ports.saveMergedDomain).toHaveBeenCalledOnce();
  expect(ports.syncOneChatOnboarding).not.toHaveBeenCalled();
});
it("settles a task sent before the shared bootstrap returns", async () => {
  ports.getCachedBootstrapState.mockReturnValue(null);
  ports.bootstrapState.mockResolvedValue(fresh);
  render(<Chat />);
  fireEvent.click(screen.getByText("Send task"));
  await waitFor(() => expect(ports.syncOneChatOnboarding).toHaveBeenCalledOnce());
  expect(screen.queryByText(greeting)).toBeNull();
});
it("ignores late bootstrap responses from a previous account", async () => {
  ports.getCachedBootstrapState.mockImplementation((owner) => owner === "a" ? null : { setupCompleted: true });
  ports.bootstrapState.mockResolvedValue(fresh);
  const view = render(<Chat />);
  view.rerender(<Chat owner="b" />);
  fireEvent.click(screen.getByText("Send task"));
  await Promise.resolve();
  expect(ports.syncOneChatOnboarding).not.toHaveBeenCalled();
});
it("blocks repeated taps while saving", async () => {
  ports.saveMergedDomain.mockImplementation(() => new Promise(() => {}));
  render(<Chat />);
  fireEvent.click(screen.getByText("Jack"));
  expect(screen.getByText("Sam")).toBeDisabled();
  fireEvent.click(screen.getByText("Sam"));
  expect(ports.saveMergedDomain).toHaveBeenCalledOnce();
});
