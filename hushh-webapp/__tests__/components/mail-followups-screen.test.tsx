/**
 * Saving a draft writes a Task, and every Task write replaces the saved-Tasks promise the
 * session hands this screen. That refresh must not reset the screen or cancel the save that
 * caused it, and a draft the Overview asked for creates nothing until it is saved.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailFollowupsScreen, type MailDraftRequest } from "@/components/gmail/mail-followups-screen";
import { checkMailFollowup } from "@/components/gmail/mail-followups-session-watch";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import { type MailFollowupsService, SendRefused, SendUnconfirmed } from "@/lib/services/mail-followups-service";

const todos = vi.hoisted(() => ({ load: vi.fn(), trackMail: vi.fn(), updateMail: vi.fn(), setStatus: vi.fn(), remove: vi.fn(), moveMail: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: todos }));
// Whether the pod can send later, and what it was asked to send.
const pod = vi.hoisted(() => {
  class PodScheduleError extends Error {
    constructor(readonly code: string, readonly scheduleId?: string) { super(code); }
  }
  return { canSend: false, send: vi.fn(), control: vi.fn(), tasks: [] as unknown[], PodScheduleError };
});
vi.mock("@/lib/services/pod-scheduled-tasks", () => ({
  MAIL_FOLLOWUP_TEMPLATE: "agent_email.send_followup.v1",
  PodScheduleError: pod.PodScheduleError,
  PodScheduledTasksClient: class {
    status = async () => ({ available: pod.canSend, code: null, templates: pod.canSend ? ["agent_email.send_followup.v1"] : [], tasks: pod.tasks, authorization_limit_at: null });
    sendMailFollowup = (...args: unknown[]) => pod.send(...args);
    control = (...args: unknown[]) => pod.control(...args);
  },
}));
vi.mock("@/components/gmail/mail-followups-session-watch", () => ({ checkMailFollowup: vi.fn(), useSettledMailTasks: () => undefined }));
vi.mock("next/navigation", () => ({ usePathname: () => "/one/gmail" }));

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const box = { account: "acct-a", connection: "conn-a", address: "neha@hushh.ai" };
const KEY = "b".repeat(64);
const finding: MailFollowup = {
  account: box.account, connection: box.connection, source_kind: "mail_thread", key: KEY, thread: sid("morgan"), source: sid("morgan"),
  title: "Choose the payment term", participant: "Morgan Lee", debtor: "morgan@example.test", waiting_on: "owner",
  fulfilment: "A payment term", quote: "Please choose a payment term.", document: null, promised_wording: null,
};
const known = { kind: "reply" as const, title: "Choose the payment term", reason: "Morgan needs a payment term.", quote: "Please choose a payment term." };
const request: MailDraftRequest = { id: "r1", sourceId: sid("morgan"), title: "Choose the payment term", expectation: "Reply to this message: Choose the payment term", known };

function services() {
  return {
    directions: vi.fn(async () => ["Ask about the payment term", "Confirm the payment term options"]),
    draft: vi.fn<typeof MailFollowupsService.draft>(async () => ({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." })),
    open: vi.fn(async () => ({subject: "Kit received", sender: "Morgan", body: "Reference 123", files: [], body_truncated: false})),
    track: vi.fn(async () => finding),
    recent: vi.fn(async () => ({ items: [] })),
    sendReply: vi.fn(async () => ({ proposalId: "gmod_synthetic_proposal_1", source: sid("sentmail") })),
    settleSend: vi.fn(async () => ({ state: "not_sent" as const })),
    forgetDrafts: vi.fn(),
    attach: vi.fn(async (file: File) => held(file)),
    discardAttachments: vi.fn(async () => undefined),
  };
}
let heldCount = 0;
/** What the pod answers when it holds a file: the file named by digest, never its bytes. */
function held(file: File) {
  heldCount += 1;
  return { id: `att_${String(heldCount).padStart(24, "A")}`, name: file.name, mime: file.type || "application/pdf", size: file.size, sha256: String(heldCount).padStart(64, "a") };
}
function mount(mail = services(), draftRequest: MailDraftRequest | null = request) {
  const tree = (saved: Promise<{ tasks: unknown[] }>, req = draftRequest ?? undefined) => (
    <MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={saved as never} draftRequest={req} />
  );
  const view = render(tree(Promise.resolve({ tasks: [] })));
  return { mail, rerenderWith: (saved: Promise<{ tasks: unknown[] }>) => view.rerender(tree(saved)), ...view };
}

beforeEach(() => {
  pod.canSend = false;
  pod.tasks = [];
  pod.send.mockReset().mockResolvedValue({ id: "schedule-1" });
  pod.control.mockReset().mockResolvedValue({});
  todos.load.mockReset().mockResolvedValue({ tasks: [] });
  todos.trackMail.mockReset().mockResolvedValue({ success: true });
  todos.updateMail.mockReset().mockResolvedValue({ success: true });
  todos.setStatus.mockReset().mockResolvedValue({ success: true });
  todos.remove.mockReset().mockResolvedValue({ success: true });
});
afterEach(cleanup);

describe("a draft the Overview asked for", () => {
  it("keeps a slow Overview reply in the review surface and retries the same source", async () => {
    const mail = services();
    mail.draft.mockRejectedValueOnce(new Error("Mailbox temporarily unavailable."));
    render(<MailFollowupsScreen session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({tasks: []}) as never}
      draftRequest={request} mail={mail as never} onDraftSaved={vi.fn()} />);
    expect(screen.getByRole("status")).toHaveTextContent("Preparing your reply");
    expect(await screen.findByRole("alert")).toHaveTextContent("Mailbox temporarily unavailable");
    expect(screen.queryByRole("button", {name: "Track a conversation"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name: "Try again"}));
    expect(await screen.findByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(mail.draft).toHaveBeenLastCalledWith(box, request.sourceId, request.expectation, expect.anything(), expect.objectContaining({ onNotes: expect.any(Function) }));
  });

  it("shows the real stage and the words as they are written, then the draft in their place", async () => {
    const mail = services();
    let finish: (value: { to: string; subject: string; body: string }) => void = () => undefined;
    mail.draft.mockImplementationOnce((async (_box: unknown, _source: unknown, _ask: unknown, _signal: unknown, extra: { onProgress?: (p: unknown) => void }) => {
      extra.onProgress?.({ stage: "reading", again: false, text: "" });
      extra.onProgress?.({ stage: "writing", again: false, text: "Hi Morgan,\n\nThirty days" });
      return new Promise((resolve) => { finish = resolve as typeof finish; });
    }) as never);
    render(<MailFollowupsScreen session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({tasks: []}) as never}
      draftRequest={request} mail={mail as never} onDraftSaved={vi.fn()} />);
    expect(await screen.findByTestId("draft-words")).toHaveTextContent("Hi Morgan, Thirty days");
    expect(screen.getByRole("status")).toHaveTextContent("Writing your reply…");
    act(() => finish({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Hi Morgan,\n\nThirty days works for us." }));
    expect(await screen.findByLabelText("Message")).toHaveValue("Hi Morgan,\n\nThirty days works for us.");
    expect(screen.queryByTestId("draft-words")).toBeNull();
  });

  it("says it is writing again when a repair replaces the words", async () => {
    const mail = services();
    mail.draft.mockImplementationOnce((async (_b: unknown, _s: unknown, _a: unknown, _sig: unknown, extra: { onProgress?: (p: unknown) => void }) => {
      extra.onProgress?.({ stage: "writing", again: true, text: "Hi Morgan, a new try" });
      return new Promise(() => undefined);
    }) as never);
    render(<MailFollowupsScreen session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({tasks: []}) as never}
      draftRequest={request} mail={mail as never} onDraftSaved={vi.fn()} />);
    expect(await screen.findByText("Writing it again to fix a detail…")).toBeVisible();
    expect(screen.getByTestId("draft-words")).toHaveTextContent("Hi Morgan, a new try");
  });

  it("opens for review and creates no Task until it is saved", async () => {
    const { mail } = mount();
    expect(await screen.findByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(mail.draft).toHaveBeenCalledWith(box, request.sourceId, request.expectation, expect.anything(), expect.objectContaining({ onNotes: expect.any(Function) }));
    expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(todos.trackMail).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("is saved to one Task for that email even when saving refreshes the saved Tasks mid-way", async () => {
    const { mail, rerenderWith } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", revision: 1, mailFollowup: finding };
    // The write replaces the session's saved-Tasks promise while the save is still running.
    todos.trackMail.mockImplementation(async () => {
      rerenderWith(Promise.resolve({ tasks: [task] }));
      return { success: true };
    });
    todos.load.mockResolvedValue({ tasks: [task] });
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    await waitFor(() => expect(screen.getByText("Draft saved for review.")).toBeVisible());
    expect(mail.track).toHaveBeenCalledTimes(1);
    expect(todos.trackMail).toHaveBeenCalledTimes(1);
    expect(todos.trackMail).toHaveBeenCalledWith(session, expect.objectContaining({ source: request.sourceId, draft: expect.objectContaining({ body: "Thirty days works for us." }) }));
    expect(todos.updateMail).toHaveBeenCalledWith(session, task, { draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us.", draftedAt: expect.any(String) } });
    expect(screen.queryByRole("heading", { name: "Review draft" })).toBeNull();
  });

  it("sends the reviewed draft immediately, without a schedule, and files the reply as Done only after Gmail confirmed it", async () => {
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    const stored = { ...task, revision: 2, mailFollowup: { ...finding, draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." } } };
    todos.load.mockResolvedValueOnce({ tasks: [task] }).mockResolvedValue({ tasks: [stored] });
    const { mail } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(mail.sendReply.mock.calls[0]![1]).toMatchObject({ source: request.sourceId, draft: expect.objectContaining({ to: "morgan@example.test", body: "Thirty days works for us." }) });
    // No schedule, no waiting period, no second model call.
    expect(pod.send).not.toHaveBeenCalled();
    expect(mail.draft).toHaveBeenCalledTimes(1);
    // The card records the confirmed send; for something the owner owed, that settles it.
    const change = todos.updateMail.mock.calls.at(-1)![2] as { sent: { source?: string; at: string }; keepOpen?: boolean };
    expect(change.sent.source).toBe(sid("sentmail"));
    expect(change.keepOpen).toBeUndefined();
    expect(screen.queryByRole("heading", { name: "Review draft" })).toBeNull();
  });

  it("sends a message for the person who must act as itself, and leaves the sender's request open", async () => {
    const mail = services();
    mail.draft.mockResolvedValue({ to: "raj@example.test", subject: "Missed call", body: "Hi Raj,\n\nCould you share times with Frieda?", delegate: true } as never);
    mount(mail);
    expect(await screen.findByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(screen.getByText("raj@example.test")).toBeVisible();
    // Saving or scheduling would bind this message to the sender's email: neither is offered.
    expect(screen.queryByRole("button", { name: "Save for review" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve and schedule" })).toBeNull();
    expect(screen.queryByLabelText("Keep this open until they reply")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent. This request stays open until you have what you need.")).toBeVisible());
    expect(mail.sendReply.mock.calls[0]![1]).toMatchObject({ draft: expect.objectContaining({ to: "raj@example.test", delegate: true }) });
    // The card is not recorded as answered, and the outcome is never looked for in the original thread.
    expect(todos.updateMail).not.toHaveBeenCalled();
    expect(mail.settleSend).not.toHaveBeenCalled();
  });

  it("cannot send a message for the person who must act when no address was found, and says why", async () => {
    const mail = services();
    mail.draft.mockImplementation((async (...args: unknown[]) => {
      (args[4] as { onNotes?: (n: unknown) => void }).onNotes?.({ missing: ["I could not find Raj's email address in this conversation or your mailbox."], replyAllCc: [], suggestions: [] });
      return { to: "", subject: "Missed call", body: "Hi Raj,\n\nCould you share times with Frieda?", delegate: true };
    }) as never);
    mount(mail);
    expect(await screen.findByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(screen.getByText("No address yet")).toBeVisible();
    expect(screen.getByTestId("draft-missing")).toHaveTextContent("could not find Raj's email address");
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    expect(screen.getByLabelText("Message")).toHaveValue("Hi Raj,\n\nCould you share times with Frieda?");
  });

  it("shows Sending… while it works and ignores a second click", async () => {
    const { mail } = mount();
    let confirm!: (value: { proposalId: string; source: string | null }) => void;
    mail.sendReply.mockImplementation(() => new Promise((resolve) => { confirm = resolve; }));
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    const button = await screen.findByRole("button", { name: "Send now" });
    fireEvent.click(button);
    expect(await screen.findByRole("button", { name: "Sending…" })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Sending…" }));
    fireEvent.click(screen.getByRole("button", { name: "Sending…" }));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    confirm({ proposalId: "gmod_synthetic_proposal_1", source: sid("sentmail") });
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  });

  it("keeps the draft and says nothing was sent when the send is refused, and lets the owner try again", async () => {
    const { mail } = mount();
    mail.sendReply.mockRejectedValueOnce(new SendRefused("Allow One to send from this Gmail account, then try again."));
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Allow One to send from this Gmail account");
    expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(todos.updateMail).not.toHaveBeenCalled();
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(2);
  });

  it("settles a send whose answer was lost against the sent mail before anything is sent again", async () => {
    const { mail } = mount();
    mail.sendReply.mockRejectedValueOnce(new SendUnconfirmed("We could not confirm this reply went out. Checking your Sent mail."));
    mail.settleSend.mockResolvedValueOnce({ state: "sent", source: sid("sentmail") } as never);
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    // The email is in Sent mail, so it is recorded as sent and never sent a second time.
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(mail.settleSend).toHaveBeenCalledTimes(1);
  });

  it("does not send again when it cannot tell whether the last send went out", async () => {
    const { mail } = mount();
    mail.sendReply.mockRejectedValueOnce(new SendUnconfirmed("We could not confirm this reply went out."));
    mail.settleSend.mockRejectedValue(new Error("unavailable"));
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Check your Sent mail before sending again");
    expect(todos.updateMail).not.toHaveBeenCalled();
    // A second click settles the first attempt first, finds it cannot, and still sends nothing.
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.settleSend).toHaveBeenCalledTimes(2));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(await screen.findByRole("alert")).toHaveTextContent("Check your Sent mail before sending again");
  });

  it("confirms the same review again when the first try never started, instead of preparing a second email", async () => {
    const { mail } = mount();
    mail.sendReply.mockImplementationOnce((async (_box: unknown, input: { onPrepared?: (id: string) => void }) => {
      input.onPrepared?.("gmod_synthetic_proposal_1");
      throw new SendUnconfirmed("lost");
    }) as never);
    mail.settleSend.mockResolvedValue({ state: "waiting" } as never);
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("We could not confirm this reply went out");
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect((mail.settleSend.mock.calls as unknown[][]).at(-1)![1]).toMatchObject({ proposalId: "gmod_synthetic_proposal_1", inThread: true });
    expect(mail.sendReply.mock.calls.at(-1)![1]).toMatchObject({ resume: "gmod_synthetic_proposal_1" });
  });

  it("allows a retry once the sent mail shows the first attempt never went out", async () => {
    const { mail } = mount();
    mail.sendReply.mockRejectedValueOnce(new SendUnconfirmed("lost"));
    mail.settleSend.mockResolvedValue({ state: "not_sent" });
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("it was not sent");
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(2);
  });

  it("keeps the card open when the owner chose to wait for the answer", async () => {
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    todos.load.mockResolvedValue({ tasks: [task] });
    mount();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Keep this open until they reply" }));
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent. Waiting for their reply.")).toBeVisible());
    expect(todos.updateMail.mock.calls.at(-1)![2]).toMatchObject({ keepOpen: true });
  });

  it("records a delivered reply quietly: a busy moment in storage is retried and nothing says it did not finish", async () => {
    const { mail } = mount();
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    todos.updateMail.mockResolvedValueOnce({ success: false });
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/^Sent\.$/)).toBeVisible());
    expect(screen.queryByText(/did not finish/i)).toBeNull();
    expect(screen.queryByRole("button", { name: "Save to Follow-ups" })).toBeNull();
    // The first save was refused and the second went through; the email was sent exactly once.
    expect(todos.updateMail.mock.calls.length).toBe(3);
    expect(todos.updateMail.mock.calls.at(-1)![2]).toMatchObject({ sent: { source: sid("sentmail") } });
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  });

  it("never sends again when the follow-up still cannot be saved: the next Send now finds the delivered email instead", async () => {
    const { mail } = mount();
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    todos.updateMail.mockResolvedValue({ success: false });
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/^Sent\.$/)).toBeVisible(), { timeout: 5000 });
    expect(screen.queryByText(/did not finish/i)).toBeNull();
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(mail.forgetDrafts).toHaveBeenCalledWith(request.sourceId);
    // The attempt stays on record, so sending the same words again reads the Sent mail first.
    cleanup();
    mail.settleSend.mockResolvedValue({ state: "sent" as never, source: sid("sentmail") } as never);
    todos.updateMail.mockResolvedValue({ success: true });
    render(<MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [] }) as never} draftRequest={request} />);
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.settleSend).toHaveBeenCalled());
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  }, 15000);

  it("records the follow-up from the card's own finding and never asks a model for it", async () => {
    const { mail } = mount();
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/^Sent\.$/)).toBeVisible());
    expect(mail.track).toHaveBeenCalled();
    for (const call of mail.track.mock.calls) expect(call[5]).toEqual(known);
  });

  it("has nothing to record for a thank-you, so it records nothing and asks no model", async () => {
    const mail = services();
    const thanks: MailDraftRequest = { id: "r2", sourceId: sid("priya"), title: "Cedar print order confirmed", expectation: "Thank them: Cedar print order confirmed" };
    render(<MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [] }) as never} draftRequest={thanks} onDraftSaved={vi.fn()} />);
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Sending…" })).toBeNull());
    expect(mail.track).not.toHaveBeenCalled();
    expect(todos.trackMail).not.toHaveBeenCalled();
    expect(screen.queryByText(/did not finish/i)).toBeNull();
  });

  it("tells the surface that opened it that the reply was sent, not that a draft was saved", async () => {
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    todos.load.mockResolvedValue({ tasks: [task] });
    const saved = vi.fn();
    render(<MailFollowupsScreen mail={services() as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [] }) as never} draftRequest={request} onDraftSaved={saved} />);
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved).toHaveBeenCalledWith("Sent.");
  });

  it("schedules nothing, even when the follow-up cannot be stored: the reply goes out once and says Sent.", async () => {
    pod.canSend = true;
    todos.trackMail.mockResolvedValue({ success: false });
    const { mail } = mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/^Sent\.$/)).toBeVisible(), { timeout: 5000 });
    expect(pod.send).not.toHaveBeenCalled();
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).toBeNull();
  }, 15000);

  it("refuses to save for another mailbox's finding", async () => {
    const mail = services();
    mail.track.mockResolvedValue({ ...finding, connection: "conn-b" });
    mount(mail);
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The mailbox changed");
    expect(todos.trackMail).not.toHaveBeenCalled();
  });
});

it("opens a completed text reply directly and drafts against the received message", async () => {
  const { mail, rerenderWith } = mount(services(), null);
  const received = { source: sid("received-kit"), filename: null };
  const task = { id: KEY, title: finding.title, status: "done", sourceAgent: "gmail", revision: 2, mailFollowup: { ...finding, received } };
  rerenderWith(Promise.resolve({ tasks: [task] }));
  fireEvent.click(await screen.findByRole("button", { name: "View reply" }));
  expect(await screen.findByText("Reference 123")).toBeVisible();
  expect(mail.open).toHaveBeenCalledWith(box, received.source, expect.anything());
  expect(screen.queryByRole("button", {name: "Back to Follow-ups"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name: "Draft reply"}));
  await screen.findByLabelText("What would you like to say?");
  expect(mail.directions).toHaveBeenCalledWith(box, received.source, expect.any(String), expect.objectContaining({purpose: "reply"}), expect.anything());
  fireEvent.click(screen.getByRole("button", {name: "Draft reply"}));
  await screen.findByLabelText("Message");
  expect(mail.draft).toHaveBeenCalledWith(box, received.source, expect.stringContaining("acknowledgement"), expect.anything(), expect.objectContaining({ onNotes: expect.any(Function) }));
});

it("shows a long link in the opened email as one short blue link that opens the whole address", async () => {
  const tracking = "Ab1/".repeat(110);
  const address = `https://pehchaan-dr.hdfc.bank.in:443/kycengine/ekyc?jid=${tracking}=`;
  const { mail, rerenderWith } = mount(services(), null);
  mail.open.mockResolvedValueOnce({ subject: "KYC pending", sender: "HDFC Bank", body: `Click on the link below to proceed:\n\n${address}\n\nWarm regards,`, files: [], body_truncated: false });
  const received = { source: sid("received-kit"), filename: null };
  const task = { id: KEY, title: finding.title, status: "done", sourceAgent: "gmail", revision: 2, mailFollowup: { ...finding, received } };
  rerenderWith(Promise.resolve({ tasks: [task] }));
  fireEvent.click(await screen.findByRole("button", { name: "View reply" }));
  const link = await screen.findByRole("link");
  expect(link).toHaveTextContent("pehchaan-dr.hdfc.bank.in/kycengine/ekyc");
  expect(link).toHaveAttribute("href", new URL(address).href);
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(link.textContent!.length).toBeLessThanOrEqual(40);
  expect(screen.queryByText(new RegExp(tracking.slice(0, 16)))).toBeNull();
});

describe("a draft for an email that is already tracked, or about to be", () => {
  const open = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", revision: 3, mailFollowup: finding };
  function mountWith(tasks: unknown[], mail = services()) {
    render(<MailFollowupsScreen session={session} account={box.account} connection={box.connection} verifiedAddress={box.address}
      savedTasks={Promise.resolve({ tasks }) as never} draftRequest={request} mail={mail as never} onDraftSaved={vi.fn()} />);
    return mail;
  }

  it("attaches the draft to the open Task: no model call, no second create", async () => {
    todos.load.mockResolvedValue({ tasks: [open] });
    const mail = mountWith([open]);
    await screen.findByLabelText("Message");
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    await waitFor(() => expect(screen.getByText("Draft saved for review.")).toBeVisible());
    expect(mail.track).not.toHaveBeenCalled();
    expect(todos.trackMail).not.toHaveBeenCalled();
    expect(todos.updateMail).toHaveBeenCalledWith(session, open, { draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us.", draftedAt: expect.any(String) } });
  });

  it("shows the draft already saved on that Task at once, without asking the model", async () => {
    const stored = { to: "morgan@example.test", subject: "Re: Payment terms", body: "Saved earlier." };
    mountWith([{ ...open, mailFollowup: { ...finding, draft: stored } }]);
    expect(await screen.findByLabelText("Message")).toHaveValue("Saved earlier.");
  });

  it("works out the promise while the draft is read, so saving only writes the Task", async () => {
    const mail = services();
    mountWith([], mail);
    await screen.findByLabelText("Message");
    await waitFor(() => expect(mail.track).toHaveBeenCalledTimes(1));
    todos.load.mockResolvedValue({ tasks: [open] });
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    await waitFor(() => expect(screen.getByText("Draft saved for review.")).toBeVisible());
    expect(mail.track).toHaveBeenCalledTimes(1);
    expect(todos.trackMail).toHaveBeenCalledTimes(1);
  });
});

describe("when the owner owes the answer", () => {
  const owed = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  async function openDraftDialog() {
    const view = mount(services(), null);
    view.rerenderWith(Promise.resolve({ tasks: [owed] }));
    fireEvent.click(await screen.findByRole("button", { name: "Draft reply" }));
    expect(await screen.findByLabelText("What would you like to say?")).toBeInTheDocument();
    expect(view.mail.draft).not.toHaveBeenCalled();
    return view;
  }

  it("asks for one line first and drafts the reply from it", async () => {
    const { mail } = await openDraftDialog();
    fireEvent.change(screen.getByLabelText("What would you like to say?"), { target: { value: "Thirty days works" } });
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    expect(await screen.findByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(mail.draft).toHaveBeenCalledWith(box, finding.source, "Reply to this message: A payment term", expect.anything(), expect.objectContaining({
      writing: { tone: "Professional", purpose: "reply", note: "Thirty days works" },
      onNotes: expect.any(Function),
    }));
    expect(screen.getByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Back to Follow-ups/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Save for review" })).toHaveLength(1);
  });

  it("drafts a reply, not a request, when the owner adds nothing", async () => {
    const { mail } = await openDraftDialog();
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    expect(await screen.findByLabelText("Message")).toBeVisible();
    expect(mail.draft).toHaveBeenCalledWith(box, finding.source, "Reply to this message: A payment term", expect.anything(), expect.objectContaining({ onNotes: expect.any(Function) }));
  });
});

describe("the board after the owner approved a send", () => {
  const scheduleId = `schedule_${"a".repeat(32)}`;
  const approved = {
    id: `gmail_mail_thread:${KEY}`, title: "Get the signed NDA", status: "pending", sourceAgent: "gmail", revision: 4,
    mailFollowup: { ...finding, waiting_on: "participant", scheduleId, watching: true,
      draft: { to: "morgan@example.test", subject: "Re: NDA", body: "Could you send the signed NDA?" } },
  };
  const nowSeconds = Math.floor(Date.now() / 1000);
  function board() {
    pod.canSend = true;
    todos.load.mockResolvedValue({ tasks: [approved] });
    return render(<MailFollowupsScreen mail={services() as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [approved] }) as never} />);
  }
  const column = (name: string) => screen.getByRole("region", { name });

  it("shows a send that is waiting for its time as waiting, not as a draft to review", async () => {
    pod.tasks = [{ id: scheduleId, state: "scheduled", next_run_at: nowSeconds + 90, last_run: null }];
    board();
    await waitFor(() => expect(column("In Progress")).toHaveTextContent("Get the signed NDA"));
    expect(column("In Progress")).toHaveTextContent(/Sends /);
    expect(screen.getByRole("button", { name: "View send" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Review draft" })).toBeNull();
  });

  it("shows a send that went out as sent", async () => {
    pod.tasks = [{ id: scheduleId, state: "completed", next_run_at: nowSeconds - 60, last_run: { started_at: nowSeconds - 60, finished_at: nowSeconds - 55, sent_source: "ms1.sent" } }];
    board();
    await waitFor(() => expect(column("In Progress")).toHaveTextContent(/Sent /));
    expect(screen.getByRole("button", { name: "View sent" })).toBeVisible();
  });

  it("says a send did not go through, keeps the draft to review, and lets the owner send it again", async () => {
    pod.tasks = [{ id: scheduleId, state: "needs_review", next_run_at: nowSeconds - 60, last_run: { state: "outcome_uncertain", started_at: nowSeconds - 60, finished_at: nowSeconds - 59 } }];
    board();
    await waitFor(() => expect(column("To Do")).toHaveTextContent("Send did not go through"));
    fireEvent.click(screen.getByRole("button", { name: "Review draft" }));
    expect(await screen.findByRole("button", { name: "Send now" })).toBeVisible();
  });

  it("sends now, and never lets the send that did not go through go out behind it", async () => {
    const row = { id: scheduleId, state: "needs_review", revision: 3, next_run_at: nowSeconds - 60, last_run: { state: "outcome_uncertain", started_at: nowSeconds - 60, finished_at: nowSeconds - 59 } };
    pod.tasks = [row];
    const mail = services();
    pod.canSend = true;
    todos.load.mockResolvedValue({ tasks: [approved] });
    render(<MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [approved] }) as never} />);
    await waitFor(() => expect(column("To Do")).toHaveTextContent("Send did not go through"));
    fireEvent.click(screen.getByRole("button", { name: "Review draft" }));
    expect(await screen.findByText(/Check your Sent mail before sending again/)).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    // The earlier review is cancelled only after Gmail confirmed this send, and nothing is scheduled.
    await waitFor(() => expect(pod.control).toHaveBeenCalledWith(row, "cancel", expect.anything()));
    expect(pod.send).not.toHaveBeenCalled();
    expect(mail.sendReply.mock.invocationCallOrder[0]).toBeLessThan(pod.control.mock.invocationCallOrder[0]!);
  });

  describe("a send the owner schedules for later (unchanged)", () => {
    async function openScheduledReview(mail = services()) {
      pod.canSend = true;
      const open = { ...approved, mailFollowup: { ...approved.mailFollowup, scheduleId: undefined, draft: undefined } };
      todos.load.mockResolvedValue({ tasks: [open] });
      render(<MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
        verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [open] }) as never} />);
      fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
      fireEvent.click(await screen.findByRole("radio", { name: /Send one follow-up/ }));
      fireEvent.click(screen.getByRole("button", { name: "Review message" }));
      await screen.findByLabelText("Message");
      return { mail, open };
    }

    it("is still approved and scheduled through the one-time send, not sent at once", async () => {
      const { mail } = await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Approve and schedule" }));
      await waitFor(() => expect(pod.send).toHaveBeenCalledTimes(1));
      const [, , , due] = pod.send.mock.calls[0]!;
      expect(due as number).toBeGreaterThan(Math.floor(Date.now() / 1000));
      expect(mail.sendReply).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    });

    it("links a send that is already on record for this promise instead of scheduling a second", async () => {
      pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_REQUEST_CONFLICT", scheduleId));
      await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Approve and schedule" }));
      await waitFor(() => expect(screen.getByText(/already on record for this/)).toBeVisible());
      expect(todos.updateMail).toHaveBeenCalledWith(session, expect.anything(), { scheduleId, watching: true });
    });

    it("tells the owner why the pod would not take the schedule, in words and never as a code", async () => {
      pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_GMAIL_MANAGE_REQUIRED"));
      await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Approve and schedule" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Allow One to send from this Gmail account");
      expect(alert.textContent).not.toMatch(/SCHEDULE_|BROWSER_/);
    });
  });

  it("does not offer a second send while the first is waiting", async () => {
    pod.tasks = [{ id: scheduleId, state: "scheduled", next_run_at: nowSeconds + 90, last_run: null }];
    board();
    await waitFor(() => expect(column("In Progress")).toHaveTextContent("Get the signed NDA"));
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });
});

describe("who a reply goes to", () => {
  function withRecipients() {
    const mail = services();
    mail.draft = vi.fn(async (_box: unknown, _source: unknown, _expectation: unknown, _signal: unknown, extra?: { onNotes?: (notes: { missing: string[]; replyAllCc: string[]; suggestions: never[] }) => void }) => {
      extra?.onNotes?.({ missing: ["Which of the two dates should we offer?"], replyAllCc: ["ankit@example.test", "dee@example.test"], suggestions: [] });
      return { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." };
    }) as never;
    return mail;
  }

  it("shows the person replied to, asks what the writer could not decide, and adds no one by itself", async () => {
    mount(withRecipients());
    await screen.findByRole("heading", { name: "Review draft" });
    expect(screen.getByTestId("draft-missing")).toHaveTextContent("Which of the two dates should we offer?");
    const envelope = screen.getByText("To").closest("dl")!;
    expect(envelope).toHaveTextContent("morgan@example.test");
    expect(envelope).not.toHaveTextContent("Cc");
    // Cc and Bcc are one compact control until asked for; nothing else about them is on screen.
    expect(screen.queryByLabelText("Add Cc")).toBeNull();
    expect(screen.queryByLabelText("Add Bcc")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Cc Bcc" }));
    expect(screen.getByRole("checkbox", { name: /Reply all/ })).not.toBeChecked();
    expect(screen.getByTestId("draft-recipients")).toHaveTextContent("Also sends to ankit@example.test, dee@example.test");
  });

  it("adds the others on the email only when Reply all is chosen, and takes them off again", async () => {
    mount(withRecipients());
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.click(screen.getByRole("button", { name: "Cc Bcc" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Reply all/ }));
    expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent("ankit@example.test");
    expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent("dee@example.test");
    fireEvent.click(screen.getByRole("checkbox", { name: /Reply all/ }));
    expect(screen.queryByRole("list", { name: "Cc recipients" })).toBeNull();
  });

  it("takes only addresses the owner types, in Cc or Bcc, and never one that is not an address", async () => {
    mount(withRecipients());
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.click(screen.getByRole("button", { name: "Cc Bcc" }));
    fireEvent.change(screen.getByLabelText("Add Bcc"), { target: { value: "audit@example.test, not-an-address" } });
    fireEvent.keyDown(screen.getByLabelText("Add Bcc"), { key: "Enter" });
    expect(screen.getByRole("alert")).toHaveTextContent("is not an email address");
    expect(screen.queryByRole("list", { name: "Bcc recipients" })).toBeNull();
    fireEvent.change(screen.getByLabelText("Add Bcc"), { target: { value: "Audit@Example.test" } });
    fireEvent.keyDown(screen.getByLabelText("Add Bcc"), { key: "Enter" });
    expect(screen.getByRole("list", { name: "Bcc recipients" })).toHaveTextContent("audit@example.test");
    fireEvent.click(screen.getByRole("button", { name: "Remove audit@example.test from Bcc" }));
    expect(screen.queryByRole("list", { name: "Bcc recipients" })).toBeNull();
  });

  it("keeps exactly the reviewed recipients when the draft is saved", async () => {
    mount(withRecipients());
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.click(screen.getByRole("button", { name: "Cc Bcc" }));
    fireEvent.click(screen.getByRole("checkbox", { name: /Reply all/ }));
    fireEvent.change(screen.getByLabelText("Add Bcc"), { target: { value: "audit@example.test" } });
    fireEvent.keyDown(screen.getByLabelText("Add Bcc"), { key: "Enter" });
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    await waitFor(() => expect(todos.trackMail).toHaveBeenCalled());
    expect(todos.trackMail).toHaveBeenCalledWith(
      session,
      expect.objectContaining({
        draft: expect.objectContaining({
          to: "morgan@example.test",
          cc: ["ankit@example.test", "dee@example.test"],
          bcc: ["audit@example.test"],
          replyAll: true,
        }),
      }),
    );
  });
});


describe("a saved draft is never reused behind the owner's back", () => {
  const yesterday = new Date(Date.now() - 26 * 3600 * 1000).toISOString();
  const saved = { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us.", draftedAt: yesterday };
  const tracked = (draft: object) => ({ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", revision: 1, mailFollowup: { ...finding, draft } });

  async function openSaved(draft: object, mail = services()) {
    todos.load.mockResolvedValue({ tasks: [tracked(draft)] });
    const view = render(
      <MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
        verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [tracked(draft)] }) as never} draftRequest={request} />,
    );
    await screen.findByLabelText("Message");
    return { mail, view };
  }

  it("shows a draft from an earlier day exactly as it was left, says when it was written, and writes nothing new by itself", async () => {
    const { mail } = await openSaved(saved);
    expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(screen.getByTestId("draft-age")).toHaveTextContent(/Drafted .*conversation may have moved on/);
    expect(mail.draft).not.toHaveBeenCalled();
  });

  it("writes a fresh draft only when the owner asks for one", async () => {
    const mail = services();
    mail.draft.mockResolvedValueOnce({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Thanks, 45 days it is." });
    await openSaved(saved, mail);
    fireEvent.click(screen.getByRole("button", { name: "Write a new draft" }));
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("Thanks, 45 days it is."));
    expect(mail.draft).toHaveBeenCalledTimes(1);
    // The fresh text is stamped as written now, so the note goes away.
    expect(screen.queryByTestId("draft-age")).toBeNull();
  });

  it("says nothing about a draft written today, and says a draft with no known time was written earlier", async () => {
    await openSaved({ ...saved, draftedAt: new Date().toISOString() });
    expect(screen.queryByTestId("draft-age")).toBeNull();
    cleanup();
    await openSaved({ to: saved.to, subject: saved.subject, body: saved.body });
    expect(screen.getByTestId("draft-age")).toHaveTextContent("Drafted earlier.");
    expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us.");  // the owner's words stay
  });

  it("does not show an old machine draft that still has a gap in it; a fresh one is written instead", async () => {
    const mail = services();
    await openSaved({ to: saved.to, subject: saved.subject, body: "Thank you. Please see my response below: [specify approval or corrections]." }, mail);
    await waitFor(() => expect(mail.draft).toHaveBeenCalled());
    expect(screen.queryByDisplayValue(/\[specify approval/)).toBeNull();
    expect(await screen.findByLabelText("Message")).toHaveValue("Thirty days works for us.");
  });

  it("shows an old draft that was saved as one line in paragraphs, and sends exactly the text shown", async () => {
    const mail = services();
    await openSaved({ to: saved.to, subject: saved.subject, body: "Hi, Please find the checklist attached. Let me know if you need anything else. Best," }, mail);
    const shown = "Hi,\n\nPlease find the checklist attached. Let me know if you need anything else.\n\nBest,";
    expect(screen.getByLabelText("Message")).toHaveValue(shown);
    expect(mail.draft).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    expect(mail.sendReply.mock.calls[0]![1].draft.body).toBe(shown);
  });

  it("sends the paragraphs the owner typed exactly as they are, line breaks and all", async () => {
    const mail = services();
    await openSaved({ ...saved, draftedAt: new Date().toISOString() }, mail);
    const typed = "Hi Morgan,\n\nThirty days works for us.\nPlease confirm.\n\nBest regards,\nSharu Khan";
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: typed } });
    expect(screen.getByLabelText("Message")).toHaveValue(typed);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    expect(mail.sendReply.mock.calls[0]![1].draft.body).toBe(typed);
  });

  it("keeps a dated draft exactly as the owner left it, even if it has square brackets", async () => {
    const mail = services();
    await openSaved({ ...saved, body: "Re [Mail UAT M29-02]: noted." , draftedAt: new Date().toISOString() }, mail);
    expect(screen.getByLabelText("Message")).toHaveValue("Re [Mail UAT M29-02]: noted.");
    expect(mail.draft).not.toHaveBeenCalled();
  });
});

describe("removing a finished conversation from Done", () => {
  const done = {
    id: `gmail_mail_thread:${KEY}`, title: "Send the pricing sheet", status: "done", sourceAgent: "gmail", revision: 2,
    mailFollowup: { ...finding, waiting_on: "participant", watching: false },
  };
  const swipeLeft = (row: Element) => {
    const fire = (type: string, x: number) => {
      const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 60 });
      Object.defineProperties(event, { pointerId: { value: 1 }, pointerType: { value: "touch" }, isPrimary: { value: true } });
      fireEvent(row, event);
    };
    fire("pointerdown", 200);
    fire("pointermove", 100);
    fire("pointerup", 100);
  };
  function openDone() {
    todos.load.mockResolvedValue({ tasks: [done] });
    render(<MailFollowupsScreen mail={services() as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [done] }) as never} />);
  }

  it("writes the Tasks removal, reloads, and the conversation leaves Done", async () => {
    openDone();
    fireEvent.click(await screen.findByRole("button", { name: "View Done conversations" }));
    const dialog = screen.getByRole("dialog", { name: "Done" });
    todos.load.mockResolvedValue({ tasks: [{ ...done, status: "deleted", deletedAt: "2026-12-05T00:00:00.000Z" }] });
    swipeLeft(within(dialog).getByRole("button", { name: "Send the pricing sheet" }));
    await waitFor(() => expect(todos.remove).toHaveBeenCalledWith({ ...session, task: done, isCurrent: expect.any(Function) }));
    await waitFor(() => expect(within(screen.getByRole("dialog", { name: "Done" })).queryByText("Send the pricing sheet")).toBeNull());
    expect(todos.load).toHaveBeenCalled();
  });

  it("keeps the conversation in Done when the removal cannot be saved", async () => {
    todos.remove.mockResolvedValue({ success: false });
    openDone();
    fireEvent.click(await screen.findByRole("button", { name: "View Done conversations" }));
    const dialog = screen.getByRole("dialog", { name: "Done" });
    swipeLeft(within(dialog).getByRole("button", { name: "Send the pricing sheet" }));
    await waitFor(() => expect(todos.remove).toHaveBeenCalledOnce());
    expect(within(screen.getByRole("dialog", { name: "Done" })).getByRole("button", { name: "Send the pricing sheet" })).toBeEnabled();
  });
});

describe("Smart Reply", () => {
  function withSuggestions() {
    const mail = services();
    mail.draft = vi.fn(async (_b: unknown, _s: unknown, _e: unknown, _sig: unknown, extra?: { onNotes?: (n: unknown) => void }) => {
      extra?.onNotes?.({
        missing: [], replyAllCc: [],
        suggestions: [
          { label: "Approve", body: "Hi Sharu,\n\nApproved for that period.\n\nBest regards,\nJhumma" },
          { label: "I'll review", body: "Hi Sharu,\n\nThanks, I'll review and get back to you.\n\nBest regards,\nJhumma" },
        ],
      });
      return { to: "morgan@example.test", subject: "Re: Payment terms", body: "Hi Sharu,\n\nNoted, thank you.\n\nBest regards,\nJhumma" };
    }) as never;
    return mail;
  }

  it("offers short replies and fills the draft with the one chosen, with no second model call and nothing sent", async () => {
    const { mail } = mount(withSuggestions());
    await screen.findByRole("heading", { name: "Review draft" });
    expect(screen.getByLabelText("Message")).toHaveValue("Hi Sharu,\n\nNoted, thank you.\n\nBest regards,\nJhumma");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByLabelText("Message")).toHaveValue("Hi Sharu,\n\nApproved for that period.\n\nBest regards,\nJhumma");
    fireEvent.click(screen.getByRole("button", { name: "I'll review" }));
    expect(screen.getByLabelText("Message")).toHaveValue("Hi Sharu,\n\nThanks, I'll review and get back to you.\n\nBest regards,\nJhumma");
    expect(mail.draft).toHaveBeenCalledTimes(1);
    expect(pod.send).not.toHaveBeenCalled();
    expect(todos.trackMail).not.toHaveBeenCalled();
  });

  it("asks before replacing the owner's own edits, and keeps them if told to", async () => {
    mount(withSuggestions());
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "My own words." } });
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Replace your edits");
    expect(screen.getByLabelText("Message")).toHaveValue("My own words.");
    fireEvent.click(screen.getByRole("button", { name: "Keep mine" }));
    expect(screen.getByLabelText("Message")).toHaveValue("My own words.");
    fireEvent.click(screen.getByRole("button", { name: "Approve" }));
    fireEvent.click(screen.getByRole("button", { name: "Replace" }));
    expect(screen.getByLabelText("Message")).toHaveValue("Hi Sharu,\n\nApproved for that period.\n\nBest regards,\nJhumma");
  });

  it("shows no suggestions when the writer gave none", async () => {
    mount();
    await screen.findByRole("heading", { name: "Review draft" });
    expect(screen.queryByTestId("smart-replies")).toBeNull();
  });
});


describe("files on a reply", () => {
  // A send whose outcome was never learned is remembered for the tab; these start with none.
  beforeEach(() => {
    window.sessionStorage.clear();
    // Filing a confirmed send on its card: the same stored task the plain send test uses.
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    const stored = { ...task, revision: 2, mailFollowup: { ...finding, draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." } } };
    todos.load.mockResolvedValueOnce({ tasks: [task] }).mockResolvedValue({ tasks: [stored] });
  });
  const pdf = () => new File(["%PDF-1.4 synthetic"], "Plan.pdf", { type: "application/pdf" });
  const choose = (...files: File[]) => fireEvent.change(screen.getByTestId("attach-input"), { target: { files } });

  it("attaches a chosen file, shows it as a compact row and sends it with the reviewed words", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    const row = await screen.findByTestId("attachment-row");
    expect(row).toHaveTextContent("Plan.pdf");
    expect(row).toHaveTextContent("PDF · 18 B");
    expect(mail.attach).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    const sent = mail.sendReply.mock.calls[0]![1] as { draft: { attachments: { name: string }[] } };
    expect(sent.draft.attachments).toEqual([expect.objectContaining({ name: "Plan.pdf", size: 18 })]);
  });

  it("does not send or save while a file is still on its way", async () => {
    const mail = services();
    let arrive: (value: ReturnType<typeof held>) => void = () => undefined;
    mail.attach.mockImplementationOnce((file: File) => new Promise((resolve) => { arrive = (value) => resolve({ ...value, name: file.name }); }));
    mount(mail);
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    expect(await screen.findByTestId("attachment-pending")).toHaveTextContent("Attaching…");
    expect(screen.getByRole("button", { name: "Send now" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save for review" })).toBeDisabled();
    arrive(held(pdf()));
    await screen.findByTestId("attachment-row");
    expect(screen.getByRole("button", { name: "Send now" })).toBeEnabled();
  });

  it("removes a file from the reply and lets the pod release it", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    await screen.findByTestId("attachment-row");
    fireEvent.click(screen.getByRole("button", { name: "Remove Plan.pdf" }));
    expect(screen.queryByTestId("attachment-row")).toBeNull();
    expect(mail.discardAttachments).toHaveBeenCalledWith([expect.stringMatching(/^att_/)]);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalled());
    expect((mail.sendReply.mock.calls[0]![1] as { draft: { attachments?: unknown } }).draft.attachments).toBeUndefined();
  });

  it("says why a file cannot be attached and never skips it silently", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(new File(["MZ"], "setup.exe"), new File([new Uint8Array(4 * 1024 * 1024)], "Big.pdf", { type: "application/pdf" }));
    const alerts = await screen.findAllByRole("alert");
    expect(alerts.map((node) => node.textContent).join(" ")).toMatch(/setup\.exe was not attached\. Gmail does not accept this type of file\./);
    expect(alerts.map((node) => node.textContent).join(" ")).toMatch(/Big\.pdf was not attached\. This file is larger than 3 MB\./);
    expect(mail.attach).not.toHaveBeenCalled();
  });

  it("attaches files dropped on the message", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    fireEvent.drop(screen.getByTestId("draft-attachments"), { dataTransfer: { files: [pdf()], types: ["Files"] } });
    expect(await screen.findByTestId("attachment-row")).toHaveTextContent("Plan.pdf");
    expect(mail.attach).toHaveBeenCalledTimes(1);
  });

  it("saves the files with the draft for review", async () => {
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", revision: 1, mailFollowup: finding };
    todos.trackMail.mockResolvedValue({ success: true });
    todos.load.mockResolvedValue({ tasks: [task] });
    mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    await screen.findByTestId("attachment-row");
    fireEvent.click(screen.getByRole("button", { name: "Save for review" }));
    await waitFor(() => expect(screen.getByText("Draft saved for review.")).toBeVisible());
    const saved = todos.trackMail.mock.calls[0]![1] as { draft: { attachments: { name: string }[] } };
    expect(saved.draft.attachments).toEqual([expect.objectContaining({ name: "Plan.pdf" })]);
  });

  it("settles an unknown outcome against sent mail that carries the same files, never sending again", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    await screen.findByTestId("attachment-row");
    mail.sendReply.mockRejectedValueOnce(new SendUnconfirmed("We could not confirm this reply went out."));
    mail.settleSend.mockResolvedValueOnce({ state: "sent", source: sid("sentmail") } as never);
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText("Sent.")).toBeVisible());
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(mail.settleSend.mock.calls[0]![1]).toMatchObject({ body: "Thirty days works for us.", files: [{ name: "Plan.pdf", size: 18 }] });
  });

  it("keeps the same words with other files apart from a send whose outcome is unknown", async () => {
    const { mail } = mount();
    await screen.findByRole("heading", { name: "Review draft" });
    choose(pdf());
    await screen.findByTestId("attachment-row");
    mail.sendReply.mockRejectedValueOnce(new SendUnconfirmed("lost"));
    mail.settleSend.mockRejectedValue(new Error("unavailable"));
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await screen.findByText(/Check your Sent mail before sending again/);
    fireEvent.click(screen.getByRole("button", { name: "Remove Plan.pdf" }));
    mail.settleSend.mockReset().mockResolvedValue({ state: "not_sent" });
    fireEvent.click(screen.getByRole("button", { name: "Send now" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(2));
    expect(mail.settleSend).not.toHaveBeenCalled();
  });
});

describe("the mailbox check and the draft for a task run together", () => {
  const owed = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  const check = vi.mocked(checkMailFollowup);
  async function open() {
    const view = mount(services(), null);
    view.rerenderWith(Promise.resolve({ tasks: [owed] }));
    fireEvent.click(await screen.findByRole("button", { name: "Draft reply" }));
    expect(await screen.findByLabelText("What would you like to say?")).toBeInTheDocument();
    return view;
  }
  const pending = <T,>() => {
    let settle!: (value: T) => void;
    const promise = new Promise<T>((resolve) => (settle = resolve));
    return { promise, settle };
  };

  it("asks the writer at once instead of after the mailbox check, and shows the draft when nothing arrived", async () => {
    const { mail } = await open();
    const slow = pending<boolean>();
    check.mockReturnValueOnce(slow.promise as never);
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));

    // The check has not answered, and the writer is already working.
    await waitFor(() => expect(mail.draft).toHaveBeenCalledTimes(1));
    expect(check).toHaveBeenCalledTimes(1);
    expect(screen.queryByLabelText("Message")).toBeNull();

    slow.settle(false);
    expect(await screen.findByLabelText("Message")).toHaveValue("Thirty days works for us.");
  });

  it("throws the draft away and says the reply arrived when the check finds it", async () => {
    const { mail } = await open();
    const slow = pending<boolean>();
    check.mockReturnValueOnce(slow.promise as never);
    todos.load.mockResolvedValue({ tasks: [] });
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    await waitFor(() => expect(mail.draft).toHaveBeenCalledTimes(1));
    const writerSignal = mail.draft.mock.calls[0]![3] as unknown as AbortSignal;

    slow.settle(true);
    expect(await screen.findByText("The requested reply arrived.")).toBeVisible();
    expect(writerSignal.aborted).toBe(true);
    expect(screen.queryByLabelText("Message")).toBeNull();
  });

  it("cancels the writer when the check itself fails, and shows that failure", async () => {
    const { mail } = await open();
    check.mockRejectedValueOnce(new Error("Mailbox temporarily unavailable."));
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    await waitFor(() => expect(mail.draft).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Mailbox temporarily unavailable.")).toBeVisible();
    expect((mail.draft.mock.calls[0]![3] as unknown as AbortSignal).aborted).toBe(true);
  });

  it("opens an editable reply from the selected suggestion and keeps that choice on retry", async () => {
    const { mail } = await open();
    const body = "Hi Morgan,\n\nThanks for sharing the terms.\n\nCould you confirm the available payment periods?\n\nBest,\nNeha";
    mail.draft.mockRejectedValueOnce(new Error("Writer unavailable")).mockResolvedValueOnce({
      to: "morgan@example.test", subject: "Re: Payment terms", body,
    });
    fireEvent.click(await screen.findByRole("button", { name: "Confirm the payment term options" }));
    expect(screen.getByRole("group", { name: "Preparing your draft" })).toBeVisible();
    expect(await screen.findByRole("alert")).toHaveTextContent("Writer unavailable");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByLabelText("Message")).toHaveValue(body);
    expect(screen.getByLabelText("Subject")).toHaveValue("Re: Payment terms");
    expect(screen.getByLabelText("Subject")).toHaveAttribute("readonly");
    fireEvent.change(screen.getByLabelText("Message"), { target: { value: "Edited reply" } });
    expect(screen.getByLabelText("Message")).toHaveValue("Edited reply");
    expect(mail.draft).toHaveBeenCalledTimes(2);
    expect(mail.draft).toHaveBeenLastCalledWith(box, finding.source, expect.any(String), expect.anything(),
      expect.objectContaining({ writing: { tone: "Professional", note: "Confirm the payment term options", purpose: "reply" } }));
    expect(mail.sendReply).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("cancels a pending suggestion after the mailbox check has finished", async () => {
    const { mail } = await open();
    const slow = pending<Awaited<ReturnType<typeof mail.draft>>>();
    mail.draft.mockReturnValueOnce(slow.promise);
    fireEvent.click(await screen.findByRole("button", { name: "Ask about the payment term" }));
    const status = await screen.findByText("Preparing your draft…");
    const writer = mail.draft.mock.calls[0]![3];
    fireEvent.keyDown(status, { key: "Escape" });
    await waitFor(() => expect(writer.aborted).toBe(true));
    await act(async () => slow.settle({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Late reply" }));
    expect(screen.queryByLabelText("Message")).toBeNull();
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it.each(["Later", "Send one follow-up"])("keeps a suggestion editable for %s until explicitly confirmed", async (mode) => {
    pod.canSend = true;
    const waiting = {
      id: "wait", title: "Payment term", status: "pending", sourceAgent: "gmail", revision: 1,
      mailFollowup: { ...finding, waiting_on: "participant", key: "c".repeat(64) },
    };
    const view = mount(services(), null);
    view.rerenderWith(Promise.resolve({ tasks: [owed, waiting] }));
    fireEvent.click(await screen.findByRole("tab", { name: "In Progress" }));
    fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
    const form = await screen.findByRole("dialog", { name: "Next step" });
    fireEvent.click(within(form).getByText(mode));
    const choice = await within(form).findByRole("button", { name: "Ask about the payment term" });
    fireEvent.click(choice);
    expect(choice).toHaveAttribute("aria-pressed", "true");
    expect(within(form).getByLabelText("What would you like to say?")).toHaveValue("Ask about the payment term");
    expect(within(form).getByRole("button", { name: mode === "Later" ? "Schedule draft" : "Review message" })).toBeVisible();
    expect(view.mail.draft).not.toHaveBeenCalled();
    expect(view.mail.sendReply).not.toHaveBeenCalled();
    expect(pod.send).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it.each([false, true])("keeps the tracked participant, tone and instruction with a saved draft = %s", async (saved) => {
    const waiting = {
      id: "task-wait", title: "Waiting on payment terms", status: "pending", sourceAgent: "gmail", revision: 1,
      mailFollowup: {
        ...finding, waiting_on: "participant", key: "c".repeat(64),
        draft: saved ? { to: "morgan@example.test", subject: "Re: Payment terms", body: "Earlier review." } : undefined,
      },
    };
    const view = mount(services(), null);
    view.rerenderWith(Promise.resolve({ tasks: [owed, waiting] }));
    if (saved) {
      fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Waiting on payment terms" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Plan follow-up" }));
    } else {
      fireEvent.click(await screen.findByRole("tab", { name: "In Progress" }));
      fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
    }
    const form = await screen.findByRole("dialog", { name: "Next step" });
    fireEvent.click(within(form).getByRole("button", { name: "Firm" }));
    fireEvent.click(await within(form).findByRole("button", { name: "Ask about the payment term" }));
    expect(view.mail.directions).toHaveBeenLastCalledWith(box, finding.source, waiting.title,
      { purpose: "follow_up", tone: "Firm" }, expect.anything());
    expect(screen.getByRole("group", { name: "Preparing your draft" })).toHaveAttribute("aria-busy", "true");
    expect(await screen.findByLabelText("Message")).toHaveValue("Thirty days works for us.");
    expect(view.mail.draft).toHaveBeenCalledWith(box, finding.source, expect.stringContaining("outstanding item"), expect.anything(),
      expect.objectContaining({ writing: { tone: "Firm", note: "Ask about the payment term", purpose: "follow_up" } }));
    expect(view.mail.sendReply).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("marks an open follow-up done and dismisses from both board cards and the detail view", async () => {
    const waiting = {
      id: "task-wait",
      title: "Waiting on lease",
      status: "pending" as const,
      sourceAgent: "gmail" as const,
      revision: 1,
      mailFollowup: { ...finding, waiting_on: "participant" as const, key: "c".repeat(64) },
    };
    todos.load.mockResolvedValue({
      tasks: [
        { ...owed, status: "done", completedAt: "2026-12-20T00:00:00.000Z" },
        waiting,
      ],
    });
    const view = mount(services(), null);
    view.rerenderWith(Promise.resolve({ tasks: [owed, waiting] }));

    const toDoRegion = await screen.findByRole("region", { name: "To Do" });
    fireEvent.keyDown(within(toDoRegion).getByRole("button", { name: /^Actions for/ }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Mark done" }));

    fireEvent.click(screen.getByRole("tab", { name: "Done" }));
    await waitFor(() => {
      expect(within(screen.getByRole("region", { name: "Done" })).getByText(owed.title)).toBeVisible();
    });
    expect(todos.setStatus).toHaveBeenCalledWith({
      ...session,
      task: owed,
      status: "done",
      isCurrent: expect.any(Function),
    });

    // Open the remaining In Progress item's detail view and Dismiss from inside it.
    todos.load.mockResolvedValue({
      tasks: [{ ...owed, status: "done", completedAt: "2026-12-20T00:00:00.000Z" }],
    });
    fireEvent.click(screen.getByRole("tab", { name: "In Progress" }));
    const inProgressRegion = screen.getByRole("region", { name: "In Progress" });
    fireEvent.click(within(inProgressRegion).getByRole("button", { name: "Plan follow-up" }));
    const dialog = await screen.findByRole("dialog", { name: "Next step" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Dismiss" }));

    await waitFor(() => {
      expect(screen.queryByRole("dialog", { name: "Next step" })).toBeNull();
    });
    expect(todos.remove).toHaveBeenCalledWith({ ...session, task: waiting, isCurrent: expect.any(Function) });
    expect(within(screen.getByRole("region", { name: "In Progress" })).queryByText("Waiting on lease")).toBeNull();
  });
});

it("retains an open card when saving Done fails", async () => {
  todos.setStatus.mockResolvedValueOnce({ success: false });
  const row = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  mount(services(), null).rerenderWith(Promise.resolve({ tasks: [row] }));
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Actions for/ }), { key: "Enter" });
  fireEvent.click(await screen.findByRole("menuitem", { name: "Mark done" }));
  expect(await screen.findByText("This follow-up could not be updated. Try again.")).toBeVisible();
  expect(within(screen.getByRole("region", { name: "To Do" })).getByText(row.title)).toBeVisible();
});

describe("All Mail Follow-ups", () => {
  const other = { account: "acct-b", connection: "conn-b", address: "office@example.test" };
  const grants = [box, other].map((mailbox, index) => ({
    accountId: mailbox.account, credentialId: mailbox.connection, email: mailbox.address,
    accessLevel: "read" as const, connectorId: "gmail" as const, provider: "google" as const, isDefault: !index,
    status: "connected" as const, capabilities: { read: true, manage: false }, ownerName: index ? "Office" : "Personal",
  }));
  // Equal keys deliberately exercise account and grant binding rather than matching by key alone.
  const entries = [box, other].map((mailbox, index) => ({
    id: "task-" + index, title: index ? "Office reply" : "Personal reply", status: "pending", sourceAgent: "gmail", revision: 1,
    mailFollowup: { ...finding, account: mailbox.account, connection: mailbox.connection, source: sid("email" + index) },
  }));
  const stale = { ...entries[1], id: "old", title: "Old grant", mailFollowup: { ...entries[1]!.mailFollowup, connection: "revoked" } };
  function all(rows = entries) {
    const mail = services();
    const saved = Promise.resolve({ tasks: [...rows, stale] });
    const tree = (accounts = grants) => (
      <MailFollowupsScreen mail={mail as never} session={session} account={box.account} connection={box.connection}
        verifiedAddress={box.address} ownerName="Never used" savedTasks={saved as never} allMailAccounts={accounts} />
    );
    const view = render(tree());
    return { mail, revoke: () => view.rerender(tree(grants.slice(0, 1))) };
  }

  it("opens the source grant's draft with its own signer and clears it on revocation", async () => {
    const { mail, revoke } = all();
    await screen.findByText("Office reply");
    expect(screen.getByText("Personal reply")).toBeVisible();
    expect(screen.queryByText("Old grant")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Draft reply" })[1]!);
    const prompt = await screen.findByRole("dialog");
    fireEvent.click(within(prompt).getByRole("button", { name: "Draft reply" }));
    await screen.findByLabelText("Message");
    expect(mail.draft).toHaveBeenCalledWith(other, sid("email1"), expect.any(String), expect.anything(),
      expect.objectContaining({ signer: "Office" }));
    revoke();
    await screen.findByText("Personal reply");
    expect(screen.queryByText("Office reply")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("keeps In Progress selected and plans using the correct sender address", async () => {
    all([entries[0]!, { ...entries[1]!, mailFollowup: { ...entries[1]!.mailFollowup, waiting_on: "participant" } }]);
    fireEvent.click(await screen.findByRole("tab", { name: "In Progress" }));
    fireEvent.click(screen.getByRole("button", { name: "Plan follow-up" }));
    const dialog = await screen.findByRole("dialog", { name: "Next step" });
    expect(within(dialog).getByText(other.address)).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByRole("tab", { name: "In Progress" })).toHaveAttribute("aria-selected", "true");
  });

  it("opens evidence using the exact connection, even when a task key collides", async () => {
    const { mail } = all();
    fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Office reply" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "View conversation" }));
    expect(await screen.findByText("Reference 123")).toBeVisible();
    expect(mail.open).toHaveBeenCalledWith(other, sid("email1"), expect.anything());
  });

  it("binds moves and their write guards to the task's actual grant", async () => {
    const { revoke } = all();
    const move = todos.moveMail.mockReset().mockResolvedValue({ success: true });
    todos.load.mockResolvedValue({ tasks: entries });
    fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Office reply" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to In Progress" }));
    expect(move).toHaveBeenCalledWith(session, entries[1], "In Progress", expect.any(Function));
    const current = move.mock.calls[0]![3];
    expect(current()).toBe(true);
    revoke();
    expect(current()).toBe(false);
  });

  it("requires a mailbox selection before tracking a new conversation", async () => {
    const { mail } = all();
    fireEvent.click(await screen.findByRole("combobox", { name: "Track a conversation" }));
    expect(mail.recent).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("option", { name: other.address }));
    await waitFor(() => expect(mail.recent).toHaveBeenCalledWith(other, expect.anything()));
    expect(screen.getByTestId("track-mailbox")).toHaveTextContent(other.address);
  });
});
