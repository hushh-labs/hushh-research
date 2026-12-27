/**
 * Track a conversation. Opening or searching only reads one mailbox; the one Task is
 * created when the owner confirms, linked to the exact email. A list always belongs to
 * the query that asked for it.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { Toaster } from "sonner";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailTrackDialog, TRACK_SEARCH_DELAY_MS } from "@/components/gmail/mail-track-dialog";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

const todos = vi.hoisted(() => ({ trackMail: vi.fn(), load: vi.fn(), remove: vi.fn() }));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: todos }));

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "acct-a", connection: "conn-a", address: "neha@hushh.ai" };
const session = { userId: "owner", vaultKey: "key", vaultOwnerToken: "token" };
const row = (name: string, subject: string, sender: string) => ({ source: sid(name), subject, sender });
const RECENT = [row("metro", "Payment pending · MetroGo", "MetroGo <receipts@metrogo.example>"), row("priya", "Proposal approved", "Priya Shah <priya@northstar.example>")];
const finding = (over: Partial<MailFollowup> = {}): MailFollowup => ({
  account: box.account, connection: box.connection, source_kind: "mail_thread", key: "a".repeat(64), thread: sid("priya"), source: sid("priya"),
  title: "Get the signed proposal", participant: "Priya Shah", debtor: "priya@northstar.example", waiting_on: "participant",
  fulfilment: "The signed proposal", quote: "I will send the signed proposal.", document: null, promised_wording: null, ...over,
});

function services() {
  return {
    recent: vi.fn(async () => ({ items: RECENT })),
    search: vi.fn(async (_box: unknown, query: string) => ({ items: RECENT.filter((item) => item.subject.toLowerCase().includes(query.toLowerCase())) })),
    track: vi.fn(async () => finding()),
    conversation: vi.fn(async (_box: unknown, source: string) => ({ truncated: false, items: [
      { source: sid("first"), subject: "Proposal", sender: "Neha", to: null, received_at: "2026-11-19T10:00:00Z", body: "Here is the proposal.", body_truncated: false, files: [] },
      { source, subject: "Re: Proposal", sender: "Priya Shah", to: null, received_at: "2026-11-20T10:00:00Z", body: "I will send the signed proposal.", body_truncated: false, files: [] },
    ] })),
  };
}
function mount(mail = services(), extra: Partial<Parameters<typeof MailTrackDialog>[0]> = {}) {
  const handlers = { onClose: vi.fn(), onTracked: vi.fn(), onReply: vi.fn() };
  const view = render(
    <MailTrackDialog open mail={mail as never} box={box} session={session} existing={[]} {...handlers} {...extra} />,
  );
  return { mail, ...handlers, ...view };
}
const pause = (ms: number) => new Promise((resolve) => window.setTimeout(resolve, ms));

beforeEach(() => {
  todos.trackMail.mockReset().mockResolvedValue({ success: true });
  todos.load.mockReset().mockResolvedValue({ tasks: [] });
});
afterEach(cleanup);

describe("opening the picker", () => {
  it("shows the selected mailbox and its recent conversations before anything is typed, and creates nothing", async () => {
    const { mail } = mount();
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByTestId("track-mailbox")).toHaveTextContent("neha@hushh.ai");
    expect(await within(dialog).findByRole("button", { name: /Payment pending · MetroGo/ })).toHaveTextContent("MetroGo <receipts@metrogo.example>");
    expect(mail.recent).toHaveBeenCalledTimes(1);
    expect(mail.search).not.toHaveBeenCalled();
    expect(todos.trackMail).not.toHaveBeenCalled();
  });

  it("has a Track button from the start that does nothing until an email is picked and read", async () => {
    mount();
    expect(screen.getByRole("button", { name: "Track" })).toBeDisabled();
    fireEvent.click(await screen.findByRole("button", { name: /Proposal approved/ }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Track" })).toBeEnabled());
  });

  it("shows a conversation's subject once and still tracks the exact email chosen from it", async () => {
    const mail = services();
    const at = (day: number) => `2026-12-${day}T15:00:00+00:00`;
    mail.recent.mockResolvedValue({ items: [
      { ...row("newest", "Re: Head start", "Bryan"), received_at: at(18), thread_ref: "thread:1" },
      // The same subject in another conversation stays separate.
      { ...row("other", "Re: Head start", "Neha"), received_at: at(17), thread_ref: "thread:2" },
      { ...row("older", "Head start", "Priya"), received_at: at(16), thread_ref: "thread:1" },
    ] });
    mount(mail);
    const list = await screen.findByRole("list");
    expect(within(list).getAllByRole("listitem")).toHaveLength(2);
    expect(within(list).getAllByText("Re: Head start")).toHaveLength(2);
    expect(within(list).getAllByRole("button")).toHaveLength(3);
    const thread = within(list).getByRole("group", { name: "Re: Head start" });
    expect(within(list).getByText("2 emails")).toBeInTheDocument();
    fireEvent.click(within(thread).getByRole("button", { name: /Priya.*16/ }));
    await waitFor(() => expect(mail.track).toHaveBeenCalledWith(box, sid("older"), expect.anything(), expect.anything(), []));
  });
});

describe("searching", () => {
  it("never shows a late answer for an earlier query", async () => {
    const mail = services();
    let finishFirst!: (value: { items: typeof RECENT }) => void;
    mail.search
      .mockImplementationOnce(() => new Promise((resolve) => { finishFirst = resolve; }))
      .mockImplementationOnce(async () => ({ items: [row("later", "Invoice for the second query", "Studio <s@studio.example>")] }));
    mount(mail);
    await screen.findByRole("button", { name: /Proposal approved/ });
    const input = screen.getByPlaceholderText("Person or topic");
    fireEvent.change(input, { target: { value: "pro" } });
    await waitFor(() => expect(mail.search).toHaveBeenCalledTimes(1));
    fireEvent.change(input, { target: { value: "inv" } });
    await waitFor(() => expect(mail.search).toHaveBeenCalledTimes(2));
    expect(await screen.findByRole("button", { name: /Invoice for the second query/ })).toBeVisible();
    finishFirst({ items: [row("early", "Answer for the first query", "Old <o@old.example>")] });
    await pause(TRACK_SEARCH_DELAY_MS / 5);
    expect(screen.queryByRole("button", { name: /Answer for the first query/ })).toBeNull();
    expect(screen.getByRole("button", { name: /Invoice for the second query/ })).toBeVisible();
  });
});

it("says which emails are tracked already", async () => {
  mount(services(), { existing: [{ id: "t", title: "x", status: "pending", mailFollowup: finding() }] as never });
  expect(await screen.findByRole("button", { name: /Proposal approved.*Tracked/ })).toBeVisible();
  expect(screen.getByRole("button", { name: /Payment pending/ })).not.toHaveTextContent("Tracked");
});

describe("confirming", () => {
  /** Choosing an email reads it at once; the owner only confirms. */
  async function toReview(mail = services()) {
    const view = mount(mail);
    fireEvent.click(await screen.findByRole("button", { name: /Proposal approved/ }));
    await screen.findByRole("button", { name: "Track" });
    return view;
  }

  it("reads the chosen email at once and creates one Task linked to it only when the owner confirms", async () => {
    const { mail, onClose, onTracked } = await toReview();
    expect(mail.track).toHaveBeenCalledWith(box, sid("priya"), expect.stringContaining("asks for or promises"), expect.anything(), []);
    expect(todos.trackMail).not.toHaveBeenCalled();
    todos.load.mockResolvedValue({ tasks: [{ id: "task-1" }] });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(todos.trackMail).toHaveBeenCalledTimes(1);
    expect(todos.trackMail).toHaveBeenCalledWith(session, expect.objectContaining({ source: sid("priya"), connection: box.connection }));
    expect(onTracked).toHaveBeenCalledWith({ tasks: [{ id: "task-1" }] });
  });

  it("answers an email of the conversation through the mail window, over the picker", async () => {
    const { mail, onClose, onReply } = await toReview();
    fireEvent.click((await screen.findAllByRole("button", { name: /^Reply/ }))[0]!);
    expect(onReply).toHaveBeenCalledWith(expect.stringMatching(/^ms1\./));
    expect(onClose).not.toHaveBeenCalled();
    expect(mail.track).toHaveBeenCalledTimes(1);
  });

  it("shows the conversation first and keeps it on screen, then who acts next and what One watches for", async () => {
    const mail = services();
    let settle!: (value: MailFollowup) => void;
    mail.track.mockReturnValue(new Promise((resolve) => { settle = resolve; }));
    mount(mail);
    fireEvent.click(await screen.findByRole("button", { name: /Proposal approved/ }));
    const emails = await screen.findByRole("list", { name: "Emails in this conversation" });
    expect(within(emails).getAllByRole("listitem")[1]).toHaveTextContent("The email this came from");
    expect(screen.getByRole("status")).toHaveTextContent("Working out what to watch for");
    settle(finding());
    const facts = await screen.findByRole("region", { name: "This follow-up" });
    expect(emails.compareDocumentPosition(facts) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(screen.getByRole("list", { name: "Emails in this conversation" })).toBe(emails);
    expect(facts).toHaveTextContent("Watching forThe signed proposal");
    expect(facts).toHaveTextContent("Next to actPriya Shah");
    expect(facts).toHaveTextContent("ReminderNone set");
    fireEvent.click(screen.getByRole("button", { name: "Choose another" }));
    expect(await screen.findByPlaceholderText("Person or topic")).toBeVisible();
    expect(screen.queryByRole("list", { name: "Emails in this conversation" })).toBeNull();
  });

  it("offers Undo once it is tracked, and stops tracking when pressed", async () => {
    render(<Toaster />);
    const { onTracked } = await toReview();
    const saved = { id: "task-1", revision: 1, status: "pending", mailFollowup: finding() };
    todos.load.mockResolvedValue({ tasks: [saved] });
    todos.remove.mockResolvedValue({ success: true });
    fireEvent.click(screen.getByRole("button", { name: "Track" }));
    fireEvent.click(await screen.findByRole("button", { name: "Undo" }));
    todos.load.mockResolvedValue({ tasks: [] });
    await waitFor(() => expect(onTracked).toHaveBeenLastCalledWith({ tasks: [] }));
    expect(todos.remove).toHaveBeenCalledWith({ ...session, task: saved, isCurrent: expect.any(Function) });
    // Its closing timer must run while the page still exists.
    await waitFor(() => expect(screen.queryByText(/^Tracking “/)).toBeNull());
  });

  it("asks what the owner is waiting for only when the email alone is not enough, and keeps it for a retry", async () => {
    const mail = services();
    mail.track.mockRejectedValueOnce(new DOMException("Request timed out after 60000ms", "TimeoutError"));
    mount(mail);
    fireEvent.click(await screen.findByRole("button", { name: /Proposal approved/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Try the check again.");
    const input = screen.getByLabelText("What are you waiting for?");
    fireEvent.change(input, { target: { value: "The signed proposal" } });
    const check = screen.getByRole("button", { name: "Check email" });
    fireEvent.click(check);
    await screen.findByRole("button", { name: "Track" });
    expect(mail.track).toHaveBeenLastCalledWith(box, sid("priya"), "The signed proposal", expect.anything(), []);
    expect(todos.trackMail).not.toHaveBeenCalled();
  });

  it("refuses a finding that belongs to another mailbox, and saves nothing", async () => {
    const mail = services();
    mail.track.mockResolvedValue(finding({ account: "acct-b" }));
    const view = mount(mail);
    fireEvent.click(await screen.findByRole("button", { name: /Proposal approved/ }));
    expect(await screen.findByRole("alert")).toHaveTextContent("The mailbox changed");
    expect(screen.queryByRole("button", { name: "Track" })).toBeNull();
    expect(todos.trackMail).not.toHaveBeenCalled();
    view.unmount();
  });
});
