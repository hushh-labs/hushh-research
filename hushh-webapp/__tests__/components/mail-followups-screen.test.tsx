/**
 * Saving a draft writes a Task, and every Task write replaces the saved-Tasks promise the
 * session hands this screen. That refresh must not reset the screen or cancel the save that
 * caused it, and a draft the Overview asked for creates nothing until it is saved.
 */

import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailFollowupsScreen, type MailDraftRequest } from "@/components/gmail/mail-followups-screen";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

const todos = vi.hoisted(() => ({ load: vi.fn(), trackMail: vi.fn(), updateMail: vi.fn() }));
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
const request: MailDraftRequest = { id: "r1", sourceId: sid("morgan"), title: "Choose the payment term", expectation: "Reply to this message: Choose the payment term" };

function services() {
  return {
    draft: vi.fn(async () => ({ to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." })),
    open: vi.fn(async () => ({subject: "Kit received", sender: "Morgan", body: "Reference 123", files: [], body_truncated: false})),
    track: vi.fn(async () => finding),
    recent: vi.fn(async () => ({ items: [] })),
  };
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
    expect(mail.draft).toHaveBeenLastCalledWith(box, request.sourceId, request.expectation, expect.anything());
  });

  it("opens for review and creates no Task until it is saved", async () => {
    const { mail } = mount();
    expect(await screen.findByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(mail.draft).toHaveBeenCalledWith(box, request.sourceId, request.expectation, expect.anything());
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
    expect(todos.updateMail).toHaveBeenCalledWith(session, task, { draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." } });
    expect(screen.queryByRole("heading", { name: "Review draft" })).toBeNull();
  });

  it("offers Send now only where the pod can send, and then stores the draft before scheduling it", async () => {
    pod.canSend = true;
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", revision: 1, mailFollowup: finding };
    const sent = { ...task, revision: 3, mailFollowup: { ...finding, draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." } } };
    // Read after the Task is created, read again once the draft is stored on it, then once it is scheduled.
    todos.load.mockResolvedValueOnce({ tasks: [task] }).mockResolvedValue({ tasks: [sent] });
    mount();
    const button = await screen.findByRole("button", { name: "Send now" });
    const before = Date.now();
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText(/Sending in about 2 minutes/)).toBeVisible());
    // The reviewed text is what is stored, and exactly that text is what is scheduled.
    const draft = { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." };
    expect(todos.trackMail).toHaveBeenCalledTimes(1);
    expect(pod.send).toHaveBeenCalledTimes(1);
    const [boxArg, itemArg, draftArg, due] = pod.send.mock.calls[0]!;
    expect(boxArg).toEqual(box);
    expect((itemArg as MailFollowup).key).toBe(KEY);
    expect(draftArg).toEqual(draft);
    // More than the one minute the pod needs, and not later than a few minutes.
    expect(due as number).toBeGreaterThan(Math.floor(before / 1000) + 60);
    expect(due as number).toBeLessThan(Math.floor(Date.now() / 1000) + 300);
    expect(todos.updateMail).toHaveBeenNthCalledWith(1, session, task, { draft });
    expect(todos.updateMail).toHaveBeenNthCalledWith(2, session, sent, { scheduleId: "schedule-1", watching: true });
    expect(screen.queryByRole("heading", { name: "Review draft" })).toBeNull();
  });

  it("stops saying the reply is on its way once it has been sent", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      pod.canSend = true;
      const now = Math.floor(Date.now() / 1000);
      const draft = { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." };
      const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
      const scheduled = { ...task, revision: 3, mailFollowup: { ...finding, draft, scheduleId: "schedule-1", watching: true } };
      todos.load.mockResolvedValueOnce({ tasks: [task] }).mockResolvedValue({ tasks: [scheduled] });
      pod.tasks = [{ id: "schedule-1", state: "scheduled", next_run_at: now + 90, last_run: null }];
      mount();
      fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
      await waitFor(() => expect(screen.getByText(/Sending in about 2 minutes/)).toBeVisible());
      // The pod sends it; the board asks again and the line goes, the card says where it went.
      pod.tasks = [{ id: "schedule-1", state: "completed", next_run_at: now - 60, last_run: { started_at: now - 60, finished_at: now - 55, sent_source: "ms1.sent" } }];
      await vi.advanceTimersByTimeAsync(9000);
      await waitFor(() => expect(screen.queryByText(/Sending in about 2 minutes/)).toBeNull());
      expect(screen.getByRole("button", { name: "View sent" })).toBeVisible();
    } finally {
      vi.useRealTimers();
    }
  });

  it("tells the surface that opened it that the reply is sending, not that a draft was saved", async () => {
    pod.canSend = true;
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    todos.load.mockResolvedValue({ tasks: [task] });
    const saved = vi.fn();
    render(<MailFollowupsScreen mail={services() as never} session={session} account={box.account} connection={box.connection}
      verifiedAddress={box.address} savedTasks={Promise.resolve({ tasks: [] }) as never} draftRequest={request} onDraftSaved={saved} />);
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(saved).toHaveBeenCalledTimes(1));
    expect(saved).toHaveBeenCalledWith(expect.stringMatching(/^Sending in about 2 minutes/));
  });

  it("does not offer Send now where sending is unavailable", async () => {
    mount();
    await screen.findByRole("heading", { name: "Review draft" });
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save for review" })).toBeVisible();
  });

  it("schedules nothing when the draft cannot be stored", async () => {
    pod.canSend = true;
    todos.trackMail.mockResolvedValue({ success: false });
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The shared task could not be saved.");
    expect(pod.send).not.toHaveBeenCalled();
  });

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
  await screen.findByLabelText("Message");
  expect(mail.draft).toHaveBeenCalledWith(box, received.source, expect.stringContaining("acknowledgement"), expect.anything());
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
    expect(todos.updateMail).toHaveBeenCalledWith(session, open, { draft: { to: "morgan@example.test", subject: "Re: Payment terms", body: "Thirty days works for us." } });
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
    expect(mail.draft).toHaveBeenCalledWith(box, finding.source, "Reply to this message and say: Thirty days works Write a short, polite, complete reply.", expect.anything());
    expect(screen.getByRole("heading", { name: "Review draft" })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Back to Follow-ups/ })).toBeNull();
    expect(screen.getAllByRole("button", { name: "Save for review" })).toHaveLength(1);
  });

  it("drafts a reply, not a request, when the owner adds nothing", async () => {
    const { mail } = await openDraftDialog();
    fireEvent.click(screen.getByRole("button", { name: "Draft reply" }));
    expect(await screen.findByLabelText("Message")).toBeVisible();
    expect(mail.draft).toHaveBeenCalledWith(box, finding.source, "Reply to this message: A payment term", expect.anything());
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

  it("stops the send that did not go through before the new approval replaces it", async () => {
    const row = { id: scheduleId, state: "needs_review", revision: 3, next_run_at: nowSeconds - 60, last_run: { state: "outcome_uncertain", started_at: nowSeconds - 60, finished_at: nowSeconds - 59 } };
    pod.tasks = [row];
    board();
    await waitFor(() => expect(column("To Do")).toHaveTextContent("Send did not go through"));
    fireEvent.click(screen.getByRole("button", { name: "Review draft" }));
    expect(await screen.findByText(/Check your Sent mail before sending again/)).toBeVisible();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/Sending in about 2 minutes/)).toBeVisible());
    expect(pod.control).toHaveBeenCalledWith(row, "cancel", expect.anything());
    expect(pod.send).toHaveBeenCalledTimes(1);
    expect(pod.control.mock.invocationCallOrder[0]).toBeLessThan(pod.send.mock.invocationCallOrder[0]!);
    expect(todos.updateMail).toHaveBeenCalledWith(session, expect.anything(), { scheduleId: "schedule-1", watching: true });
  });

  it("links a send that is already on record for this promise instead of sending a second", async () => {
    pod.canSend = true;
    const task = { id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding };
    todos.load.mockResolvedValue({ tasks: [task] });
    pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_REQUEST_CONFLICT", scheduleId));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    await waitFor(() => expect(screen.getByText(/already on record for this/)).toBeVisible());
    expect(todos.updateMail).toHaveBeenCalledWith(session, expect.anything(), { scheduleId, watching: true });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("tells the owner why the pod would not take a send, in words and never as a code", async () => {
    pod.canSend = true;
    todos.load.mockResolvedValue({ tasks: [{ id: `gmail_mail_thread:${KEY}`, title: finding.title, status: "pending", sourceAgent: "gmail", revision: 1, mailFollowup: finding }] });
    pod.send.mockRejectedValue(new pod.PodScheduleError("SCHEDULE_GMAIL_MANAGE_REQUIRED"));
    mount();
    fireEvent.click(await screen.findByRole("button", { name: "Send now" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Allow One to send from this Gmail account");
    expect(alert.textContent).not.toMatch(/SCHEDULE_|BROWSER_/);
  });

  it("does not offer a second send while the first is waiting", async () => {
    pod.tasks = [{ id: scheduleId, state: "scheduled", next_run_at: nowSeconds + 90, last_run: null }];
    board();
    await waitFor(() => expect(column("In Progress")).toHaveTextContent("Get the signed NDA"));
    expect(screen.queryByRole("button", { name: "Send now" })).toBeNull();
  });
});
