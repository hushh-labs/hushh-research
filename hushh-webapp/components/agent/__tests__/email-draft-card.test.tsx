import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";

import { EmailDraftCard } from "@/components/agent/email-draft-card";
import { getGmailEmailDraftPayload } from "@/components/agent/workspace/agent-message-transforms";
import {
  EmailDeliveryError,
  EmailDeliveryService,
} from "@/lib/services/email-delivery-service";
import { ConnectionsService } from "@/lib/services/connections-service";

vi.mock("@/lib/services/email-delivery-service", async () => {
  const actual = await vi.importActual<
    typeof import("@/lib/services/email-delivery-service")
  >("@/lib/services/email-delivery-service");
  return {
    ...actual,
    EmailDeliveryService: {
      draft: vi.fn(),
      prepare: vi.fn(),
      send: vi.fn(),
      sendStatus: vi.fn(),
      saveGmailDraft: vi.fn(),
      scheduleSend: vi.fn(),
      listScheduledSends: vi.fn(),
      cancelScheduledSend: vi.fn(),
      revealEphemeralCode: vi.fn(),
    },
  };
});

const getAuth = vi.fn().mockResolvedValue({
  firebaseIdToken: "firebase-token",
  vaultOwnerToken: "vault-owner-token",
});

describe("EmailDraftCard", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(EmailDeliveryService.draft).mockReset();
    vi.mocked(EmailDeliveryService.prepare).mockReset();
    vi.mocked(EmailDeliveryService.send).mockReset();
    vi.mocked(EmailDeliveryService.sendStatus).mockReset();
    vi.mocked(EmailDeliveryService.saveGmailDraft).mockReset();
    getAuth.mockResolvedValue({
      firebaseIdToken: "firebase-token",
      vaultOwnerToken: "vault-owner-token",
    });
    vi.spyOn(ConnectionsService, "listConnections").mockResolvedValue([]);
  });

  it("uses draft-only instructions for a reply in a verified thread", () => {
    render(<EmailDraftCard initialInstruction="Draft a reply" primaryAction="save_draft"
      initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Re: Launch", body: "Friday works.", sourceMailRef: "rs1." + "a".repeat(40) }}
      sourceBoundReply={{ send: vi.fn() }} sourceBoundEnvelope={{ to: "pat@example.com", subject: "Re: Launch" }}
      getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()} />);
    expect(screen.getByRole("heading", { name: "Reply draft" })).toBeInTheDocument();
    expect(screen.getByText(/Nothing will be sent/)).toBeInTheDocument();
    expect(screen.queryByText(/Send reply/i)).toBeNull();
    expect(screen.queryByTestId("one-email-draft-send")).toBeNull();
  });

  it("a save-only review never exposes send or schedule, even with a complete draft", () => {
    render(<EmailDraftCard initialInstruction="Draft only" primaryAction="save_draft"
      initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Launch", body: "Friday works." }}
      getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()} />);
    expect(screen.getByTestId("one-email-draft-save-gmail")).toBeEnabled();
    expect(screen.queryByTestId("one-email-draft-send")).toBeNull();
    expect(screen.queryByTestId("one-email-draft-schedule-toggle")).toBeNull();
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
  });

  it.each([
    ["pat@example.com", "Hello Pat,"],
    ["someone@example.com", "The launch is on Friday."],
  ])("never opens a written draft to %s with a greeting that names nobody", async (to, first) => {
    vi.mocked(ConnectionsService.listConnections).mockResolvedValue([
      { connectionId: "connection-1", userId: "user-1", displayName: "Pat Example", photoUrl: null, email: "pat@example.com", createdAt: null },
    ]);
    // One takes longer to write than the connections take to load.
    const written = { to, cc: "", bcc: "", subject: "Launch", body: "Hello,\n\nThe launch is on Friday.", missingDetails: [] };
    vi.mocked(EmailDeliveryService.draft).mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve(written), 50)),
    );
    const onDraftChange = vi.fn();
    render(
      <EmailDraftCard autoDraft initialInstruction="Say when the launch is" onDraftChange={onDraftChange}
        getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()} />,
    );
    await waitFor(() => expect(onDraftChange.mock.lastCall?.[0].body).toContain("The launch is on Friday."));
    expect(onDraftChange.mock.lastCall![0].body.split("\n")[0]).toBe(first);
  });

  it("fills the recipient from a connected person without bypassing review", async () => {
    vi.mocked(ConnectionsService.listConnections).mockResolvedValue([
      {
        connectionId: "connection-1",
        userId: "user-1",
        displayName: "Pat Example",
        photoUrl: null,
        email: "pat@example.com",
        createdAt: null,
      },
    ]);

    render(
      <EmailDraftCard
        initialInstruction="Draft this"
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    const recipient = screen.getByTestId("one-email-draft-to");
    fireEvent.focus(recipient);

    const connection = await screen.findByRole("button", {
      name: /Pat Example pat@example\.com/i,
    });
    fireEvent.click(connection);

    expect(recipient).toHaveValue("pat@example.com");
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("sends the visible draft from one explicit Send click", async () => {
    vi.mocked(EmailDeliveryService.draft).mockResolvedValue({
      to: "person@example.com",
      cc: "",
      bcc: "",
      subject: "A subject",
      body: "A complete message",
      missingDetails: ["whether to include a deadline"],
    });
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-1",
      expiresAt: "2026-08-26T00:00:00Z",
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-1",
      messageId: "msg-1",
      threadId: null,
      outcomeUnknown: false,
    });
    const onSent = vi.fn();

    render(
      <EmailDraftCard
        initialInstruction="Write a note to Pat"
        autoDraft
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={onSent}
      />,
    );

    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalled());
    expect(screen.getByDisplayValue("person@example.com")).toBeInTheDocument();
    expect(
      screen.getByTestId("one-email-draft-missing-details"),
    ).toHaveTextContent("deadline");

    fireEvent.change(screen.getByTestId("one-email-draft-subject"), {
      target: { value: "Changed subject" },
    });
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() =>
      expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1),
    );
    expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1);
    expect(onSent).toHaveBeenCalledTimes(1);
  });

  it("keeps One's resolved envelope when automatic body drafting returns another recipient", async () => {
    vi.mocked(EmailDeliveryService.draft).mockResolvedValue({
      to: "wrong@example.com", cc: "", bcc: "unexpected@example.com", subject: "Generated subject",
      body: "Here are my academic details.", missingDetails: ["recipient email"],
    });
    render(
      <EmailDraftCard
        initialInstruction="Email my academic details to Pat"
        initialDraft={{ to: "pat@example.com", cc: "other@example.com", bcc: "", subject: "Academics", body: "" }}
        autoDraft getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("one-email-draft-send")).toBeEnabled());
    expect(screen.getByTestId("one-email-draft-to")).toHaveValue("pat@example.com");
    expect(screen.getByTestId("one-email-draft-subject")).toHaveValue("Academics");
    expect(screen.getByDisplayValue("other@example.com")).toBeInTheDocument();
    expect(screen.queryByDisplayValue("unexpected@example.com")).not.toBeInTheDocument();
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("does not exceed the draft API's instruction limit when adding envelope context", async () => {
    const instruction = "x".repeat(12_000);
    vi.mocked(EmailDeliveryService.draft).mockResolvedValue({
      to: "", cc: "", bcc: "", subject: "Details", body: "Draft body", missingDetails: [],
    });
    render(
      <EmailDraftCard initialInstruction={instruction}
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "", body: "" }}
        autoDraft getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()}
      />,
    );
    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledWith({
      firebaseIdToken: "firebase-token", vaultOwnerToken: "vault-owner-token", instruction,
    }));
    expect(await screen.findByDisplayValue("pat@example.com")).toBeInTheDocument();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("keeps a dictated initial body exact through the reviewed Send tap", async () => {
    const dictated = "I will send the demo tomorrow.\\n- Please review it.";
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "voice-action",
      expiresAt: "2026-10-02T00:00:00Z",
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "voice-action",
      messageId: "voice-message",
      threadId: null,
      outcomeUnknown: false,
    });

    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: dictated }}
        verbatimInitialBody
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ draft: expect.objectContaining({
        body: dictated,
        htmlBody: expect.stringContaining("I&nbsp;will&nbsp;send&nbsp;the&nbsp;demo&nbsp;tomorrow."),
      }) }),
    );
  });

  it("shows leading HTML-like dictation as text and escapes it in the send envelope", async () => {
    const dictated = '<img src=x onerror="alert(1)"> I will send the demo.';
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "escaped-action", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "escaped-action", messageId: "sent", threadId: null, outcomeUnknown: false,
    });
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: dictated }}
        verbatimInitialBody
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    const editor = screen.getByTestId("one-email-draft-message");
    expect(editor.querySelector("img")).toBeNull();
    expect(editor.textContent?.replaceAll("\u00a0", " ")).toContain('<img src=x onerror="alert(1)">');
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({
        body: dictated,
        htmlBody: expect.stringContaining("&lt;img"),
      }),
    }));
  });

  it("treats a lost Send response as outcome unknown rather than a safe retry", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "prepared-action", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockRejectedValue(new TypeError("network response lost"));
    const onSendFailed = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onSendFailed={onSendFailed}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed).toHaveBeenCalledWith(
      expect.objectContaining({ code: "EMAIL_ACTION_OUTCOME_UNKNOWN" }),
      null,
    );
    expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1);
  });

  it("recovers a lost Send acknowledgement from the same ledger action without sending again", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "prepared-action", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockRejectedValue(new TypeError("response lost"));
    vi.mocked(EmailDeliveryService.sendStatus).mockResolvedValue({
      actionId: "prepared-action", state: "sent",
    });
    const onSent = vi.fn();
    const onSendFailed = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={onSent}
        onSendFailed={onSendFailed}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSent).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.sendStatus).toHaveBeenCalledWith(expect.objectContaining({
      actionId: "prepared-action",
    }));
    expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1);
    expect(onSendFailed).not.toHaveBeenCalled();
  });

  it("reports a confirmed failed action after response loss without retrying the provider", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "prepared-action", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockRejectedValue(new TypeError("response lost"));
    vi.mocked(EmailDeliveryService.sendStatus).mockResolvedValue({
      actionId: "prepared-action", state: "failed",
    });
    const onSendFailed = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onSendFailed={onSendFailed}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed).toHaveBeenCalledWith(
      expect.objectContaining({ code: "EMAIL_ACTION_NOT_SENT" }), null,
    );
    expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1);
  });

  it("keeps an explicit prepare rejection eligible for a reviewed retry", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockRejectedValue(
      new EmailDeliveryError("Draft changed.", 409, "DRAFT_CHANGED"),
    );
    const onSendFailed = vi.fn();
    const onDeliveryPrepared = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onSendFailed={onSendFailed}
        onDeliveryPrepared={onDeliveryPrepared}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed).toHaveBeenCalledWith(
      expect.objectContaining({ code: "DRAFT_CHANGED" }),
      null,
    );
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    // Nothing was prepared, so no send action is named for a delivery report.
    expect(onDeliveryPrepared).not.toHaveBeenCalled();
  });

  it("names the prepared send action for its attempt before the send request starts", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "action-prepared", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-prepared", messageId: "msg-prepared", threadId: null, outcomeUnknown: false,
    });
    const onDeliveryPrepared = vi.fn();
    const onSent = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSendStarted={() => "attempt-7"}
        onSent={onSent}
        onDeliveryPrepared={onDeliveryPrepared}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSent).toHaveBeenCalledWith("attempt-7"));
    // Named before the send request, so a Send whose response is lost can still be reported.
    expect(onDeliveryPrepared).toHaveBeenCalledExactlyOnceWith("action-prepared", "attempt-7");
    expect(onDeliveryPrepared).toHaveBeenCalledAfter(vi.mocked(EmailDeliveryService.prepare));
    expect(onDeliveryPrepared).toHaveBeenCalledBefore(vi.mocked(EmailDeliveryService.send));
  });

  it("replaces a draft revised in chat and still sends only on the Send click", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-1",
      expiresAt: "2026-08-26T00:00:00Z",
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-1",
      messageId: "msg-1",
      threadId: null,
      outcomeUnknown: false,
    });
    const onDraftChange = vi.fn();
    const onSent = vi.fn();
    const card = (key: string, initialDraft: { to: string; cc: string; subject: string; body: string }) => (
      <EmailDraftCard
        key={key}
        initialInstruction="Reply to Pat"
        initialDraft={{ bcc: "", ...initialDraft }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={onSent}
        onDraftChange={onDraftChange}
      />
    );
    const { rerender } = render(
      card("assistant-1", {
        to: "pat@example.com",
        cc: "",
        subject: "Account details",
        body: "My account number is 12345678.",
      }),
    );

    // The person's own edit is what the next chat turn sees.
    fireEvent.change(screen.getByTestId("one-email-draft-subject"), {
      target: { value: "Account details for Pat" },
    });
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ subject: "Account details for Pat" }), false,
    );

    // "Add priya@example.com to cc and remove the account number": One's
    // revision arrives on a new assistant message and replaces the card.
    rerender(
      card("assistant-2", {
        to: "pat@example.com",
        cc: "priya@example.com",
        subject: "Account details for Pat",
        body: "The details are attached.",
      }),
    );
    expect(screen.getByTestId("one-email-draft-cc")).toHaveValue("priya@example.com");
    expect(screen.queryByText(/12345678/)).not.toBeInTheDocument();
    expect(onDraftChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ cc: "priya@example.com", body: "The details are attached." }), false,
    );
    // Negative control: a replaced draft never reaches delivery by itself.
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    expect(EmailDeliveryService.saveGmailDraft).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({ cc: "priya@example.com" }),
      }),
    );
  });

  it("saves a reviewed local composition to Gmail drafts without sending", async () => {
    let completeSave!: () => void;
    vi.mocked(EmailDeliveryService.saveGmailDraft).mockReturnValue(new Promise<void>(resolve => { completeSave = resolve; }));
    const onSaveStateChange = vi.fn();
    const onDraftingChange = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Write a note"
        onSaveStateChange={onSaveStateChange}
        onDraftingChange={onDraftingChange}
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Hello", body: "Reviewed body" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-save-gmail"));
    expect(onSaveStateChange).toHaveBeenLastCalledWith("saving", expect.any(String));
    const attemptId = onSaveStateChange.mock.calls[0]![1];
    await waitFor(() => expect(EmailDeliveryService.saveGmailDraft).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.saveGmailDraft).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ to: "pat@example.com", body: "Reviewed body" }),
    }));
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    expect(screen.getByTestId("one-email-draft-save-gmail")).toBeDisabled();
    expect(onSaveStateChange).toHaveBeenCalledTimes(1);
    completeSave();
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith("saved", attemptId));
    expect(onSaveStateChange).toHaveBeenCalledTimes(2);
    expect(onDraftingChange).not.toHaveBeenCalledWith(true);
  });

  it("offers no Send when the owner said not to send", () => {
    render(<EmailDraftCard initialInstruction="Draft a reply. Don't send it."
      initialDraft={{ to: "ravi@example.com", cc: "", bcc: "", subject: "Re: Launch", body: "Thanks.", sourceMailRef: "rs1." + "a".repeat(40) }}
      sourceBoundReply={{ send: vi.fn(), reportsSendStart: true }} primaryAction="save_draft"
      getAuth={vi.fn()} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()} />);
    expect(screen.queryByTestId("one-email-draft-send")).toBeNull();
    expect(screen.getByTestId("one-email-draft-save-gmail")).toBeEnabled();
    expect(screen.getByText("This draft stays in the original thread. Nothing will be sent.")).toBeVisible();
  });

  it.each([
    ["with a Drive file", { driveFileId: "drive-file-1" }],
    ["without one", {}],
  ])("has no way to send a draft to keep unsent, %s", (_name, file) => {
    const onEnableGmailSend = vi.fn();
    render(<EmailDraftCard initialInstruction="Draft it. Don't send it."
      initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Brief", body: "Hello", ...file }}
      primaryAction="save_draft" initialScheduledSendAt="2099-01-01T09:00:00Z" gmailSend="connect_required"
      onEnableGmailSend={onEnableGmailSend}
      getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()} />);
    expect(screen.queryByTestId("one-email-draft-send")).toBeNull();
    expect(screen.queryByTestId("one-email-draft-schedule-toggle")).toBeNull();
    expect(screen.queryByRole("button", { name: /send|schedule|review attachment/i })).toBeNull();
    const save = screen.queryByTestId("one-email-draft-save-gmail");
    if ("driveFileId" in file) {
      expect(save).toBeNull();
      expect(screen.getByText(/ask One to remove the file first/)).toBeVisible();
    } else expect(save).toBeEnabled();
  });

  it("keeps Save usable when the draft was refused before Gmail was asked", async () => {
    vi.mocked(EmailDeliveryService.saveGmailDraft).mockRejectedValueOnce(
      new EmailDeliveryError("The prepared message differs.", 409, "PRIVATE_EMAIL_REVIEW_REQUIRED"),
    );
    const onSaveStateChange = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Write a note"
        onSaveStateChange={onSaveStateChange}
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Hello", body: "Reviewed body" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-save-gmail"));
    await waitFor(() => expect(onSaveStateChange).toHaveBeenLastCalledWith("idle", expect.any(String)));
    fireEvent.click(screen.getByTestId("one-email-draft-save-gmail"));
    await waitFor(() => expect(EmailDeliveryService.saveGmailDraft).toHaveBeenCalledTimes(2));
  });

  it("keeps typed text as typed when the editor was emptied first", async () => {
    const onDraftChange = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Write a note"
        onDraftChange={onDraftChange}
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Hello", body: "Old" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    const editor = screen.getByTestId("one-email-draft-message");
    editor.innerHTML = "Tom &amp; Jerry<div>Bye</div>";
    fireEvent.input(editor);
    await waitFor(() => expect(onDraftChange).toHaveBeenLastCalledWith(expect.objectContaining({
      htmlBody: "<div>Tom &amp; Jerry<div>Bye</div></div>",
    }), false));
  });

  it("shows the resolved Drive file and recipient before a separate Send click", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-drive",
      expiresAt: null,
      attachmentToken: "bound-attachment-token",
      driveAttachment: {
        filename: "Project brief.pdf",
        mimeType: "application/pdf",
        size: 1536,
        sourceAccountLabel: "Connected Drive account",
      },
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-drive",
      messageId: "sent-drive",
      threadId: null,
      outcomeUnknown: false,
    });
    const onSendStarted = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Send the selected file to Pat"
        initialDraft={{
          to: "pat@example.com", cc: "", bcc: "", subject: "Brief", body: "Please see attached.",
          driveFileId: "drive-file-1",
        }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSendStarted={onSendStarted}
        onSent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Review attachment" }));
    await waitFor(() => expect(screen.getByTestId("one-email-attachment-review")).toBeInTheDocument());
    expect(screen.getByTestId("one-email-attachment-review")).toHaveTextContent("Project brief.pdf");
    expect(screen.getByTestId("one-email-attachment-review")).toHaveTextContent("pat@example.com");
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(expect.objectContaining({
      draft: expect.objectContaining({ driveFileId: "drive-file-1" }),
    }));
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    expect(onSendStarted).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Send email" }));
    await waitFor(() => expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.send).toHaveBeenCalledWith(expect.objectContaining({
      actionId: "action-drive",
      attachmentToken: "bound-attachment-token",
    }));
    expect(onSendStarted).toHaveBeenCalledTimes(1);
    expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1);
  });

  it("does not send a Drive file if server review omits bound metadata", async () => {
    const onDraftingChange = vi.fn();
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-without-file",
      expiresAt: null,
    });
    render(
      <EmailDraftCard
        initialInstruction="Send a file"
        onDraftingChange={onDraftingChange}
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Brief", body: "Hello", driveFileId: "drive-file-1" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Review attachment" }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("could not be reviewed"));
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
    expect(onDraftingChange).not.toHaveBeenCalledWith(true);
  });

  it("invalidates the Drive confirmation when a recipient changes", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-drive", expiresAt: null, attachmentToken: "bound-token",
      driveAttachment: {
        filename: "Brief.pdf", mimeType: "application/pdf", size: 2048,
        sourceAccountLabel: "Connected Drive account",
      },
    });
    render(
      <EmailDraftCard
        initialInstruction="Send the selected file"
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Brief", body: "Hello", driveFileId: "drive-file-1" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Review attachment" }));
    await waitFor(() => expect(screen.getByTestId("one-email-attachment-review")).toBeInTheDocument());
    fireEvent.change(screen.getByTestId("one-email-draft-to"), { target: { value: "someone-else@example.com" } });
    expect(screen.queryByTestId("one-email-attachment-review")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Review attachment" })).toBeInTheDocument();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("reuses the reviewed composer for a source-bound Gmail reply", async () => {
    const send = vi.fn().mockResolvedValue({ outcomeUnknown: false });
    render(
      <EmailDraftCard
        initialInstruction="Reply to this Gmail KYC request"
        initialDraft={{
          to: "",
          cc: "",
          bcc: "",
          subject: "",
          body: "Hello,\n\nMy name is **Akshat Kumar**.",
        }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        sourceBoundReply={{ send }}
        sourceBoundEnvelope={{
          to: "Verifier <verify@example.com>",
          subject: "Re: KYC details",
        }}
      />,
    );

    expect(screen.queryByTestId("one-email-draft-source-bound-notice")).not.toBeInTheDocument();
    expect(screen.getByTestId("one-email-draft-source-bound-to")).toHaveValue(
      "Verifier <verify@example.com>",
    );
    expect(screen.getByTestId("one-email-draft-source-bound-subject")).toHaveValue(
      "Re: KYC details",
    );

    fireEvent.click(screen.getByTestId("one-email-draft-send"));

    await waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledWith(
      expect.objectContaining({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        draft: expect.objectContaining({
          body: expect.stringContaining("Hello"),
          htmlBody: expect.stringContaining("<strong>Akshat Kumar</strong>"),
        }),
      }),
    );
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("keeps a source-bound auth failure retryable because Send was never invoked", async () => {
    const send = vi.fn();
    const onSendFailed = vi.fn();
    // A source-bound card reads nothing at mount, so the Send tap is its first auth read.
    getAuth.mockResolvedValueOnce(null);
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Reply", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onSendFailed={onSendFailed}
        sourceBoundReply={{ send }}
      />,
    );
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(send).not.toHaveBeenCalled();
    expect(onSendFailed.mock.calls[0]?.[0]).toEqual(expect.objectContaining({
      status: 403,
      code: null,
    }));
  });

  it("loads connections for an editable recipient but reads nothing for a locked reply", async () => {
    const replyAuth = vi.fn(async () => ({
      firebaseIdToken: "reply-token",
      vaultOwnerToken: "vault-owner-token",
    }));
    render(
      <>
        <EmailDraftCard
          initialInstruction=""
          initialDraft={{ to: "", cc: "", bcc: "", subject: "", body: "Hello" }}
          getAuth={replyAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
          sourceBoundReply={{ send: vi.fn() }}
          sourceBoundEnvelope={{ to: "verify@example.com", subject: "Re: KYC details" }}
        />
        <EmailDraftCard
          initialInstruction=""
          initialDraft={{ to: "", cc: "", bcc: "", subject: "", body: "Hello" }}
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />
      </>,
    );
    // Negative control: the compose card's recipient picker still reads the person's connections.
    await waitFor(() =>
      expect(ConnectionsService.listConnections).toHaveBeenCalledExactlyOnceWith({ idToken: "firebase-token" }),
    );
    // The reply's recipient is locked, so its card asks for no credentials and reads no connections.
    expect(replyAuth).not.toHaveBeenCalled();
  });

  it.each([
    {
      when: "before a send-start adapter's send",
      reportsSendStart: true,
      failAfterStart: false,
      thrown: "GMAIL_DELIVERY_UNAVAILABLE",
      code: "GMAIL_DELIVERY_UNAVAILABLE",
    },
    {
      when: "after a send-start adapter's send",
      reportsSendStart: true,
      failAfterStart: true,
      thrown: "GMAIL_DELIVERY_UNAVAILABLE",
      code: "EMAIL_ACTION_OUTCOME_UNKNOWN",
    },
    {
      when: "from a legacy adapter",
      reportsSendStart: false,
      failAfterStart: false,
      thrown: "GMAIL_DELIVERY_UNAVAILABLE",
      code: "EMAIL_ACTION_OUTCOME_UNKNOWN",
    },
    {
      // The send route re-reads the original email before it touches the
      // prepared action, so this refusal sent nothing even after the request left.
      when: "refused by the send route's re-read of the original",
      reportsSendStart: true,
      failAfterStart: true,
      thrown: "REPLY_SOURCE_RETRYABLE",
      code: "REPLY_SOURCE_RETRYABLE",
    },
  ])("reads a source-bound reply failure $when as $code", async ({ reportsSendStart, failAfterStart, thrown, code }) => {
    const send = vi.fn(async (input: { onSendRequestStarted?: () => void }) => {
      if (failAfterStart) input.onSendRequestStarted?.();
      throw new EmailDeliveryError("Mail could not be completed.", 503, thrown);
    });
    const onSendFailed = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "", cc: "", bcc: "", subject: "", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onSendFailed={onSendFailed}
        sourceBoundReply={reportsSendStart ? { send, reportsSendStart } : { send }}
        sourceBoundEnvelope={{ to: "verify@example.com", subject: "Re: KYC details" }}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Send reply" }));
    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(send).toHaveBeenCalledTimes(1);
    // Only a failure before the send request is safe to review and send again;
    // anything later may have been delivered and must say "check Sent Mail".
    expect(onSendFailed).toHaveBeenCalledWith(expect.objectContaining({ code }), null);
  });

  it("shows clear draft progress instead of a disabled empty composer", async () => {
    vi.mocked(EmailDeliveryService.draft).mockImplementation(
      () => new Promise<never>(() => {}),
    );
    const onDismiss = vi.fn();
    const onDraftingChange = vi.fn();

    const view = render(
      <EmailDraftCard
        autoDraft
        initialInstruction="Write a welcome email"
        onDraftingChange={onDraftingChange}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={onDismiss}
        onSent={vi.fn()}
      />,
    );

    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(onDraftingChange).toHaveBeenLastCalledWith(true));
    expect(screen.getByTestId("one-email-draft-preparing")).toHaveAttribute(
      "aria-busy",
      "true",
    );
    expect(screen.getByRole("status")).toHaveTextContent("Drafting your mail");
    expect(screen.getByText("Close draft")).toBeEnabled();
    expect(screen.getByTestId("one-email-draft-send")).toBeDisabled();
    expect(screen.queryByTestId("one-email-draft-to")).not.toBeInTheDocument();

    fireEvent.click(screen.getByText("Close draft"));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    view.unmount();
    expect(onDraftingChange).toHaveBeenLastCalledWith(false);
  });

  it.each(["success", "failure"])("clears drafting presence after %s", async (outcome) => {
    type Draft = Awaited<ReturnType<typeof EmailDeliveryService.draft>>;
    let resolve!: (draft: Draft) => void;
    let reject!: (error: Error) => void;
    vi.mocked(EmailDeliveryService.draft).mockImplementation(() => new Promise<Draft>((done, fail) => {
      resolve = done;
      reject = fail;
    }));
    const onDraftingChange = vi.fn();
    render(<EmailDraftCard autoDraft initialInstruction="Write a welcome email"
      getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()}
      onDraftingChange={onDraftingChange} />);
    await waitFor(() => expect(onDraftingChange).toHaveBeenLastCalledWith(true));
    await act(async () => {
      if (outcome === "success") resolve({ to: "pat@example.com", cc: "", bcc: "", subject: "Hello", body: "Welcome", missingDetails: [] });
      else reject(new Error("Synthetic unavailable draft"));
    });
    await waitFor(() => expect(onDraftingChange).toHaveBeenLastCalledWith(false));
    expect(screen.queryByTestId("one-email-draft-preparing")).not.toBeInTheDocument();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("offers safe rich formatting and submits its Gmail HTML representation", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-rich",
      expiresAt: "2026-08-26T00:00:00Z",
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-rich",
      messageId: "msg-rich",
      threadId: null,
      outcomeUnknown: false,
    });

    render(
      <EmailDraftCard
        initialInstruction="Draft this"
        getAuth={getAuth}
        onDismiss={vi.fn()}
        onRequireVault={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByTestId("one-email-draft-to"), {
      target: { value: "person@example.com" },
    });
    const messageEditor = screen.getByTestId("one-email-draft-message");
    messageEditor.innerHTML =
      "<h2>Hello</h2><p><strong>Welcome</strong> to the <em>Email Agent</em>.</p><ul><li>Draft</li><li>Send</li></ul>";
    fireEvent.input(messageEditor);
    expect(messageEditor).toHaveTextContent("Welcome");
    expect(messageEditor.querySelector("strong")).toHaveTextContent("Welcome");

    fireEvent.click(screen.getByTestId("one-email-draft-send"));

    await waitFor(() => expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: expect.objectContaining({
          htmlBody: expect.stringContaining("<strong>Welcome</strong>"),
        }),
      }),
    );
  });

  it("turns escaped model line breaks into a readable rich email preview", async () => {
    vi.mocked(EmailDeliveryService.draft).mockResolvedValue({
      to: "person@example.com",
      cc: "",
      bcc: "",
      subject: "Reminder",
      body: "Hi,\\n\\nJust a quick reminder that our meeting is **tomorrow at 5:00 PM**.\\n\\n- The project documents\\n- Your ID\\n\\nBest regards,",
      missingDetails: [],
    });

    render(
      <EmailDraftCard
        autoDraft
        initialInstruction="Write a reminder"
        getAuth={getAuth}
        onDismiss={vi.fn()}
        onRequireVault={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(screen.getByTestId("one-email-draft-message")).toHaveTextContent(
        "Just a quick reminder",
      ),
    );
    const editor = screen.getByTestId("one-email-draft-message");
    expect(editor).not.toHaveTextContent("\\n");
    expect(editor.querySelector("strong")).toHaveTextContent("tomorrow at 5:00 PM");
    expect(screen.getByText("The project documents").closest("li")).toBeTruthy();
  });

  it("opens the existing vault flow instead of calling delivery while auth is absent", async () => {
    getAuth.mockResolvedValue(null);
    const onRequireVault = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Draft this" initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "", body: "Draft this" }}
        getAuth={getAuth}
        onRequireVault={onRequireVault}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await waitFor(() => expect(onRequireVault).toHaveBeenCalledTimes(1));
    expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
  });

  it("offers Decline instead of a second drafting action", () => {
    const onDismiss = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Draft this"
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={onDismiss}
        onSent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Decline" }));
    expect(onDismiss).toHaveBeenCalledTimes(1);
    expect(
      screen.queryByRole("button", { name: "Ask One to draft" }),
    ).not.toBeInTheDocument();
  });

  it("hands the reviewed email to background delivery and closes immediately", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockImplementation(
      () => new Promise<never>(() => {}),
    );

    function ClosingHarness() {
      const [open, setOpen] = useState(true);
      return open ? (
        <EmailDraftCard
          initialInstruction="Draft this"
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={() => setOpen(false)}
          onSendStarted={() => {
            setOpen(false);
            return "attempt-1";
          }}
          onSent={vi.fn()}
        />
      ) : (
        <p>Draft closed</p>
      );
    }

    render(<ClosingHarness />);

    fireEvent.change(screen.getByTestId("one-email-draft-to"), {
      target: { value: "person@example.com" },
    });
    fireEvent.change(screen.getByTestId("one-email-draft-subject"), {
      target: { value: "Hello" },
    });
    fireEvent.click(screen.getByTestId("one-email-draft-send"));

    expect(screen.getByText("Draft closed")).toBeInTheDocument();
    await waitFor(() =>
      expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1),
    );
  });

  it("drafts automatically only after an explicit Email Agent handoff", async () => {
    vi.mocked(EmailDeliveryService.draft).mockResolvedValue({
      to: "person@example.com",
      cc: "",
      bcc: "",
      subject: "Welcome",
      body: "Hello",
      missingDetails: [],
    });

    render(
      <EmailDraftCard
        initialInstruction="Draft a welcome email"
        autoDraft
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    await waitFor(() =>
      expect(EmailDeliveryService.draft).toHaveBeenCalledWith({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        instruction: "Draft a welcome email",
      }),
    );
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("offers a retry and blocks send until an automatic draft succeeds", async () => {
    vi.mocked(EmailDeliveryService.draft)
      .mockRejectedValueOnce(new Error("Draft unavailable"))
      .mockResolvedValueOnce({
        to: "person@example.com",
        cc: "",
        bcc: "",
        subject: "Recovered draft",
        body: "Hello again",
        missingDetails: [],
      });

    render(
      <EmailDraftCard
        initialInstruction="Draft a welcome email"
        autoDraft
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByTestId("one-email-draft-retry")).toBeEnabled());
    expect(screen.getByTestId("one-email-draft-send")).toBeDisabled();

    fireEvent.click(screen.getByTestId("one-email-draft-retry"));

    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledTimes(2));
    expect(await screen.findByDisplayValue("Recovered draft")).toBeInTheDocument();
    expect(screen.getByTestId("one-email-draft-send")).toBeEnabled();
  });

  it.each(["correct@example.com", ""])("keeps recipient edits (%s) and removals on automatic draft retry", async (recipient) => {
    vi.mocked(EmailDeliveryService.draft)
      .mockRejectedValueOnce(new Error("Draft unavailable"))
      .mockResolvedValueOnce({
        to: "old@example.com", cc: "old-copy@example.com", bcc: "extra@example.com",
        subject: "Old subject", body: "Recovered body", missingDetails: [],
      });
    render(
      <EmailDraftCard
        initialInstruction="Email my academic details"
        initialDraft={{ to: "old@example.com", cc: "old-copy@example.com", bcc: "", subject: "Academics", body: "" }}
        autoDraft getAuth={getAuth} onRequireVault={vi.fn()} onDismiss={vi.fn()} onSent={vi.fn()}
      />,
    );
    await waitFor(() => expect(screen.getByTestId("one-email-draft-retry")).toBeEnabled());
    fireEvent.change(screen.getByTestId("one-email-draft-to"), { target: { value: recipient } });
    fireEvent.change(screen.getByDisplayValue("old-copy@example.com"), { target: { value: "" } });
    fireEvent.change(screen.getByTestId("one-email-draft-subject"), { target: { value: "" } });
    fireEvent.click(screen.getByTestId("one-email-draft-retry"));
    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByTestId("one-email-draft-preparing")).not.toBeInTheDocument());
    expect(screen.getByTestId("one-email-draft-to")).toHaveValue(recipient);
    expect(screen.getByTestId("one-email-draft-subject")).toHaveValue("");
    expect(screen.queryByDisplayValue("old-copy@example.com")).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("extra@example.com")).not.toBeInTheDocument();
    expect(EmailDeliveryService.send).not.toHaveBeenCalled();
  });

  it("starts a fresh draft after a prior auto-draft failure", async () => {
    vi.mocked(EmailDeliveryService.draft)
      .mockRejectedValueOnce(new Error("temporary failure"))
      .mockResolvedValueOnce({
        to: "person@example.com",
        cc: "",
        bcc: "",
        subject: "Fresh draft",
        body: "Hello again",
        missingDetails: [],
      });

    const props = {
      autoDraft: true,
      getAuth,
      onRequireVault: vi.fn(),
      onDismiss: vi.fn(),
      onSent: vi.fn(),
    };
    const view = render(
      <EmailDraftCard key="first" initialInstruction="Write the first note" {...props} />,
    );

    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledTimes(1));
    view.rerender(
      <EmailDraftCard key="second" initialInstruction="Write the second note" {...props} />,
    );

    await waitFor(() => expect(EmailDeliveryService.draft).toHaveBeenCalledTimes(2));
    expect(EmailDeliveryService.draft).toHaveBeenLastCalledWith({
      firebaseIdToken: "firebase-token",
      vaultOwnerToken: "vault-owner-token",
      instruction: "Write the second note",
    });
    expect(await screen.findByDisplayValue("Fresh draft")).toBeInTheDocument();
  });

  it("does not claim success when Gmail cannot confirm the outcome", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
      actionId: "action-unknown",
      expiresAt: "2026-08-26T00:00:00Z",
    });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-unknown",
      messageId: null,
      threadId: null,
      outcomeUnknown: true,
    });
    const onSent = vi.fn();
    const onSendFailed = vi.fn();
    render(
      <EmailDraftCard
        initialInstruction="Draft this"
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={onSent}
        onSendFailed={onSendFailed}
      />,
    );

    fireEvent.change(screen.getByTestId("one-email-draft-to"), {
      target: { value: "person@example.com" },
    });
    fireEvent.click(screen.getByTestId("one-email-draft-send"));

    await waitFor(() => expect(onSendFailed).toHaveBeenCalledTimes(1));
    expect(onSendFailed).toHaveBeenCalledWith(
      expect.objectContaining({
        code: "EMAIL_ACTION_OUTCOME_UNKNOWN",
        message: "We could not confirm delivery. Check Sent Mail before trying again.",
      }),
      null,
    );
    expect(onSent).not.toHaveBeenCalled();

    // The message may already be delivered: this card must never send it again.
    fireEvent.click(screen.getByTestId("one-email-draft-send"));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(EmailDeliveryService.prepare).toHaveBeenCalledTimes(1);
    expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1);
    expect(onSendFailed).toHaveBeenCalledTimes(1);
  });

  it("sends the edited Cc and Bcc recipients in the reviewed envelope", async () => {
    vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({ actionId: "action-cc", expiresAt: null });
    vi.mocked(EmailDeliveryService.send).mockResolvedValue({
      actionId: "action-cc",
      messageId: "msg-cc",
      threadId: null,
      outcomeUnknown: false,
    });
    render(
      <EmailDraftCard
        initialInstruction=""
        initialDraft={{ to: "pat@example.com", cc: "", bcc: "", subject: "Demo", body: "Hello" }}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    expect(screen.queryByTestId("one-email-draft-cc")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "+ CC / BCC" }));
    fireEvent.change(screen.getByTestId("one-email-draft-cc"), {
      target: { value: "priya@example.com" },
    });
    fireEvent.change(screen.getByTestId("one-email-draft-bcc"), {
      target: { value: "audit@example.com" },
    });
    fireEvent.click(screen.getByTestId("one-email-draft-send"));

    await waitFor(() => expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1));
    const reviewed = expect.objectContaining({
      to: "pat@example.com",
      cc: "priya@example.com",
      bcc: "audit@example.com",
    });
    expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(
      expect.objectContaining({ draft: reviewed }),
    );
    expect(EmailDeliveryService.send).toHaveBeenCalledWith(
      expect.objectContaining({ actionId: "action-cc", draft: reviewed }),
    );
  });
  it("offers Connect Gmail in the connections drawer when Gmail was never connected", async () => {
    vi.mocked(EmailDeliveryService.draft).mockRejectedValue(
      new EmailDeliveryError("Connect Mail before you draft or send mail.", 409, "GMAIL_NOT_CONNECTED"),
    );
    const onOpenConnections = vi.fn();
    const { unmount } = render(
      <EmailDraftCard
        initialInstruction="Write a note to Pat"
        autoDraft
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onOpenConnections={onOpenConnections}
      />,
    );
    const connect = await screen.findByTestId("one-email-draft-connect-gmail");
    expect(connect).toHaveTextContent("Connect Gmail");
    expect(screen.queryByText("Reconnect Gmail")).not.toBeInTheDocument();
    fireEvent.click(connect);
    expect(onOpenConnections).toHaveBeenCalledWith("gmail", connect);
    unmount();

    // A send-permission gap on a connected mailbox stays a reconnect, not a first connect.
    vi.mocked(EmailDeliveryService.draft).mockRejectedValue(
      new EmailDeliveryError("Reconnect Mail to grant mail sending permission.", 403, "GMAIL_SEND_PERMISSION_REQUIRED"),
    );
    render(
      <EmailDraftCard
        initialInstruction="Write a note to Pat"
        autoDraft
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
        onOpenConnections={onOpenConnections}
      />,
    );
    const reconnect = await screen.findByTestId("one-email-draft-reconnect-gmail");
    expect(reconnect).toHaveTextContent("Reconnect Gmail");
    expect(screen.queryByTestId("one-email-draft-connect-gmail")).not.toBeInTheDocument();
    fireEvent.click(reconnect);
    expect(onOpenConnections).toHaveBeenCalledWith("gmail", reconnect);
  });

  it("shows verified Cc on reply-all, inline compose CTA, outbound credential warning, and schedule + cancel", async () => {
    const onEnableGmailCompose = vi.fn();
    vi.mocked(EmailDeliveryService.saveGmailDraft).mockRejectedValueOnce(
      new EmailDeliveryError(
        "Enable Gmail drafts to save drafts directly to Gmail.",
        403,
        "GMAIL_COMPOSE_PERMISSION_REQUIRED",
      ),
    );
    vi.mocked(EmailDeliveryService.scheduleSend).mockResolvedValueOnce({
      actionId: "sched-card-1",
      state: "scheduled",
      sendAt: "2026-12-05T03:30:00Z",
      sendAtDisplay: "5 Dec, 9:00 AM IST",
      recipientDisplay: "ravi@example.com",
      subject: "Re: Launch",
      created: true,
    });
    vi.mocked(EmailDeliveryService.cancelScheduledSend).mockResolvedValueOnce({
      actionId: "sched-card-1",
      cancelled: true,
      state: "cancelled",
      sentAt: null,
    });

    render(
      <EmailDraftCard
        initialInstruction="Reply all and schedule"
        initialDraft={{
          to: "ravi@example.com",
          cc: "maya@example.com",
          bcc: "",
          subject: "Re: Launch",
          body: "FYI password: SecretValue123",
          sourceMailRef: "rs1." + "a".repeat(40),
        }}
        sourceBoundReply={{ send: vi.fn(), reportsSendStart: true }}
        sourceBoundEnvelope={{
          to: "ravi@example.com",
          cc: "maya@example.com",
          subject: "Re: Launch",
        }}
        primaryAction="schedule"
        initialScheduledSendAt="2026-12-05T03:30:00Z"
        initialScheduledSendDisplay="5 Dec, 9:00 AM IST"
        onEnableGmailCompose={onEnableGmailCompose}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    expect(screen.getByTestId("one-email-draft-source-bound-cc")).toHaveValue("maya@example.com");
    expect(screen.getByTestId("one-email-draft-credential-warning")).toBeInTheDocument();

    fireEvent.click(screen.getByTestId("one-email-draft-save-gmail"));
    const composeBtn = await screen.findByTestId("one-email-draft-enable-compose");
    fireEvent.click(composeBtn);
    expect(onEnableGmailCompose).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByTestId("one-email-draft-schedule-confirm"));
    await screen.findByTestId("one-email-draft-scheduled-card");
    expect(screen.getByTestId("one-email-draft-scheduled-card")).toHaveTextContent("5 Dec, 9:00 AM IST");

    fireEvent.click(screen.getByTestId("one-email-draft-schedule-cancel"));
    await waitFor(() =>
      expect(screen.getByTestId("one-email-draft-scheduled-card")).toHaveTextContent(
        "Scheduled email cancelled",
      ),
    );
  });

  it("hides schedule-send controls on Private Pod custody so users never hit PrivateGoogleUnsupportedError", async () => {
    const { publishValidatedAuthSessionOwner } = await import("@/lib/auth/session-owner");
    const { rememberPrivateConnectorCustody, resetConnectorCustodyForTests } = await import(
      "@/lib/one/connector-custody"
    );
    resetConnectorCustodyForTests();
    publishValidatedAuthSessionOwner("private-owner-1");
    rememberPrivateConnectorCustody("private-owner-1");

    try {
      render(
        <EmailDraftCard
          initialInstruction="Schedule this email for tomorrow morning"
          initialDraft={{
            to: "ravi@example.com",
            cc: "",
            bcc: "",
            subject: "Launch plan",
            body: "Here is the update.",
          }}
          primaryAction="schedule"
          initialScheduledSendAt="2026-12-05T03:30:00Z"
          initialScheduledSendDisplay="5 Dec, 9:00 AM IST"
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />,
      );

      expect(screen.queryByTestId("one-email-draft-schedule-toggle")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-picker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-confirm")).not.toBeInTheDocument();
      expect(screen.getByTestId("one-email-draft-send")).toBeEnabled();
      expect(screen.getByTestId("one-email-draft-save-gmail")).toBeEnabled();
      // The time cannot be kept, so the card says so and Send says what it really does.
      expect(screen.getByTestId("one-email-draft-schedule-unavailable")).toHaveTextContent(
        "Your private agent can't schedule email yet. Send now sends it right away, not at the time you asked for (5 Dec, 9:00 AM IST).",
      );
      expect(screen.getByTestId("one-email-draft-send")).toHaveTextContent("Send now");
      expect(EmailDeliveryService.scheduleSend).not.toHaveBeenCalled();
    } finally {
      resetConnectorCustodyForTests();
      publishValidatedAuthSessionOwner(null);
    }
  });

  it("converts a racing PrivateGoogleUnsupportedError on scheduleSend into a clean notice without throwing", async () => {
    const { PrivateGoogleUnsupportedError } = await import(
      "@/lib/services/private-google-connections"
    );
    vi.mocked(EmailDeliveryService.scheduleSend).mockRejectedValueOnce(
      new PrivateGoogleUnsupportedError("This shared email operation"),
    );

    render(
      <EmailDraftCard
        initialInstruction="Schedule this email"
        initialDraft={{
          to: "ravi@example.com",
          cc: "",
          bcc: "",
          subject: "Launch plan",
          body: "Here is the update.",
        }}
        primaryAction="schedule"
        initialScheduledSendAt="2026-12-05T03:30:00Z"
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByTestId("one-email-draft-schedule-confirm"));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(
      "Scheduled send is not available on your private agent yet. Send now or save a draft instead.",
    );
    expect(screen.queryByTestId("one-email-draft-schedule-picker")).not.toBeInTheDocument();
    expect(screen.queryByTestId("one-email-draft-schedule-toggle")).not.toBeInTheDocument();
  });

  const scheduleOne = async (onDeliveryStart?: React.ComponentProps<typeof EmailDraftCard>["onDeliveryStart"]) => {
    render(
      <EmailDraftCard
        initialInstruction="Schedule this email"
        initialDraft={{ to: "ravi@example.com", cc: "", bcc: "", subject: "Launch plan", body: "Here is the update." }}
        primaryAction="schedule"
        initialScheduledSendAt="2026-12-05T03:30:00Z"
        onDeliveryStart={onDeliveryStart}
        getAuth={getAuth}
        onRequireVault={vi.fn()}
        onDismiss={vi.fn()}
        onSent={vi.fn()}
      />,
    );
    await act(async () => { fireEvent.click(screen.getByTestId("one-email-draft-schedule-confirm")); });
  };
  const scheduled = (state: "scheduled") => async ({ actionId }: { actionId: string }) => ({ actionId, state });

  it("finds a schedule whose answer was lost instead of offering it again", async () => {
    const finish = vi.fn();
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset().mockRejectedValueOnce(new TypeError("network"));
    vi.mocked(EmailDeliveryService.sendStatus).mockImplementation(scheduled("scheduled"));
    await scheduleOne(async () => finish);
    expect(await screen.findByTestId("one-email-draft-scheduled-card")).toHaveTextContent("Scheduled for");
    expect(finish).toHaveBeenCalledExactlyOnceWith("sent");
    const asked = vi.mocked(EmailDeliveryService.scheduleSend).mock.calls[0]![0].actionId;
    expect(vi.mocked(EmailDeliveryService.sendStatus).mock.calls[0]![0].actionId).toBe(asked);
  });

  it("allows only a check while nobody knows if the email was scheduled", async () => {
    const finish = vi.fn();
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset().mockRejectedValueOnce(new EmailDeliveryError("lost", 502));
    vi.mocked(EmailDeliveryService.sendStatus).mockRejectedValueOnce(new TypeError("network"));
    await scheduleOne(async () => finish);
    expect(await screen.findByRole("alert")).toHaveTextContent("could not confirm that this email was scheduled");
    expect(finish).toHaveBeenCalledExactlyOnceWith("unknown");
    expect(screen.getByTestId("one-email-draft-send")).toBeDisabled();
    expect(screen.getByTestId("one-email-draft-schedule-input")).toBeDisabled();
    vi.mocked(EmailDeliveryService.sendStatus).mockImplementation(scheduled("scheduled"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check again" })); });
    expect(await screen.findByTestId("one-email-draft-scheduled-card")).toBeInTheDocument();
    expect(EmailDeliveryService.scheduleSend).toHaveBeenCalledTimes(1);
  });

  it("finds the schedule another device made first, however late, and cancels that one", async () => {
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset().mockRejectedValueOnce(new TypeError("network"));
    vi.mocked(EmailDeliveryService.sendStatus).mockRejectedValueOnce(new TypeError("network"));
    await scheduleOne();
    const check = await screen.findByRole("button", { name: "Check again" });
    vi.mocked(EmailDeliveryService.sendStatus).mockResolvedValue({ actionId: "first-device", state: "scheduled" });
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 121_000);
    await act(async () => { fireEvent.click(check); });
    later.mockRestore();
    expect(await screen.findByTestId("one-email-draft-scheduled-card")).toBeInTheDocument();
    expect(screen.queryByTestId("one-email-draft-schedule-confirm")).toBeNull();
    expect(EmailDeliveryService.scheduleSend).toHaveBeenCalledTimes(1);
    vi.mocked(EmailDeliveryService.cancelScheduledSend).mockReset().mockRejectedValue(new Error("stop here"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /cancel/i })); });
    expect(vi.mocked(EmailDeliveryService.cancelScheduledSend).mock.calls[0]![0].actionId).toBe("first-device");
  });

  it("lets the person try again at once when the server refused the schedule", async () => {
    const finish = vi.fn();
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset().mockRejectedValueOnce(new EmailDeliveryError("Choose a valid time.", 422));
    await scheduleOne(async () => finish);
    await screen.findByRole("alert");
    expect(finish).toHaveBeenCalledExactlyOnceWith("failed");
    expect(EmailDeliveryService.sendStatus).not.toHaveBeenCalled();
    expect(screen.getByTestId("one-email-draft-schedule-confirm")).toBeEnabled();
  });

  it("does not call a schedule missing while the server may still be storing it", async () => {
    const finish = vi.fn();
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset().mockRejectedValueOnce(new TypeError("network"));
    vi.mocked(EmailDeliveryService.sendStatus).mockRejectedValue(new EmailDeliveryError("none", 404, "ACTION_NOT_FOUND"));
    await scheduleOne(async () => finish);
    await screen.findByRole("button", { name: "Check again" });
    expect(screen.getByTestId("one-email-draft-send")).toBeDisabled();
    const later = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 180_000);
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Check again" })); });
    later.mockRestore();
    expect(await screen.findByRole("alert")).toHaveTextContent("This email was not scheduled");
    expect(finish.mock.calls).toEqual([["unknown"], ["failed"]]);
    expect(screen.getByTestId("one-email-draft-send")).toBeEnabled();
    expect(screen.getByTestId("one-email-draft-schedule-confirm")).toBeEnabled();
  });

  it("asks for no schedule when this device could not save it first", async () => {
    vi.mocked(EmailDeliveryService.scheduleSend).mockReset();
    await scheduleOne(async () => { throw new EmailDeliveryError("Nothing was sent.", 403); });
    await screen.findByRole("alert");
    expect(EmailDeliveryService.scheduleSend).not.toHaveBeenCalled();
  });

  describe("P0 #7 draft-only affordance enforcement", () => {
    it("omits Send, Schedule, and send-setup controls for 'Draft a reply to the second email, but don't send it.' and allows edit + Save draft only", async () => {
      const replySend = vi.fn().mockResolvedValue({ outcomeUnknown: false });
      vi.mocked(EmailDeliveryService.saveGmailDraft).mockResolvedValueOnce(undefined);
      const onEnableGmailSend = vi.fn();
      const onSendStarted = vi.fn();

      render(
        <EmailDraftCard
          initialInstruction="Draft a reply to the second email, but don't send it."
          initialDraft={{
            to: "priya@example.com",
            cc: "",
            bcc: "",
            subject: "Re: Vendor agreement",
            body: "Hi Priya, I will review and get back to you tomorrow.",
            sourceMailRef: "rs1." + "b".repeat(40),
          }}
          sourceBoundReply={{ send: replySend, reportsSendStart: true }}
          sourceBoundEnvelope={{
            to: "priya@example.com",
            subject: "Re: Vendor agreement",
          }}
          draftOnly
          allowSend={false}
          primaryAction="save_draft"
          gmailSend="connect_required"
          onEnableGmailSend={onEnableGmailSend}
          onSendStarted={onSendStarted}
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />,
      );

      expect(screen.getByTestId("one-email-draft-card")).toHaveAttribute("data-draft-only", "true");
      expect(screen.queryByTestId("one-email-draft-send")).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /\bsend\b/i })).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-toggle")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-picker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-confirm")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-unavailable")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-gmail-readiness")).not.toBeInTheDocument();

      const editor = screen.getByTestId("one-email-draft-message");
      editor.innerHTML = "Hi Priya, I will review this by Friday.";
      fireEvent.input(editor);

      const saveBtn = screen.getByTestId("one-email-draft-save-gmail");
      expect(saveBtn).toBeEnabled();
      fireEvent.click(saveBtn);

      await waitFor(() => expect(EmailDeliveryService.saveGmailDraft).toHaveBeenCalledTimes(1));
      expect(replySend).not.toHaveBeenCalled();
      expect(onSendStarted).not.toHaveBeenCalled();
      expect(onEnableGmailSend).not.toHaveBeenCalled();
      expect(EmailDeliveryService.prepare).not.toHaveBeenCalled();
      expect(EmailDeliveryService.send).not.toHaveBeenCalled();
      expect(EmailDeliveryService.scheduleSend).not.toHaveBeenCalled();
    });

    it("enforces allowSend=false even if primaryAction or initialScheduledSendAt are present", () => {
      render(
        <EmailDraftCard
          initialInstruction="Draft only"
          initialDraft={{
            to: "pat@example.com",
            cc: "",
            bcc: "",
            subject: "Update",
            body: "Here is the draft.",
          }}
          allowSend={false}
          primaryAction="schedule"
          initialScheduledSendAt="2027-01-05T09:00:00Z"
          initialScheduledSendDisplay="5 Jan, 9:00 AM"
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />,
      );

      expect(screen.queryByTestId("one-email-draft-send")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-toggle")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-picker")).not.toBeInTheDocument();
      expect(screen.queryByTestId("one-email-draft-schedule-unavailable")).not.toBeInTheDocument();
      expect(screen.getByTestId("one-email-draft-save-gmail")).toBeEnabled();
    });

    it("reads which card an email goes on, and opens a forward beside the others without one", async () => {
      const { getGmailEmailDraftPayload } = await import(
        "@/components/agent/workspace/agent-message-transforms"
      );
      const read = (toolName: string, draft: Record<string, unknown>, slots = {}) => {
        const { another, cardRef } = getGmailEmailDraftPayload({
          callId: "call-card", actionId: "gmail.draft", slots: { request: "Write it", ...slots },
          raw: { toolName, result: { status: "draft_opened", draft: {
            instruction: "Write it", to: "pat@example.com", subject: "Hi", body: "Hello", ...draft } } },
        })!;
        return { another, cardRef };
      };
      const ref = `card_${"a".repeat(32)}`;
      expect(read("open_gmail_email_draft", { card_ref: ref })).toEqual({ another: undefined, cardRef: ref });
      expect(read("open_gmail_email_draft", { card_ref: "card_1" }).cardRef).toBeUndefined();
      // An agent from before card ids.
      expect(read("open_gmail_email_draft", {})).toEqual({ another: undefined, cardRef: undefined });
      expect(read("open_gmail_forward_draft", {})).toEqual({ another: true, cardRef: undefined });
      expect(read("open_gmail_forward_draft", { card_ref: ref }, { another_email: false }))
        .toEqual({ another: false, cardRef: ref });
    });

    it("projects draft_only and allow_send=false cleanly through getGmailEmailDraftPayload", async () => {
      const { getGmailEmailDraftPayload } = await import(
        "@/components/agent/workspace/agent-message-transforms"
      );

      const payload = getGmailEmailDraftPayload({
        callId: "call-draft-only",
        actionId: "gmail.draft",
        slots: { request: "Draft a note to Pat without sending", draft_only: true },
        raw: {
          toolName: "open_gmail_email_draft",
          result: {
            status: "draft_opened",
            draft_only: true,
            allow_send: false,
            primary_action: "save_draft",
            affordances: {
              allow_send: false,
              allow_save_draft: true,
              rendered_actions: ["save_draft"],
            },
            envelope: { to: "pat@example.com", cc: "", bcc: "" },
            draft: {
              instruction: "Draft a note to Pat without sending",
              to: "pat@example.com",
              cc: "",
              bcc: "",
              subject: "Draft check",
              body: "Hello Pat,",
              proposalId: "gmod_should_be_stripped_12345678",
            },
            gmail_send: "connect_required",
            scheduled_send_at: "2027-01-05T09:00:00Z",
          },
        },
      });

      expect(payload).not.toBeNull();
      expect(payload!.draftOnly).toBe(true);
      expect(payload!.allowSend).toBe(false);
      expect(payload!.primaryAction).toBe("save_draft");
      expect(payload!.gmailSend).toBeNull();
      expect(payload!.scheduledSendAt).toBeUndefined();
      expect(payload!.initialDraft?.proposalId).toBeUndefined();

      // (a) Normal complete email (draft_only=false, allow_send=true) keeps Send + proposalId.
      const sendablePayload = getGmailEmailDraftPayload({
        callId: "call-sendable-complete",
        actionId: "gmail.draft",
        slots: { request: "Email Pat about lunch" },
        raw: {
          toolName: "open_gmail_email_draft",
          result: {
            status: "draft_opened",
            draft_only: false,
            allow_send: true,
            sent: false,
            affordances: {
              allow_send: true,
              allow_save_draft: true,
              rendered_actions: ["send", "save_draft"],
            },
            envelope: { to: "pat@example.com", cc: "", bcc: "" },
            draft: {
              instruction: "Email Pat about lunch",
              to: "pat@example.com",
              cc: "",
              bcc: "",
              subject: "Lunch",
              body: "Noon tomorrow?",
              proposalId: "gmod_sendable_pod_proposal_1234",
            },
            gmail_send: "ready",
          },
        },
      });
      expect(sendablePayload).not.toBeNull();
      expect(sendablePayload!.draftOnly).toBeUndefined();
      expect(sendablePayload!.allowSend).toBe(true);
      expect(sendablePayload!.initialDraft?.proposalId).toBe("gmod_sendable_pod_proposal_1234");
    });

    it("keeps Send enabled across normal complete, missing-recipient, and missing-body cards", async () => {
      // (a) Normal complete email renders Send enabled immediately.
      vi.mocked(EmailDeliveryService.prepare).mockResolvedValue({
        actionId: "action-complete",
        expiresAt: null,
      });
      vi.mocked(EmailDeliveryService.send).mockResolvedValue({
        actionId: "action-complete",
        messageId: "msg-complete",
        threadId: null,
        outcomeUnknown: false,
      });
      const completePayload = getGmailEmailDraftPayload({
        callId: "call-complete",
        actionId: "gmail.draft",
        slots: { request: "Email Pat" },
        raw: {
          toolName: "open_gmail_email_draft",
          result: {
            status: "draft_opened",
            draft_only: false,
            allow_send: true,
            affordances: {
              allow_send: true,
              allow_save_draft: true,
              rendered_actions: ["send", "save_draft"],
            },
            envelope: { to: "pat@example.com", cc: "", bcc: "" },
            draft: {
              instruction: "Email Pat",
              to: "pat@example.com",
              cc: "",
              bcc: "",
              subject: "Sync",
              body: "Are we still on for 3pm?",
            },
            gmail_send: "ready",
          },
        },
      });
      expect(completePayload!.draftOnly).toBeUndefined();
      expect(completePayload!.allowSend).toBe(true);
      const { unmount: unmountComplete } = render(
        <EmailDraftCard
          initialInstruction={completePayload!.instruction}
          initialDraft={completePayload!.initialDraft ?? undefined}
          draftOnly={Boolean(completePayload!.draftOnly)}
          allowSend={completePayload!.allowSend}
          gmailSend={completePayload!.gmailSend}
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />,
      );
      expect(screen.getByTestId("one-email-draft-send")).toBeEnabled();
      unmountComplete();

      // (b) Opened without a recipient (draft_only=false): typing To enables and sends cleanly.
      const missingToPayload = getGmailEmailDraftPayload({
        callId: "call-missing-to",
        actionId: "gmail.draft",
        slots: { request: "Draft an email to my manager" },
        raw: {
          toolName: "open_gmail_email_draft",
          result: {
            status: "draft_opened",
            draft_only: false,
            allow_send: true,
            affordances: {
              allow_send: true,
              allow_save_draft: true,
              rendered_actions: ["send", "save_draft"],
            },
            envelope: { to: "", cc: "", bcc: "" },
            draft: {
              instruction: "Draft an email to my manager",
              to: "",
              cc: "",
              bcc: "",
              subject: "Weekly update",
              body: "Here is this week's update.",
            },
            gmail_send: "ready",
          },
        },
      });
      expect(missingToPayload!.draftOnly).toBeUndefined();
      expect(missingToPayload!.allowSend).toBe(true);

      const onSent = vi.fn();
      const { unmount: unmountMissingTo } = render(
        <EmailDraftCard
          initialInstruction={missingToPayload!.instruction}
          initialDraft={missingToPayload!.initialDraft ?? undefined}
          draftOnly={Boolean(missingToPayload!.draftOnly)}
          allowSend={missingToPayload!.allowSend}
          primaryAction={missingToPayload!.primaryAction}
          gmailSend={missingToPayload!.gmailSend}
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={onSent}
        />,
      );
      expect(screen.getByTestId("one-email-draft-card")).not.toHaveAttribute("data-draft-only");
      const sendBtn = screen.getByTestId("one-email-draft-send");
      expect(sendBtn).toBeInTheDocument();
      fireEvent.change(screen.getByTestId("one-email-draft-to"), {
        target: { value: "manager@example.com" },
      });
      expect(sendBtn).toBeEnabled();
      fireEvent.click(sendBtn);
      await waitFor(() => expect(EmailDeliveryService.send).toHaveBeenCalledTimes(1));
      expect(EmailDeliveryService.prepare).toHaveBeenCalledWith(
        expect.objectContaining({
          draft: expect.objectContaining({ to: "manager@example.com" }),
        }),
      );
      expect(onSent).toHaveBeenCalledTimes(1);
      unmountMissingTo();

      // (c) Opened without a body (draft_only=false): Send stays present and enabled once typed.
      const missingBodyPayload = getGmailEmailDraftPayload({
        callId: "call-missing-body",
        actionId: "gmail.draft",
        slots: { request: "Draft an email to Pat" },
        raw: {
          toolName: "open_gmail_email_draft",
          result: {
            status: "draft_opened",
            draft_only: false,
            allow_send: true,
            affordances: {
              allow_send: true,
              allow_save_draft: true,
              rendered_actions: ["send", "save_draft"],
            },
            envelope: { to: "pat@example.com", cc: "", bcc: "" },
            draft: {
              instruction: "Draft an email to Pat",
              to: "pat@example.com",
              cc: "",
              bcc: "",
              subject: "Hello",
              body: "",
            },
            gmail_send: "ready",
          },
        },
      });
      expect(missingBodyPayload!.draftOnly).toBeUndefined();
      expect(missingBodyPayload!.allowSend).toBe(true);
      render(
        <EmailDraftCard
          initialInstruction={missingBodyPayload!.instruction}
          initialDraft={missingBodyPayload!.initialDraft ?? undefined}
          draftOnly={Boolean(missingBodyPayload!.draftOnly)}
          allowSend={missingBodyPayload!.allowSend}
          gmailSend={missingBodyPayload!.gmailSend}
          getAuth={getAuth}
          onRequireVault={vi.fn()}
          onDismiss={vi.fn()}
          onSent={vi.fn()}
        />,
      );
      const bodyEditor = screen.getByTestId("one-email-draft-message");
      bodyEditor.innerHTML = "Hi Pat, quick hello.";
      fireEvent.input(bodyEditor);
      expect(screen.getByTestId("one-email-draft-send")).toBeEnabled();
    });
  });
});
