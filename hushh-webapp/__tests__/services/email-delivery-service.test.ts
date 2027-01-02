import { beforeEach, describe, expect, it, vi } from "vitest";
const placement = vi.hoisted(() => vi.fn(async () => false));
vi.mock('@/lib/services/private-agent-specialist-chat', () => ({ ownerContentIsPrivate: placement }));


vi.mock("@/lib/services/api-service", () => ({
  ApiService: { apiFetch: vi.fn(), ownerPodRequest: vi.fn() },
}));

vi.mock('@/lib/services/auth-service', () => ({ AuthService: { getCurrentUser: () => ({ uid: 'owner' }) } }));

import {
  EmailDeliveryError,
  EmailDeliveryService,
  forgetPendingEmailSendAction,
  pendingEmailSendActionIds,
  rememberPendingEmailSendAction,
} from "@/lib/services/email-delivery-service";
import { ApiService } from "@/lib/services/api-service";
import { mailReviewHash } from "@/lib/mail/mail-attachments";

const AUTH = { firebaseIdToken: "firebase-token", vaultOwnerToken: "vault-owner-token" };
const SOURCE_MAIL_REF = "rs1.nX4-qL9_c2VhbGVkLXJlcGx5LXNvdXJjZQ";
const WORKFLOW_ID = "6f1c2b9e-0d4a-4e8b-9a37-1c5d7e9f2b40";
const ACTION_ID = "3f0c9a52-6b1e-4d8a-9c47-2e5b8f1d0a63";

/** What the voice reply card hands the service: the body only, bound by the sealed ref. */
const replyDraft = () => ({
  to: "",
  cc: "",
  bcc: "",
  subject: "",
  body: "  Friday works.\nSee you at noon.",
  htmlBody: "<p>Friday works.<br>See you at noon.</p>",
  sourceMailRef: SOURCE_MAIL_REF,
});

function requestBody(call: number): Record<string, unknown> {
  return JSON.parse(String(vi.mocked(ApiService.apiFetch).mock.calls[call]?.[1]?.body));
}

describe("EmailDeliveryService", () => {
  beforeEach(() => { vi.clearAllMocks(); placement.mockResolvedValue(false); sessionStorage.clear(); });

  it("routes EmailDeliveryService.draft through the owner's private pod in private custody mode", async () => {
    placement.mockResolvedValue(true);
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          to: ["pat@example.com"],
          cc: ["priya@example.com"],
          bcc: [],
          subject: "Launch update",
          body: "Hi Pat,\n\nSharing the launch update.",
          missing_details: [],
        }),
        { status: 200 },
      ),
    );
    await expect(
      EmailDeliveryService.draft({ ...AUTH, instruction: "Email Pat the launch update" }),
    ).resolves.toEqual({
      to: "pat@example.com",
      cc: "priya@example.com",
      bcc: "",
      subject: "Launch update",
      body: "Hi Pat,\n\nSharing the launch update.",
      missingDetails: [],
    });
    expect(ApiService.ownerPodRequest).toHaveBeenCalledWith("gmail/draft", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ instruction: "Email Pat the launch update" }),
      cache: "no-store",
    });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();

    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(
      new Response(JSON.stringify({ detail: { code: "DRAFT_INVALID" } }), { status: 502 }),
    );
    await expect(
      EmailDeliveryService.draft({ ...AUTH, instruction: "Email Pat" }),
    ).rejects.toMatchObject({ code: "DRAFT_INVALID", status: 502 });
  });

  it("asks the pod for a plain draft, and an older pod that refuses the fields still writes one", async () => {
    placement.mockResolvedValue(true);
    vi.mocked(ApiService.ownerPodRequest)
      .mockResolvedValueOnce(new Response("{}", { status: 422 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ to: [], cc: [], bcc: [], subject: "Hall", body: "Is it free?", missing_details: [] }), { status: 200 }));
    await expect(EmailDeliveryService.draft({ ...AUTH, instruction: "Ask about the hall", plain: { signer: "Sam Rivera" } }))
      .resolves.toMatchObject({ subject: "Hall", body: "Is it free?" });
    const asked = vi.mocked(ApiService.ownerPodRequest).mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
    expect(asked).toEqual([
      { instruction: "Ask about the hall", plain: true, signer: "Sam Rivera" },
      { instruction: "Ask about the hall" },
    ]);
  });

  it("refuses source-bound replies in private mode before any proposal can drop the binding", async () => {
    placement.mockResolvedValue(true);
    await expect(EmailDeliveryService.prepare({ ...AUTH, draft: replyDraft(), idempotencyKey: "reply-review" }))
      .rejects.toThrow("source-bound Gmail replies");
    expect(ApiService.ownerPodRequest).not.toHaveBeenCalled();
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  it("keeps the selected sender and sealed source through private confirmation", async () => {
    placement.mockResolvedValue(true);
    const senderMailbox = { account: "b".repeat(32), address: "b@example.test", connection: "11111111-1111-4111-8111-111111111111" };
    const draft = { ...replyDraft(), to: "pat@example.test", subject: "Re: Meeting", senderMailbox };
    const reviewHash = await mailReviewHash({
      owner: "owner", box: senderMailbox, source: SOURCE_MAIL_REF, to: [draft.to],
      subject: draft.subject, body: draft.body, htmlBody: draft.htmlBody,
    });
    const proposal = "gmod_abcd_sealed_mailbox";
    const mailbox = { ...senderMailbox, owner: "owner" };
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(Response.json({
      status: "confirmation_required", action: "send_email", proposal_id: proposal,
      expires_at: new Date(Date.now() + 60000).toISOString(), review_hash: reviewHash, mailbox,
      preview: { to: [draft.to], cc: [], bcc: [], subject: draft.subject, body: draft.body, html_body: draft.htmlBody },
    }));
    const prepared = await EmailDeliveryService.prepare({ ...AUTH, draft, idempotencyKey: "review" });
    expect(prepared.senderLabel).toBe(senderMailbox.address);
    expect(JSON.parse(String(vi.mocked(ApiService.ownerPodRequest).mock.calls[0]?.[1]?.body)))
      .toMatchObject({ source_mail_ref: SOURCE_MAIL_REF, mailbox });
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(Response.json({
      proposalId: proposal, kind: "gmail_mailbox", result: { status: "sent", action: "send_email", message_id: "receipt" },
    }));
    await EmailDeliveryService.send({ ...AUTH, actionId: prepared.actionId, draft });
    expect(ApiService.ownerPodRequest).toHaveBeenLastCalledWith(`actions/${proposal}/confirm`, {
      method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ review_hash: reviewHash }),
    });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  it('binds private sends to the exact reviewed proposal and refuses changed drafts or a hub fallback', async () => {
    placement.mockResolvedValue(true);
    const draft = { to: 'to@example.com', cc: '', bcc: '', subject: 'Hello', body: 'Body' };
    const proposal = 'gmod_abcdefghijklmnop';
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(new Response(JSON.stringify({ status: 'confirmation_required', action: 'send_email', proposal_id: proposal, expires_at: new Date(Date.now() + 60000).toISOString(), preview: { ...draft, to: ['to@example.com'], cc: [], bcc: [], html_body: '' } })));
    const prepared = await EmailDeliveryService.prepare({ firebaseIdToken: 'token', vaultOwnerToken: 'owner-token', draft, idempotencyKey: 'review' });
    await expect(EmailDeliveryService.send({ firebaseIdToken: 'token', vaultOwnerToken: 'owner-token', actionId: prepared.actionId, draft: { ...draft, body: 'changed after review' } })).rejects.toMatchObject({ code: 'PRIVATE_EMAIL_REVIEW_REQUIRED' });
    expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(new Response(JSON.stringify({ proposalId: proposal, kind: 'gmail_mailbox', result: { status: 'sent', action: 'send_email', message_id: 'provider-receipt' } })));
    await expect(EmailDeliveryService.send({ firebaseIdToken: 'token', vaultOwnerToken: 'owner-token', actionId: prepared.actionId, draft })).resolves.toEqual({ actionId: proposal, messageId: 'provider-receipt', threadId: null, outcomeUnknown: false });
    expect(ApiService.ownerPodRequest).toHaveBeenLastCalledWith(`actions/${proposal}/confirm`, { method: 'POST' });
    await expect(EmailDeliveryService.send({ firebaseIdToken: 'token', vaultOwnerToken: 'owner-token', actionId: prepared.actionId, draft })).rejects.toMatchObject({ code: 'PRIVATE_EMAIL_REVIEW_REQUIRED' });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });

  describe("the private agent's cleaned HTML", () => {
    const P = "margin:0 0 16px;line-height:1.6";
    const edited = `<p style="${P}">I'm <b>free</b></p><div>See you</div>`;
    const delivered = `<p style="${P}">I&#x27;m <strong>free</strong></p><p>See you</p>`;
    const reviewed = { to: "pat@example.test, ", cc: "", bcc: "", subject: "Hello", body: edited, htmlBody: edited };
    /** Answers as the agent does: it returns the draft it was given, unless told to change it. */
    const agentPrepares = (action: string, change: Record<string, unknown> = {}) =>
      vi.mocked(ApiService.ownerPodRequest).mockImplementationOnce(async (_path, init) => {
        const { draft } = JSON.parse(String(init?.body));
        return Response.json({
          status: "confirmation_required", action, proposal_id: "gmod_abcdefghijklmnop",
          expires_at: new Date(Date.now() + 60000).toISOString(),
          preview: { ...draft, to: ["pat@example.test"], cc: [], bcc: [], ...change },
        });
      });
    beforeEach(() => placement.mockResolvedValue(true));

    it("sends an edited draft with an apostrophe, and words in the plain part", async () => {
      agentPrepares("send_email");
      const prepared = await EmailDeliveryService.prepare({ ...AUTH, draft: reviewed, idempotencyKey: "k" });
      const sent = JSON.parse(String(vi.mocked(ApiService.ownerPodRequest).mock.calls[0]?.[1]?.body)).draft;
      expect(sent.html_body).toBe(delivered);
      expect(sent.body).toBe("I'm free\n\nSee you");
      vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(Response.json({
        proposalId: prepared.actionId, kind: "gmail_mailbox",
        result: { status: "sent", action: "send_email", message_id: "receipt" },
      }));
      await expect(EmailDeliveryService.send({ ...AUTH, actionId: prepared.actionId, draft: reviewed }))
        .resolves.toMatchObject({ messageId: "receipt" });
    });

    it("saves the same draft to Gmail", async () => {
      agentPrepares("save_draft");
      vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(Response.json({
        proposalId: "gmod_abcdefghijklmnop", kind: "gmail_mailbox",
        result: { status: "saved", action: "save_draft", draft_id: "d1" },
      }));
      await expect(EmailDeliveryService.saveGmailDraft({ ...AUTH, draft: reviewed })).resolves.toBeUndefined();
    });

    it.each([
      { html_body: delivered.replace("free", "busy") },
      { html_body: `${delivered}<p><a href="https://evil.example">x</a></p>` },
      { body: "Something else" },
      { to: ["someone@example.test"] },
    ])("still refuses a changed message %#", async (change) => {
      agentPrepares("save_draft", change);
      await expect(EmailDeliveryService.saveGmailDraft({ ...AUTH, draft: reviewed }))
        .rejects.toMatchObject({ code: "PRIVATE_EMAIL_REVIEW_REQUIRED" });
      expect(ApiService.ownerPodRequest).toHaveBeenCalledTimes(1);
    });
  });

  it("reconciles a send status through both owner credentials without provider or mail content", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      action_id: ACTION_ID,
      state: "sent",
      gmail_message_id: "must-not-leak",
    }), { status: 200 }));
    await expect(EmailDeliveryService.sendStatus({ ...AUTH, actionId: ACTION_ID }))
      .resolves.toEqual({ actionId: ACTION_ID, state: "sent" });
    expect(ApiService.apiFetch).toHaveBeenCalledWith(
      `/api/one/email/send/status/${ACTION_ID}`,
      { method: "POST", headers: expect.objectContaining({
        Authorization: "Bearer firebase-token",
        "X-Hushh-Consent": "Bearer vault-owner-token",
      }) },
    );
  });

  it("names the stored schedule when another device asked for the same email first", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(Response.json(
      { action_id: ACTION_ID, stored_action_id: "first-device", state: "scheduled" }));
    await expect(EmailDeliveryService.sendStatus({ firebaseIdToken: "t", vaultOwnerToken: "v", actionId: ACTION_ID }))
      .resolves.toEqual({ actionId: "first-device", state: "scheduled" });
  });

  it("keeps only same-owner opaque send action IDs across reload and forgets settled attempts", () => {
    rememberPendingEmailSendAction("owner-1", ACTION_ID);
    expect(pendingEmailSendActionIds("owner-1")).toEqual([ACTION_ID]);
    expect(pendingEmailSendActionIds("owner-2")).toEqual([]);
    const stored = sessionStorage.getItem("one-email-pending-send-actions:v1:owner-1") ?? "";
    expect(stored).toContain(ACTION_ID);
    expect(stored).not.toContain("firebase-token");
    expect(stored).not.toContain("vault-owner-token");
    forgetPendingEmailSendAction("owner-1", ACTION_ID);
    expect(pendingEmailSendActionIds("owner-1")).toEqual([]);
  });

  it.each([false, true])("accepts only a distinct future archive reversal (private=%s)", async (privateOwner) => {
    placement.mockResolvedValue(privateOwner);
    const proposalId = "gmod_abcdefghijklmnop";
    const transport = vi.mocked(privateOwner ? ApiService.ownerPodRequest : ApiService.apiFetch);
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const valid = { proposal_id: "gmod_reversal000", expires_at: expiresAt };
    for (const undo of [valid, { ...valid, expires_at: "invalid" }, { ...valid, proposal_id: proposalId }]) {
      const result = { status: "executed", action: "archive", count: 2, undo };
      transport.mockResolvedValueOnce(new Response(JSON.stringify(privateOwner
        ? { proposalId, kind: "gmail_mailbox", result } : result), { status: 200 }));
      expect((await EmailDeliveryService.executeMailboxProposal({ ...AUTH, proposalId })).undo)
        .toEqual(undo === valid ? { proposalId: valid.proposal_id, expiresAt, count: 2 } : undefined);
    }
  });

  it("offers Undo for Trash with the number of emails it can put back", async () => {
    placement.mockResolvedValue(true);
    const proposalId = "gmod_abcdefghijklmnop";
    const expiresAt = new Date(Date.now() + 60_000).toISOString();
    const inverse = { proposal_id: "gmod_inverse1", expires_at: expiresAt };
    for (const [count, undo] of [
      [2, { proposalId: "gmod_inverse1", expiresAt, count: 2, action: "trash" }], [4, undefined], [0, undefined],
    ] as const) {
      vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(new Response(JSON.stringify({
        proposalId, kind: "gmail_mailbox",
        result: { status: "executed", action: "trash", count: 3, undo: { ...inverse, count } },
      }), { status: 200 }));
      expect((await EmailDeliveryService.executeMailboxProposal({ ...AUTH, proposalId })).undo).toEqual(undo);
    }
  });

  it.each([false, true])("does not turn partial or uncertain mailbox changes into completed actions (private=%s)", async (privateOwner) => {
    placement.mockResolvedValue(privateOwner);
    const proposalId = "gmod_abcdefghijklmnop";
    const transport = vi.mocked(privateOwner ? ApiService.ownerPodRequest : ApiService.apiFetch);
    for (const result of [
      { status: "partially_executed", action: "trash", count: 1, total: 3 },
      { status: "outcome_unknown", action: "trash", count: 0, total: 3 },
    ]) {
      transport.mockResolvedValueOnce(new Response(JSON.stringify(privateOwner
        ? { proposalId, kind: "gmail_mailbox", result } : result), { status: 200 }));
    }
    await expect(EmailDeliveryService.executeMailboxProposal({ ...AUTH, proposalId }))
      .rejects.toMatchObject({
        code: "GMAIL_MAILBOX_OUTCOME_UNKNOWN",
        message: "Gmail confirmed 1 of 3 changes. The remaining result is uncertain. Check Gmail before making this change again.",
      });
    await expect(EmailDeliveryService.executeMailboxProposal({ ...AUTH, proposalId }))
      .rejects.toMatchObject({ code: "GMAIL_MAILBOX_OUTCOME_UNKNOWN" });
    expect(transport).toHaveBeenCalledTimes(2);
    expect(privateOwner ? ApiService.apiFetch : ApiService.ownerPodRequest).not.toHaveBeenCalled();
  });

  it.each([
    ["before it was sent", false, "GMAIL_MAILBOX_NOT_SENT"],
    ["after it was sent", true, "GMAIL_MAILBOX_OUTCOME_UNKNOWN"],
  ])("tells a private mailbox change that failed %s from one that may have gone through", async (_when, sent, code) => {
    placement.mockResolvedValue(true);
    vi.mocked(ApiService.ownerPodRequest).mockImplementationOnce(async (_path, init) => {
      // The transport calls this in the step that sends, after the pod was woken and signed in.
      if (sent) await (init as { beforeDispatch?: () => Promise<void> }).beforeDispatch?.();
      throw new TypeError("Failed to fetch");
    });
    await expect(EmailDeliveryService.executeMailboxProposal({ ...AUTH, proposalId: "gmod_abcdefghijklmnop" }))
      .rejects.toMatchObject({ code });
  });

  it("keeps explicit draft fields and both short-lived auth credentials at the delivery boundary", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ action_id: "email_action_1", expires_at: "2026-08-26T00:00:00Z" }), {
        status: 200,
      }),
    );

    await EmailDeliveryService.prepare({
      firebaseIdToken: "firebase-token",
      vaultOwnerToken: "vault-owner-token",
      idempotencyKey: "idem-1",
      draft: { to: "to@example.com", cc: "cc@example.com", bcc: "", subject: "Hello", body: "Body" },
    });

    expect(ApiService.apiFetch).toHaveBeenCalledWith("/api/one/email/prepare", {
      method: "POST",
      headers: {
        Authorization: "Bearer firebase-token",
        "X-Hushh-Consent": "Bearer vault-owner-token",
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        to: "to@example.com",
        cc: "cc@example.com",
        bcc: "",
        subject: "Hello",
        body: "Body",
        idempotency_key: "idem-1",
      }),
    });
  });

  it("carries the reviewed rich representation alongside the plain-text fallback", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ action_id: "email_action_1", expires_at: "2026-08-26T00:00:00Z" }), {
        status: 200,
      }),
    );

    await EmailDeliveryService.prepare({
      firebaseIdToken: "firebase-token",
      vaultOwnerToken: "vault-owner-token",
      idempotencyKey: "idem-2",
      draft: {
        to: "to@example.com",
        cc: "",
        bcc: "",
        subject: "Hello",
        body: "**Welcome**",
        htmlBody: "<p><strong>Welcome</strong></p>",
      },
    });

    expect(JSON.parse(String(vi.mocked(ApiService.apiFetch).mock.calls[0][1]?.body))).toMatchObject({
      html_body: "<p><strong>Welcome</strong></p>",
      body: "**Welcome**",
    });
  });

  it("sends only a Drive file reference for review and a bound token after confirmation", async () => {
    vi.mocked(ApiService.apiFetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({
        action_id: "drive-action",
        attachment_token: "sealed-review-token",
        drive_attachment: {
          filename: "Brief.pdf",
          mime_type: "application/pdf",
          size: 2048,
          source_account_label: "Connected Drive account",
        },
      }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: "sent", action_id: "drive-action", message_id: "sent-1" }), { status: 200 }));
    const auth = { firebaseIdToken: "firebase-token", vaultOwnerToken: "vault-owner-token" };
    const draft = {
      to: "pat@example.com", cc: "", bcc: "", subject: "Brief", body: "See attachment",
      driveFileId: "drive-file-1",
    };

    const prepared = await EmailDeliveryService.prepare({ ...auth, draft, idempotencyKey: "review-key-123456" });
    expect(prepared.driveAttachment).toMatchObject({ filename: "Brief.pdf", size: 2048 });
    expect(JSON.parse(String(vi.mocked(ApiService.apiFetch).mock.calls[0][1]?.body))).toMatchObject({
      drive_attachment: { file_id: "drive-file-1" },
    });

    const sent = await EmailDeliveryService.send({ ...auth, draft, actionId: prepared.actionId, attachmentToken: prepared.attachmentToken });
    const sendBody = JSON.parse(String(vi.mocked(ApiService.apiFetch).mock.calls[1][1]?.body));
    expect(sendBody.attachment_token).toBe("sealed-review-token");
    expect(sendBody).not.toHaveProperty("drive_attachment");
    expect(sendBody).not.toHaveProperty("driveFileId");
    expect(sent).toMatchObject({ actionId: "drive-action", messageId: "sent-1" });
  });

  it("binds a reply by its sealed source ref alone on prepare and send, and returns the recorded send action", async () => {
    vi.mocked(ApiService.apiFetch)
      .mockResolvedValueOnce(new Response(JSON.stringify({ action_id: ACTION_ID, expires_at: "2026-10-05T00:10:00Z" }), {
        status: 200,
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify({
        action_id: ACTION_ID,
        message_id: "msg-1",
        thread_id: "thread-1",
        state: "sent",
        outcome_unknown: false,
      }), { status: 200 }));

    const prepared = await EmailDeliveryService.prepare({ ...AUTH, draft: replyDraft(), idempotencyKey: "idem-reply" });
    const sent = await EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: prepared.actionId });

    expect(vi.mocked(ApiService.apiFetch).mock.calls.map(([path]) => path)).toEqual([
      "/api/one/email/prepare",
      "/api/one/email/send",
    ]);
    expect(requestBody(0)).toEqual({
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      body: "  Friday works.\nSee you at noon.",
      html_body: "<p>Friday works.<br>See you at noon.</p>",
      idempotency_key: "idem-reply",
      source_mail_ref: SOURCE_MAIL_REF,
    });
    expect(requestBody(1)).toEqual({
      action_id: ACTION_ID,
      to: "",
      cc: "",
      bcc: "",
      subject: "",
      body: "  Friday works.\nSee you at noon.",
      html_body: "<p>Friday works.<br>See you at noon.</p>",
      source_mail_ref: SOURCE_MAIL_REF,
    });
    expect(sent).toEqual({ actionId: ACTION_ID, messageId: "msg-1", threadId: "thread-1", outcomeUnknown: false });
  });

  it("refuses a draft bound to two original emails before any request leaves the device", async () => {
    const draft = { ...replyDraft(), sourceWorkflowId: WORKFLOW_ID };
    const attempts: Array<() => Promise<unknown>> = [
      () => EmailDeliveryService.prepare({ ...AUTH, draft, idempotencyKey: "idem-reply" }),
      () => EmailDeliveryService.send({ ...AUTH, draft, actionId: ACTION_ID }),
    ];
    for (const attempt of attempts) {
      const error = await attempt().then(() => null, (cause: unknown) => cause);
      expect(error).toBeInstanceOf(EmailDeliveryError);
      expect(error).toMatchObject({ status: 400 });
    }
    expect(ApiService.apiFetch).not.toHaveBeenCalled();

    // Control: the information-request reply still carries its own single binding.
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ action_id: ACTION_ID }), { status: 200 }),
    );
    await EmailDeliveryService.prepare({
      ...AUTH,
      draft: { ...draft, sourceMailRef: undefined },
      idempotencyKey: "idem-reply",
    });
    expect(requestBody(0)).toMatchObject({ source_workflow_id: WORKFLOW_ID });
    expect(requestBody(0)).not.toHaveProperty("source_mail_ref");
  });

  it("maps reply-binding failures to local copy without echoing the server's detail", async () => {
    const cases = [
      ["REPLY_SOURCE_CHANGED", "The original email or your Gmail connection changed. Ask One to prepare the reply again."],
      ["REPLY_SOURCE_REF_EXPIRED", "This reply expired. Ask One to prepare it again."],
    ] as const;
    for (const [code, message] of cases) {
      vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: { code, message: "Re: Q3 numbers <maya@example.com>" } }), {
          status: 409,
        }),
      );
      await expect(
        EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: ACTION_ID }),
      ).rejects.toMatchObject({ code, status: 409, message });
    }
  });

  it("maps a missing Gmail send scope to a safe reconnect error without echoing server detail", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: "GMAIL_SEND_PERMISSION_REQUIRED", message: "do not expose" } }), {
        status: 409,
      }),
    );

    await expect(
      EmailDeliveryService.draft({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        instruction: "draft something",
      }),
    ).rejects.toMatchObject<Partial<EmailDeliveryError>>({
      code: "GMAIL_SEND_PERMISSION_REQUIRED",
      message: "Reconnect Gmail to grant mail sending permission.",
    });
  });

  it("directs a disabled Gmail sender to reconnect without exposing server detail", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      new Response(JSON.stringify({ detail: { code: "GMAIL_SEND_DISABLED", message: "do not expose" } }), {
        status: 409,
      }),
    );

    await expect(
      EmailDeliveryService.prepare({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        idempotencyKey: "idem-3",
        draft: { to: "to@example.com", cc: "", bcc: "", subject: "Hello", body: "Body" },
      }),
    ).rejects.toMatchObject<Partial<EmailDeliveryError>>({
      code: "GMAIL_SEND_DISABLED",
      message: "Reconnect Gmail to continue. Your draft is still here.",
      needsGmailReconnect: false,
      needsGmailSendingEnabled: true,
    });
  });

  it("requires a sent state and matching action before reporting success", async () => {
    for (const response of [
      {}, { action_id: ACTION_ID }, { state: "prepared", action_id: ACTION_ID },
      { state: "sent", action_id: "another-action" },
      { state: "sent", action_id: ACTION_ID, outcome_unknown: true },
    ]) {
      vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify(response), { status: 200 }));
      await expect(EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: ACTION_ID }))
        .rejects.toMatchObject({ code: "EMAIL_ACTION_OUTCOME_UNKNOWN" });
    }
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ state: "sent", action_id: ACTION_ID }), { status: 200 }));
    await expect(EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: ACTION_ID, senderToken: "bound-sender", draftRef: "draft_reference_1234", revision: 2 }))
      .resolves.toMatchObject({ actionId: ACTION_ID, outcomeUnknown: false, messageId: null });
    expect(requestBody(5)).toMatchObject({ sender_token: "bound-sender", draft_ref: "draft_reference_1234", revision: 2 });
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({ state: "outcome_unknown", action_id: ACTION_ID }), { status: 200 }));
    await expect(EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: ACTION_ID }))
      .resolves.toMatchObject({ outcomeUnknown: true });
  });

  it("distinguishes Gmail authorization failures from owner authorization and temporary outages", async () => {
    const cases = [
      { code: "GMAIL_NOT_READY", status: 401, reconnect: true },
      { code: "GMAIL_NOT_READY", status: 403, reconnect: true },
      { code: "GMAIL_SEND_NOT_READY", status: 401, reconnect: true },
      { code: "GMAIL_SEND_NOT_READY", status: 403, reconnect: true },
      { code: "GMAIL_DELIVERY_USER_MISMATCH", status: 403, reconnect: false },
      { code: null, status: 401, reconnect: false },
      { code: "GMAIL_NOT_READY", status: 503, reconnect: false },
    ];
    for (const { code, status, reconnect } of cases) {
      vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(
        new Response(JSON.stringify({ detail: { code, message: "private provider detail" } }), { status }),
      );
      const error = await EmailDeliveryService.send({ ...AUTH, draft: replyDraft(), actionId: ACTION_ID })
        .catch((cause: unknown) => cause);
      expect(error).toBeInstanceOf(EmailDeliveryError);
      expect(error).toMatchObject({ code, status, needsGmailReconnect: reconnect });
      expect((error as EmailDeliveryError).message).not.toContain("private provider detail");
      expect((error as EmailDeliveryError).message).toBe(
        reconnect
          ? "Reconnect Gmail to continue."
          : status === 503
            ? "Mail could not be completed. Please review the draft and try again."
            : "Unlock your vault and try again.",
      );
    }
  });

  it("renders structured recipient lists from the drafting boundary into editable fields", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValue(
      new Response(
        JSON.stringify({
          to: ["to@example.com"],
          cc: ["cc@example.com"],
          bcc: [],
          subject: "Hello",
          body: "Body",
          missing_details: [],
        }),
        { status: 200 },
      ),
    );

    await expect(
      EmailDeliveryService.draft({
        firebaseIdToken: "firebase-token",
        vaultOwnerToken: "vault-owner-token",
        instruction: "Write a hello.",
      }),
    ).resolves.toMatchObject({
      to: "to@example.com",
      cc: "cc@example.com",
      bcc: "",
    });
  });
  it.each(["network", "invalid-json", "invalid-receipt"])(
    "does not invite a duplicate mailbox write after %s", async (failure) => {
      if (failure === "network") {
        vi.mocked(ApiService.apiFetch).mockRejectedValueOnce(new TypeError("Connection lost"));
      } else {
        vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(
          failure === "invalid-json" ? "not json" : JSON.stringify({ status: "executed", count: -1 }),
          { status: 200 },
        ));
      }
      await expect(EmailDeliveryService.executeMailboxProposal({
        firebaseIdToken: "synthetic-id", vaultOwnerToken: "synthetic-owner", proposalId: "synthetic-proposal",
      })).rejects.toMatchObject({ code: "GMAIL_MAILBOX_OUTCOME_UNKNOWN" });
      expect(ApiService.apiFetch).toHaveBeenCalledTimes(1);
    },
  );

  it("preserves an explicit mailbox authorization refusal", async () => {
    vi.mocked(ApiService.apiFetch).mockResolvedValueOnce(new Response(JSON.stringify({
      detail: { code: "GMAIL_MAILBOX_CONNECTION_CHANGED" },
    }), { status: 409 }));
    await expect(EmailDeliveryService.executeMailboxProposal({
      firebaseIdToken: "synthetic-id", vaultOwnerToken: "synthetic-owner", proposalId: "synthetic-proposal",
    })).rejects.toMatchObject({ code: "GMAIL_MAILBOX_CONNECTION_CHANGED", status: 409 });
  });

});


describe("private send recovery", () => {
  it("retains the opaque proposal and reads only pod settlement evidence", async () => {
    vi.clearAllMocks(); sessionStorage.clear(); placement.mockResolvedValue(true);
    const proposal = "gmod_abcdefghijklmnop";
    rememberPendingEmailSendAction("owner", proposal);
    expect(pendingEmailSendActionIds("owner")).toEqual([proposal]);
    expect(pendingEmailSendActionIds("foreign")).toEqual([]);
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(new Response(JSON.stringify({ proposalId: proposal, kind: "gmail_mailbox", state: "outcome_unknown" })));
    await expect(EmailDeliveryService.sendStatus({ ...AUTH, actionId: proposal })).resolves.toEqual({ actionId: proposal, state: "outcome_unknown" });
    expect(ApiService.ownerPodRequest).toHaveBeenCalledWith(`actions/${proposal}/status`, { method: "GET" });
    vi.mocked(ApiService.ownerPodRequest).mockResolvedValueOnce(new Response(JSON.stringify({ proposalId: "gmod_wrongwrongwrong", kind: "gmail_mailbox", state: "sent" })));
    await expect(EmailDeliveryService.sendStatus({ ...AUTH, actionId: proposal })).rejects.toMatchObject({ code: "EMAIL_ACTION_OUTCOME_UNKNOWN" });
    vi.mocked(ApiService.ownerPodRequest).mockRejectedValueOnce(new Error("pod offline"));
    await expect(EmailDeliveryService.sendStatus({ ...AUTH, actionId: proposal })).rejects.toThrow("pod offline");
    placement.mockResolvedValue(false);
    await expect(EmailDeliveryService.sendStatus({ ...AUTH, actionId: proposal })).rejects.toMatchObject({ code: "ACTION_NOT_FOUND" });
    expect(ApiService.apiFetch).not.toHaveBeenCalled();
  });
});
