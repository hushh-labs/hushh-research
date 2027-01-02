/** Confirming, cancelling and undoing a Gmail change in the real chat, while sign-in is slow or fails. */
import { fixture, resetCalendarChatFixture } from "./calendar-chat-workspace-fixture";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { AgentChatWorkspace } from "@/components/agent/agent-chat-workspace";
import { AgentDockProvider, AgentDockVoiceBoundary } from "@/components/agent/agent-dock";
import { AgentBarSurface } from "@/components/agent/agent-bar-surface";
import { publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { ApiService } from "@/lib/services/api-service";
import { EmailDeliveryError, EmailDeliveryService } from "@/lib/services/email-delivery-service";

const PROPOSAL = "gmod_abcdefghijklmnop";
const signIn = fixture.auth.user.getIdToken;

beforeEach(() => { resetCalendarChatFixture(); vi.stubEnv("NEXT_PUBLIC_ONE_NATIVE_ADK_CHAT", "1"); });
afterEach(() => {
  cleanup();
  fixture.auth.user.getIdToken = signIn;
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  publishValidatedAuthSessionPrincipal(null);
});

/** The chat with the card for moving two emails to Trash open. */
async function openCard() {
  const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
  vi.spyOn(ApiService, "ownerPodRequest").mockImplementation(async (path, init) => {
    if (path === "agent-chat/capabilities") return Response.json({ nativeAdkChatVersion: 1 });
    if (path !== "agent-chat") return Response.json({});
    return new Response(frame("start", { sessionId: JSON.parse(String(init?.body)).threadId }) +
      frame("message", { author: "one", content: { parts: [{ text: "Ready to review" }] } }) +
      frame("client_directive", { id: "clean", kind: "action", payload: {
        type: "gmail.execute_mailbox_proposal", proposalId: PROPOSAL, action: "trash", label: null,
        summary: "Move 2 emails to Trash?", confirmLabel: "Move to Trash", expiresAt: "2099-01-01T00:00:00Z",
        truncated: false, messages: [{ subject: "Sale", sender: "Shop" }, { subject: "News", sender: "Paper" }],
      } }) + frame("done", {}), { headers: { "Content-Type": "text/event-stream" } });
  });
  const change = vi.spyOn(EmailDeliveryService, "executeMailboxProposal").mockResolvedValue({
    action: "trash", count: 2, undo: { proposalId: "gmod_undo_1", expiresAt: new Date(Date.now() + 60_000).toISOString(), count: 2, action: "trash" },
  });
  render(<AgentDockProvider><AgentDockVoiceBoundary><AgentBarSurface /></AgentDockVoiceBoundary><AgentChatWorkspace /></AgentDockProvider>);
  fireEvent.change(await screen.findByRole("textbox", { name: "Message One" }), { target: { value: "Clean up my inbox" } });
  fireEvent.click(screen.getByRole("button", { name: "Send message" }));
  await screen.findByTestId("specialist-directive-confirm");
  await waitFor(() => expect(screen.queryByRole("button", { name: "Stop One" })).toBeNull());
  const confirm = () => screen.getByTestId("specialist-directive-confirm");
  await waitFor(() => expect(confirm()).toBeEnabled());
  return { change, confirm };
}

function slowSignIn() {
  const auth = Promise.withResolvers<string>();
  fixture.auth.user.getIdToken = () => auth.promise;
  return auth;
}

describe("a Gmail change in chat", { timeout: 20_000 }, () => {
  it("sends nothing once it is cancelled while sign-in is slow", async () => {
    const { change, confirm } = await openCard();
    const auth = slowSignIn();
    fireEvent.click(confirm());
    expect(confirm()).toBeDisabled();
    fireEvent.click(screen.getByTestId("specialist-directive-cancel"));
    expect(screen.queryByTestId("specialist-directive-confirm")).toBeNull();
    await act(async () => auth.resolve("late-token"));
    expect(change).not.toHaveBeenCalled();
    expect(screen.queryByText(/Moved 2 emails/)).toBeNull();
  });

  it("is sent once, however often Confirm is tapped", async () => {
    const { change, confirm } = await openCard();
    const auth = slowSignIn();
    const button = confirm();
    // Both taps land before the screen has drawn the button as busy.
    act(() => { button.click(); button.click(); });
    fireEvent.click(button);
    await act(async () => auth.resolve("token"));
    await screen.findByText("Moved 2 emails to Trash.");
    expect(change).toHaveBeenCalledExactlyOnceWith({
      firebaseIdToken: "token", vaultOwnerToken: "test-owner-token", proposalId: PROPOSAL });
  });

  it("keeps the card when sign-in fails, and can be confirmed again", async () => {
    const { change, confirm } = await openCard();
    fixture.auth.user.getIdToken = async () => { throw new Error("offline"); };
    await act(async () => { fireEvent.click(confirm()); });
    expect(await screen.findByText("This didn’t reach Gmail, so nothing changed. Try again.")).toBeVisible();
    expect(change).not.toHaveBeenCalled();
    fixture.auth.user.getIdToken = signIn;
    await waitFor(() => expect(confirm()).toBeEnabled());
    await act(async () => { fireEvent.click(confirm()); });
    await screen.findByText("Moved 2 emails to Trash.");
    expect(change).toHaveBeenCalledOnce();
  });

  it("sends nothing when the vault locks while sign-in is slow", async () => {
    const { change, confirm } = await openCard();
    const auth = slowSignIn();
    fireEvent.click(confirm());
    fixture.tokenAccess.available = false;
    await act(async () => auth.resolve("token"));
    expect(change).not.toHaveBeenCalled();
    expect(await screen.findByText("Vault access expired. Unlock again to continue.")).toBeVisible();
  });

  it("offers Undo again only when Gmail was never asked", async () => {
    const { change, confirm } = await openCard();
    await act(async () => { fireEvent.click(confirm()); });
    const undo = () => screen.findByRole("button", { name: /^Undo/ });
    fixture.auth.user.getIdToken = async () => { throw new Error("offline"); };
    fireEvent.click(await undo());
    expect(await screen.findByText("This didn’t reach Gmail, so nothing changed. Try again.")).toBeVisible();
    expect(change).toHaveBeenCalledOnce();
    fixture.auth.user.getIdToken = signIn;
    change.mockRejectedValueOnce(new EmailDeliveryError("?", 502, "GMAIL_MAILBOX_OUTCOME_UNKNOWN"));
    fireEvent.click(await undo());
    expect(await screen.findByText(/The restore wasn’t confirmed/)).toBeVisible();
    expect(screen.queryByRole("button", { name: /^Undo/ })).toBeNull();
    expect(change).toHaveBeenCalledTimes(2);
  });

  it("puts back the emails it moved to Trash", async () => {
    const { change, confirm } = await openCard();
    await act(async () => { fireEvent.click(confirm()); });
    change.mockResolvedValueOnce({ action: "untrash", count: 2 });
    fireEvent.click(await screen.findByRole("button", { name: "Undo: Trash 2 emails" }));
    expect(await screen.findByText("Restored 2 emails from Trash.")).toBeVisible();
    expect(change).toHaveBeenLastCalledWith(expect.objectContaining({ proposalId: "gmod_undo_1" }), expect.any(Function));
  });

  it.each(["the chat is left", "the vault locks"])(
    "undoes nothing when %s while sign-in is slow", async (what) => {
      const { change, confirm } = await openCard();
      await act(async () => { fireEvent.click(confirm()); });
      const undo = await screen.findByRole("button", { name: /^Undo/ });
      const auth = slowSignIn();
      fireEvent.click(undo);
      if (what === "the chat is left") {
        fireEvent.click(screen.getByRole("button", { name: "Open chat history" }));
        fireEvent.click(await screen.findByRole("button", { name: "Create new chat" }));
        await waitFor(() => expect(undo).not.toBeInTheDocument());
      } else fixture.tokenAccess.available = false;
      await act(async () => auth.resolve("late-token"));
      expect(change).toHaveBeenCalledOnce();
    });
});
