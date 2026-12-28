/**
 * The Follow-ups screen: what each row opens, what it asks the pod for, and what it saves. Every draft
 * opens in the one mail window, which has its own tests.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { toast, Toaster } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailFollowupsScreen } from "@/components/gmail/mail-followups-screen";
import { drawFollowups } from "../utils/followups-page";
import { checkMailFollowup } from "@/components/gmail/mail-followups-session-watch";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import type { MailFollowupsService } from "@/lib/services/mail-followups-service";

const todos = vi.hoisted(() => ({ load: vi.fn(), trackMail: vi.fn(), updateMail: vi.fn(), setStatus: vi.fn(), remove: vi.fn(), moveMail: vi.fn(), setPersonalReminder: vi.fn(), restoreMail: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: todos }));
// Whether the pod can send later, and what it was asked to send.
const pod = vi.hoisted(() => {
  class PodScheduleError extends Error {
    constructor(readonly code: string, readonly scheduleId?: string) { super(code); }
  }
  return { canSend: false, later: false, send: vi.fn(), control: vi.fn(), tasks: [] as unknown[], PodScheduleError };
});
vi.mock("@/lib/services/pod-scheduled-tasks", () => ({
  MAIL_FOLLOWUP_TEMPLATE: "agent_email.send_followup.v1",
  areScheduledTasksAvailable: () => true,
  PodScheduleError: pod.PodScheduleError,
  PodScheduledTasksClient: class {
    status = async () => ({ available: pod.canSend, code: null, templates: pod.canSend ? ["agent_email.send_followup.v1"] : [], tasks: pod.tasks, authorization_limit_at: null, ...(pod.later ? { mail_send_later: true } : {}) });
    sendMailFollowup = (...args: unknown[]) => pod.send(...args);
    control = (...args: unknown[]) => pod.control(...args);
  },
}));
vi.mock("@/components/gmail/mail-followups-session-watch", () => ({ checkMailFollowup: vi.fn(), useSettledMailTasks: () => undefined }));
// The mail window uses the shared service; here it is the same stand-in the screen was given.
const shared = vi.hoisted(() => ({ mail: {} as Record<PropertyKey, unknown> }));
vi.mock("@/lib/services/mail-followups-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-followups-service")>(),
  MailFollowupsService: new Proxy({}, { get: (_, name) => shared.mail[name] }),
}));
vi.mock("@/hooks/use-auth", () => {
  const user = { displayName: "Neha Rao", email: "neha@hushh.ai" };
  return { useAuth: () => ({ userId: "owner", user }) };
});
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "key", vaultOwnerToken: "token" }) }));
const said = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn() }));
vi.mock("@/lib/mail/mail-saved-drafts", async (original) => ({
  ...await original<object>(),
  saveMailDraft: async () => ({ content: "c".repeat(64), names: { draft: sid("draft"), source: sid("saved") } }),
  readSavedDraft: async (_box: unknown, draft: { to: string; subject: string; body: string }) => ({ draft: sid("draft"), source: sid("saved"), to: draft.to, cc: "", bcc: "",
    subject: draft.subject, body: draft.body, attachments: [], formatted: false, read_only: null, reply: true, answers: null }),
}));
vi.mock("@/lib/capacitor/native-feedback", async (original) => {
  const real = await original<typeof import("@/lib/capacitor/native-feedback")>();
  // The notices with Undo are drawn for real, so a test can press it.
  return { ...real, nativeFeedbackToast: Object.assign(said, { noticeText: real.nativeFeedbackToast.noticeText, dismiss: real.nativeFeedbackToast.dismiss }) };
});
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
const email = (source: string, over: object = {}) => ({ source, subject: "Kit received", sender: "Morgan", to: null, received_at: "2026-11-20T10:00:00Z",
  body: "Reference 123", files: [] as string[], body_truncated: false, ...over });
function services() {
  const mail = {
    directions: vi.fn(async () => ["Ask about the payment term", "Confirm the payment term options"]),
    draft: vi.fn<typeof MailFollowupsService.draft>(async () => ({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." })),
    conversation: vi.fn(async (_box: unknown, source: string) => ({ truncated: false, items: [email(source)] })),
    track: vi.fn(async () => finding),
    recent: vi.fn(async () => ({ items: [] })),
    sendReply: vi.fn(async () => ({ proposalId: "gmod_synthetic_proposal_1", source: sid("sentmail") })),
    scheduleReply: vi.fn(async () => ({ actionId: "schedule-1", state: "scheduled" as const, sendAt: "", recipientDisplay: "", subject: "" })),
    settleSend: vi.fn(async () => ({ state: "not_sent" as const })),
    forgetDrafts: vi.fn(),
    attach: vi.fn(async (file: File) => held(file)),
    discardAttachments: vi.fn(async () => undefined),
    blankReply: vi.fn(async () => ({ to: "morgan@example.test", subject: "Re: Payment terms", replyAllCc: [] })),
  };
  shared.mail = mail;
  return mail;
}
let heldCount = 0;
/** What the pod answers when it holds a file: the file named by digest, never its bytes. */
function held(file: File) {
  heldCount += 1;
  return { id: `att_${String(heldCount).padStart(24, "A")}`, name: file.name, mime: file.type || "application/pdf", size: file.size, sha256: String(heldCount).padStart(64, "a") };
}
function mount(mail = services()) {
  const tree = (saved: Promise<{ tasks: unknown[] }>) => (
    <MailFollowupsScreen draw={drawFollowups} mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={saved as never} />
  );
  const view = render(tree(Promise.resolve({ tasks: [] })));
  return { mail, rerenderWith: (saved: Promise<{ tasks: unknown[] }>) => view.rerender(tree(saved)), ...view };
}

beforeEach(() => {
  pod.canSend = false;
  pod.later = false;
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

it("opens a completed text reply directly and drafts against the received message", async () => {
  const { mail, rerenderWith } = mount();
  const received = { source: sid("received-kit"), filename: null };
  const task = { id: KEY, title: finding.title, status: "done", sourceAgent: "gmail", revision: 2, mailFollowup: { ...finding, received } };
  rerenderWith(Promise.resolve({ tasks: [task] }));
  fireEvent.click(await screen.findByRole("button", { name: /^Done/ }));
  fireEvent.keyDown(screen.getByRole("button", { name: /^Actions for/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "View reply" }));
  expect(await screen.findByText("Reference 123")).toBeVisible();
  expect(mail.conversation).toHaveBeenCalledWith(box, received.source, expect.any(AbortSignal), expect.any(Function), expect.any(Function));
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
  const { mail, rerenderWith } = mount();
  mail.conversation.mockResolvedValueOnce({ truncated: false, items: [email("kyc", { subject: "KYC pending", sender: "HDFC Bank",
    body: `Click on the link below to proceed:\n\n${address}\n\nWarm regards,` })] });
  const received = { source: sid("received-kit"), filename: null };
  const task = { id: KEY, title: finding.title, status: "done", sourceAgent: "gmail", revision: 2, mailFollowup: { ...finding, received } };
  rerenderWith(Promise.resolve({ tasks: [task] }));
  fireEvent.click(await screen.findByRole("button", { name: /^Done/ }));
  fireEvent.keyDown(screen.getByRole("button", { name: /^Actions for/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "View reply" }));
  const link = await screen.findByRole("link");
  expect(link).toHaveTextContent("pehchaan-dr.hdfc.bank.in/kycengine/ekyc");
  expect(link).toHaveAttribute("href", new URL(address).href);
  expect(link).toHaveAttribute("target", "_blank");
  expect(link).toHaveAttribute("rel", "noopener noreferrer");
  expect(link.textContent!.length).toBeLessThanOrEqual(40);
  expect(screen.queryByText(new RegExp(tracking.slice(0, 16)))).toBeNull();
});

it("answers any email of an open conversation empty, over it, with no draft asked for", async () => {
  const { mail, rerenderWith } = mount();
  rerenderWith(Promise.resolve({ tasks: [{ id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] }));
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Actions for/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "View conversation" }));
  fireEvent.click(await screen.findByRole("button", { name: "Reply to Morgan" }));
  expect(await screen.findByLabelText("Message")).toHaveValue("");
  await waitFor(() => expect(screen.getByLabelText("To")).toHaveTextContent("morgan@example.test"));
  expect(mail.blankReply).toHaveBeenCalledWith(box, finding.source, expect.anything());
  expect(mail.draft).not.toHaveBeenCalled();
  fireEvent.click(within(screen.getByRole("dialog", { name: "Reply" })).getByRole("button", { name: "Close detail panel" }));
  expect(await screen.findByRole("dialog", { name: "Conversation" })).toBeVisible();
});

describe("when the owner owes the answer", () => {
  const owed = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  async function openDraftDialog() {
    const view = mount();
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
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us."));
    expect(mail.draft).toHaveBeenCalledWith(box, finding.source, "Reply to this message: A payment term", expect.anything(), expect.objectContaining({
      writing: { tone: "Professional", purpose: "reply", note: "Thirty days works" },
      onNotes: expect.any(Function),
    }));
    expect(screen.getByRole("dialog", { name: "Reply" })).toBeVisible();
  });

  it("gives focus back to the row the draft was started from", async () => {
    await openDraftDialog();
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    const window = await screen.findByRole("dialog", { name: "Reply" });
    await waitFor(() => expect(within(window).getByLabelText("Message")).toHaveValue("Thirty days works for us."));
    fireEvent.click(within(window).getByRole("button", { name: "Close detail panel" }));
    fireEvent.click(within(window).getByRole("button", { name: "Discard" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(screen.getByRole("button", { name: "Draft reply" })).toHaveFocus());
  });

  it("deletes a kept draft, and leaves no draft to review on the row", async () => {
    const row = (draft?: object) => ({ ...owed, mailFollowup: { ...finding, draft } });
    const kept = row({ to: "morgan@example.test", subject: "Re: Terms", body: "Thirty days." });
    todos.load.mockResolvedValueOnce({ tasks: [kept] }).mockResolvedValue({ tasks: [row()] });
    todos.updateMail.mockResolvedValue({ success: true });
    mount().rerenderWith(Promise.resolve({ tasks: [kept] }));
    fireEvent.click(await screen.findByRole("button", { name: "Review draft" }));
    fireEvent.click(await screen.findByRole("button", { name: "Delete draft" }));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    fireEvent.click(screen.getByRole("button", { name: "Delete draft" }));
    expect(await screen.findByRole("button", { name: "Draft reply" })).toBeVisible();
    vi.mocked(Date.now).mockRestore();
    expect(todos.updateMail).toHaveBeenCalledWith(session, kept, { draft: undefined });
    expect(screen.queryByRole("button", { name: "Review draft" })).toBeNull();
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
    return render(<MailFollowupsScreen draw={drawFollowups} mail={services() as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [approved] }) as never} />);
  }
  const column = (name: string) => screen.getByRole("region", { name });

  it("shows a send that is waiting for its time as waiting, not as a draft to review", async () => {
    pod.tasks = [{ id: scheduleId, state: "scheduled", next_run_at: nowSeconds + 90, last_run: null }];
    board();
    await waitFor(() => expect(column("In progress")).toHaveTextContent(/Sends /));
    expect(column("In progress")).toHaveTextContent("Get the signed NDA");
    expect(screen.getByRole("button", { name: "View send" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Review draft" })).toBeNull();
  });

  it("shows a send that went out as sent", async () => {
    pod.tasks = [{ id: scheduleId, state: "completed", next_run_at: nowSeconds - 60, last_run: { started_at: nowSeconds - 60, finished_at: nowSeconds - 55, sent_source: "ms1.sent" } }];
    board();
    await waitFor(() => expect(column("In progress")).toHaveTextContent("Waiting on them since"));
    expect(screen.getByRole("button", { name: "View sent" })).toBeVisible();
  });

  it("says a send did not go through, keeps the draft to review, and lets the owner send it again", async () => {
    pod.tasks = [{ id: scheduleId, state: "needs_review", next_run_at: nowSeconds - 60, last_run: { state: "outcome_uncertain", started_at: nowSeconds - 60, finished_at: nowSeconds - 59 } }];
    board();
    await waitFor(() => expect(column("In progress")).toHaveTextContent("Send did not go through"));
    fireEvent.click(screen.getByRole("button", { name: "Review draft" }));
    expect(await screen.findByRole("button", { name: "Confirm and send" })).toBeVisible();
  });

  it("sends now, and never lets the send that did not go through go out behind it", async () => {
    const row = { id: scheduleId, state: "needs_review", revision: 3, next_run_at: nowSeconds - 60, last_run: { state: "outcome_uncertain", started_at: nowSeconds - 60, finished_at: nowSeconds - 59 } };
    pod.tasks = [row];
    const mail = services();
    pod.canSend = true;
    todos.load.mockResolvedValue({ tasks: [approved] });
    render(<MailFollowupsScreen draw={drawFollowups} mail={mail as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [approved] }) as never} />);
    await waitFor(() => expect(column("In progress")).toHaveTextContent("Send did not go through"));
    fireEvent.click(screen.getByRole("button", { name: "Review draft" }));
    expect(await screen.findByText(/Check your Sent mail before sending again/)).toBeVisible();
    // The wait before it goes out has its own tests.
    const later = globalThis.setTimeout;
    const wait = vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => later(run, ms === 30_000 ? 0 : ms)) as typeof setTimeout);
    fireEvent.click(await screen.findByRole("button", { name: "Confirm and send" }));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    wait.mockRestore();
    // The earlier review is cancelled only after Gmail confirmed this send, and nothing is scheduled.
    await waitFor(() => expect(pod.control).toHaveBeenCalledWith(row, "cancel"));
    expect(pod.send).not.toHaveBeenCalled();
    expect(mail.sendReply.mock.invocationCallOrder[0]).toBeLessThan(pod.control.mock.invocationCallOrder[0]!);
  });

  describe("a send the owner schedules for later (unchanged)", () => {
    async function openScheduledReview(mail = services()) {
      pod.canSend = true;
      const open = { ...approved, mailFollowup: { ...approved.mailFollowup, scheduleId: undefined, draft: undefined } };
      todos.load.mockResolvedValue({ tasks: [open] });
      render(<MailFollowupsScreen draw={drawFollowups} mail={mail as never} session={session} account={box.account} connection={box.connection}
        verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [open] }) as never} />);
      fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
      fireEvent.click(await screen.findByRole("radio", { name: /Send one follow-up/ }));
      fireEvent.click(screen.getByRole("button", { name: "Review message" }));
      await screen.findByLabelText("Message");
      return { mail, open };
    }

    it("is still approved and scheduled through the one-time send, not sent at once", async () => {
      const { mail } = await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Schedule send" }));
      await waitFor(() => expect(pod.send).toHaveBeenCalledTimes(1));
      const [, , , due] = pod.send.mock.calls[0]!;
      expect(due as number).toBeGreaterThan(Math.floor(Date.now() / 1000));
      expect(mail.sendReply).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Confirm and send" })).toBeNull();
    });

    it("links a send that is already on record for this promise instead of scheduling a second", async () => {
      pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_REQUEST_CONFLICT", scheduleId));
      await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Schedule send" }));
      await waitFor(() => expect(said).toHaveBeenCalledWith(expect.stringMatching(/already on record for this/)));
      expect(todos.updateMail).toHaveBeenCalledWith(session, expect.anything(), { scheduleId, watching: true });
    });

    it("tells the owner why the pod would not take the schedule, in words and never as a code", async () => {
      pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_GMAIL_MANAGE_REQUIRED"));
      await openScheduledReview();
      fireEvent.click(await screen.findByRole("button", { name: "Schedule send" }));
      const alert = await screen.findByRole("alert");
      expect(alert).toHaveTextContent("Allow One to send from this Gmail account");
      expect(alert.textContent).not.toMatch(/SCHEDULE_|BROWSER_/);
    });
  });

  it("does not offer a second send while the first is waiting", async () => {
    pod.tasks = [{ id: scheduleId, state: "scheduled", next_run_at: nowSeconds + 90, last_run: null }];
    board();
    await waitFor(() => expect(column("In progress")).toHaveTextContent("Get the signed NDA"));
    expect(screen.queryByRole("button", { name: "Confirm and send" })).toBeNull();
  });
});

describe("the mailbox check and the draft for a task run together", () => {
  const owed = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  const check = vi.mocked(checkMailFollowup);
  async function open() {
    const view = mount();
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
    expect(await screen.findByLabelText("Message")).toHaveValue("");

    slow.settle(false);
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us."));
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
    await waitFor(() => expect(said).toHaveBeenCalledWith("Their reply arrived."));
    expect(writerSignal.aborted).toBe(true);
    await waitFor(() => expect(screen.queryByLabelText("Message")).toBeNull());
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
    expect(await screen.findByRole("alert")).toHaveTextContent("One could not write this");
    fireEvent.click(await screen.findByRole("button", { name: "Write it for me" }));
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue(body));
    expect(screen.getByLabelText("Subject")).toHaveValue("Re: Payment terms");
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
    await screen.findByText("Preparing your draft…");
    const writer = mail.draft.mock.calls[0]![3];
    fireEvent.click(screen.getByRole("button", { name: "Close detail panel" }));
    await waitFor(() => expect(writer.aborted).toBe(true));
    await act(async () => slow.settle({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Late reply" }));
    await waitFor(() => expect(screen.queryByLabelText("Message")).toBeNull());
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it.each(["Later", "Send one follow-up"])("keeps a suggestion editable for %s until explicitly confirmed", async (mode) => {
    pod.canSend = true;
    const waiting = {
      id: "wait", title: "Payment term", status: "pending", sourceAgent: "gmail", revision: 1,
      mailFollowup: { ...finding, waiting_on: "participant", key: "c".repeat(64) },
    };
    const view = mount();
    view.rerenderWith(Promise.resolve({ tasks: [owed, waiting] }));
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
    const view = mount();
    view.rerenderWith(Promise.resolve({ tasks: [owed, waiting] }));
    if (saved) {
      fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Waiting on payment terms" }), { key: "Enter" });
      fireEvent.click(await screen.findByRole("menuitem", { name: "Plan follow-up" }));
    } else {
      fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
    }
    const form = await screen.findByRole("dialog", { name: "Next step" });
    fireEvent.click(within(form).getByRole("button", { name: "Firm" }));
    fireEvent.click(await within(form).findByRole("button", { name: "Ask about the payment term" }));
    expect(view.mail.directions).toHaveBeenLastCalledWith(box, finding.source, waiting.title,
      { purpose: "follow_up", tone: "Firm" }, expect.anything());
    await waitFor(() => expect(screen.getByLabelText("Message")).toHaveValue("Thirty days works for us."));
    expect(view.mail.draft).toHaveBeenCalledWith(box, finding.source, expect.stringContaining("outstanding item"), expect.anything(),
      expect.objectContaining({ writing: { tone: "Firm", note: "Ask about the payment term", purpose: "follow_up" } }));
    expect(view.mail.sendReply).not.toHaveBeenCalled();
    expect(todos.updateMail).not.toHaveBeenCalled();
  });

  it("dismisses from the detail view, closing it at once", async () => {
    const waiting = { id: "task-wait", title: "Waiting on lease", status: "pending", sourceAgent: "gmail", revision: 1,
      mailFollowup: { ...finding, waiting_on: "participant", key: "c".repeat(64) } };
    todos.remove.mockReturnValue(new Promise(() => undefined));
    mount().rerenderWith(Promise.resolve({ tasks: [waiting] }));
    fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
    fireEvent.click(within(await screen.findByRole("dialog", { name: "Next step" })).getByRole("button", { name: "Dismiss" }));
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Next step" })).toBeNull());
    expect(todos.remove).toHaveBeenCalledWith({ ...session, task: waiting, isCurrent: expect.any(Function) });
    expect(screen.queryByText("Waiting on lease")).toBeNull();
  });
});

it("shows a follow-up's conversation first, marks the email it came from, then what is being tracked", async () => {
  const mail = services();
  mail.conversation.mockResolvedValue({ truncated: false, items: [
    email(finding.source, { sender: "Morgan Lee", subject: "Payment terms" }),
    email(sid("later"), { sender: "Neha", subject: "Re: Payment terms", received_at: "2026-11-21T10:00:00Z" }),
  ] });
  const row = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding,
    personalReminder: { id: "r", dueAt: new Date(2030, 0, 5, 9).toISOString(), state: "pending" } };
  mount(mail).rerenderWith(Promise.resolve({ tasks: [row] }));
  fireEvent.keyDown(await screen.findByRole("button", { name: /^Actions for/ }), { key: "Enter" });
  fireEvent.click(screen.getByRole("menuitem", { name: "View conversation" }));
  const dialog = await screen.findByRole("dialog", { name: "Conversation" });
  expect(await within(dialog).findByText("2 emails")).toBeVisible();
  const [first, second] = within(within(dialog).getByRole("list", { name: "Emails in this conversation" })).getAllByRole("listitem");
  expect(first).toHaveTextContent("The email this came from");
  expect(second).not.toHaveTextContent("The email this came from");
  const facts = within(dialog).getByRole("region", { name: "This follow-up" });
  expect(facts).toHaveTextContent("Watching for" + "A payment term");
  expect(facts).toHaveTextContent("Next to act" + "You");
  expect(facts).toHaveTextContent(/Reminder.*Jan 5/);
  todos.remove.mockReturnValue(new Promise(() => undefined));
  fireEvent.click(within(dialog).getByRole("button", { name: "Stop tracking" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(todos.remove).toHaveBeenCalledWith({ ...session, task: row, isCurrent: expect.any(Function) });
  expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
});

describe("a change to a follow-up", () => {
  const row = { id: KEY, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
  const region = (name: string) => screen.queryByRole("region", { name });
  const queryIn = (name: string, text: string) => { const found = region(name); return found && within(found).queryByText(text); };
  async function choose(...names: (string | RegExp)[]) {
    render(<Toaster />);
    mount().rerenderWith(Promise.resolve({ tasks: [row] }));
    fireEvent.keyDown(await screen.findByRole("button", { name: /^Actions for/ }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: names[0]! }));
    if (names[1]) fireEvent.click(screen.getByRole("button", { name: names[1] }));
  }
  const cases = [
    { names: ["Mark done"], write: todos.setStatus, says: `Marked done: ${finding.title}` },
    { names: ["Dismiss"], write: todos.remove, says: `Dismissed: ${finding.title}` },
    { names: ["Move to in progress"], write: todos.moveMail, says: `Moved to in progress: ${finding.title}` },
    { names: ["Snooze", /^Tomorrow/], write: todos.setPersonalReminder, says: new RegExp(`^Snoozed until .+: ${finding.title}$`) },
  ];
  beforeEach(() => {
    toast.dismiss();
    for (const { write } of cases) write.mockReset().mockResolvedValue({ success: true });
    todos.restoreMail.mockReset().mockResolvedValue({ success: true });
  });

  it.each(cases)("shows at once, before it is saved, and can be undone: $names", async ({ names, write, says }) => {
    let settle: (value: { success: boolean }) => void = () => undefined;
    write.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    // The reload after the save is lost: what the owner sees must not depend on it.
    todos.load.mockRejectedValue(new Error("offline"));
    await choose(...names);
    expect(queryIn("Needs you", row.title)).toBeNull();
    expect(write).toHaveBeenCalledOnce();
    expect(await screen.findByText(says)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Undo" }));
    // Undo waits for the save it takes back.
    expect(todos.restoreMail).not.toHaveBeenCalled();
    await act(async () => settle({ success: true }));
    await waitFor(() => expect(todos.restoreMail).toHaveBeenCalledWith(session, row, expect.any(Function)));
    await waitFor(() => expect(within(region("Needs you")!).getByText(row.title)).toBeVisible());
  });

  it.each(cases)("goes back when it cannot be saved: $names", async ({ names, write }) => {
    write.mockResolvedValue({ success: false });
    await choose(...names);
    expect(await screen.findByText("This follow-up could not be updated. Try again.")).toBeVisible();
    expect(within(region("Needs you")!).getByText(row.title)).toBeVisible();
    expect(todos.restoreMail).not.toHaveBeenCalled();
  });

  it("says so when Undo cannot be saved, and leaves the change standing", async () => {
    todos.restoreMail.mockResolvedValue({ success: false });
    todos.load.mockResolvedValue({ tasks: [{ ...row, status: "deleted", revision: 2 }] });
    await choose("Dismiss");
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    expect(await screen.findByText("This follow-up could not be updated. Try again.")).toBeVisible();
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(screen.getByText("This follow-up could not be updated. Try again.")).toBeVisible();
    expect(screen.queryByText(row.title)).toBeNull();
  });
});

describe("All Mail Follow-ups", () => {
  const other = { account: "acct-b", connection: "conn-b", address: "office@example.test" };
  const grants = [box, other].map((mailbox, index) => ({
    accountId: mailbox.account, credentialId: mailbox.connection, email: mailbox.address,
    accessLevel: "read" as const, connectorId: "gmail" as const, provider: "google" as const, isDefault: !index,
    status: "connected" as const, capabilities: { read: true, manage: false },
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
      <MailFollowupsScreen draw={drawFollowups} mail={mail as never} session={session} account={box.account} connection={box.connection}
        verifiedAddress={box.address} savedTasks={saved as never} allMailAccounts={accounts} />
    );
    const view = render(tree());
    return { mail, revoke: () => view.rerender(tree(grants.slice(0, 1))) };
  }

  it("opens the source grant's draft, never signed with another mailbox's name, and clears it on revocation", async () => {
    const { mail, revoke } = all();
    await screen.findByText("Office reply");
    expect(screen.getByText("Personal reply")).toBeVisible();
    expect(screen.queryByText("Old grant")).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Draft reply" })[1]!);
    const prompt = await screen.findByRole("dialog");
    fireEvent.click(within(prompt).getByRole("button", { name: "Draft reply" }));
    await screen.findByLabelText("Message");
    expect(mail.draft).toHaveBeenCalledWith(other, sid("email1"), expect.any(String), expect.anything(),
      expect.objectContaining({ signer: undefined }));
    revoke();
    await screen.findByText("Personal reply");
    expect(screen.queryByText("Office reply")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("plans using the correct sender address", async () => {
    all([entries[0]!, { ...entries[1]!, mailFollowup: { ...entries[1]!.mailFollowup, waiting_on: "participant" } }]);
    fireEvent.click(await screen.findByRole("button", { name: "Plan follow-up" }));
    const dialog = await screen.findByRole("dialog", { name: "Next step" });
    expect(within(dialog).getByText(other.address)).toBeVisible();
    fireEvent.keyDown(document, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("opens evidence using the exact connection, even when a task key collides", async () => {
    const { mail } = all();
    fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Office reply" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "View conversation" }));
    expect(await screen.findByText("Reference 123")).toBeVisible();
    expect(mail.conversation).toHaveBeenCalledWith(other, sid("email1"), expect.any(AbortSignal), expect.any(Function), expect.any(Function));
  });

  it("binds moves and their write guards to the task's actual grant", async () => {
    const { revoke } = all();
    const move = todos.moveMail.mockReset().mockResolvedValue({ success: true });
    todos.load.mockResolvedValue({ tasks: entries });
    fireEvent.keyDown(await screen.findByRole("button", { name: "Actions for Office reply" }), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitem", { name: "Move to in progress" }));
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
