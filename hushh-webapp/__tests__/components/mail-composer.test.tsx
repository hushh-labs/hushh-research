/**
 * The one window for a new email, a reply and a Gmail draft. It opens as it was left and asks no model, it sends once and only
 * what is on screen, a lost answer is never called sent, and nothing the owner typed is lost quietly.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailComposer, type MailComposerRequest, type MailReplyCard } from "@/components/gmail/mail-composer";
import { HOLD_MS, onReplySent } from "@/lib/mail/mail-held-sends";
import { DraftRefused, SaveUnconfirmed, type DraftNames, type SavedDraft } from "@/lib/mail/mail-saved-drafts";
import { forgetRecentPeople } from "@/lib/mail/mail-recent-people";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ReplyRefused, SendRefused, SendUnconfirmed } from "@/lib/services/mail-followups-service";

const mail = vi.hoisted(() => ({
  blankReply: vi.fn(), draft: vi.fn(), sendReply: vi.fn(), settleSend: vi.fn(), scheduleReply: vi.fn(),
  recentPeople: vi.fn(), attach: vi.fn(), discardAttachments: vi.fn(async () => {}), forgetDrafts: vi.fn(),
}));
const delivery = vi.hoisted(() => ({ draft: vi.fn() }));
const drafts = vi.hoisted(() => ({ openSavedDraft: vi.fn(), saveMailDraft: vi.fn(), deleteMailDraft: vi.fn(), readSavedDraft: vi.fn() }));
const inbox = vi.hoisted(() => ({ page: vi.fn(async (..._: unknown[]) => ({ items: [] as unknown[] })) }));
const toast = vi.hoisted(() => Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn(), noticeText: vi.fn(), getToasts: vi.fn(() => [{}] as object[]) }));
const pod = vi.hoisted(() => ({ available: undefined as boolean | undefined, later: false, files: false, tasks: [] as { id: string; state: string }[], control: vi.fn(async (..._: unknown[]) => ({})) }));
const phone = vi.hoisted(() => ({ native: false, leave: null as null | (() => void) }));
vi.mock("@capacitor/core", async (original) => {
  const core = await original<typeof import("@capacitor/core")>();
  return { ...core, Capacitor: { ...core.Capacitor, isNativePlatform: () => phone.native } };
});
vi.mock("@capacitor/app", () => ({ App: { addListener: async (event: string, run: () => void) => { if (event === "pause") phone.leave = run; } } }));
vi.mock("@/lib/services/mail-followups-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-followups-service")>(), MailFollowupsService: mail,
}));
vi.mock("@/lib/services/email-delivery-service", () => ({ EmailDeliveryService: delivery }));
vi.mock("@/lib/services/mail-inbox-service", () => ({ MailInboxService: inbox }));
vi.mock("@/lib/mail/mail-saved-drafts", async (original) => ({ ...await original<typeof import("@/lib/mail/mail-saved-drafts")>(), ...drafts }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: toast }));
vi.mock("@/hooks/use-auth", () => {
  const user = { displayName: "Sam Rivera", email: "work@example.test" };
  return { useAuth: () => ({ userId: "owner", user }) };
});
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultKey: "k", vaultOwnerToken: "t" }) }));
vi.mock("@/lib/services/pod-scheduled-tasks", () => ({
  areScheduledTasksAvailable: () => true,
  PodScheduledTasksClient: class { status = async () => ({ available: pod.available ?? pod.later, mail_send_later: pod.later, mail_send_later_files: pod.files, tasks: pod.tasks, templates: [] }); control = pod.control; },
}));

const work = { account: "account-work", connection: "grant-work", address: "work@example.test" };
const home = { account: "account-home", connection: "grant-home", address: "home@example.test" };
const source = `ms1.${"a".repeat(24)}`;
const reply: MailComposerRequest = { kind: "reply", box: work, source, subject: "Venue", to: "ada@example.test" };
const fresh: MailComposerRequest = { kind: "new", box: work };
const names: DraftNames = { draft: `ms1.${"d".repeat(24)}`, source: `ms1.${"e".repeat(24)}` };
const savedAs = { content: "c".repeat(64), names };
const onClose = vi.fn();
const onDrafts = vi.fn();
const show = (request: MailComposerRequest = reply, boxes = [work]) => render(<MailComposer request={request} boxes={boxes} onClose={onClose} onDrafts={onDrafts} />);
const button = (name: string | RegExp) => screen.getByRole("button", { name });
const field = (name: string) => screen.getByLabelText<HTMLInputElement>(name);
const type = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
const ready = () => waitFor(() => expect(button("Confirm and send")).toBeEnabled());
/** The people in To, as chips. */
const goesTo = () => within(screen.getByRole("list", { name: "To recipients" })).getAllByRole("listitem").map((chip) => chip.querySelector(":scope > span:not([data-slot])")!.textContent);
/** Opens the times and takes a ready one. */
const sendLater = async () => {
  fireEvent.click(await screen.findByRole("button", { name: "Send later" }));
  fireEvent.click(await screen.findByRole("button", { name: /^Tomorrow/ }));
  await waitFor(() => expect(button("Schedule send")).toBeVisible());
};
const close = () => fireEvent.click(button("Close detail panel"));
/** The 30 seconds before an email goes out are over at once, unless a test is about them. */
const hold: { waits: boolean; over?: () => void } = { waits: false };
const realTimeout = globalThis.setTimeout;
const realNow = Date.now;
type MailDraft = Parameters<MailReplyCard["keep"]>[0];
const notice = (says: string | RegExp) => waitFor(() => {
  const found = toast.noticeText.mock.calls.findLast(([text]) => (typeof says === "string" ? text === says : says.test(text)));
  expect(found).toBeDefined();
  return found![1] as { action: { label: string; onClick: () => void }; onDismiss?: () => void };
});
const sentDraft = () => mail.sendReply.mock.calls[0]![1].draft;

beforeEach(() => {
  mail.blankReply.mockResolvedValue({ to: "ada@example.test", subject: "Re: Venue", replyAllCc: ["lee@example.test"] });
  mail.sendReply.mockResolvedValue({ proposalId: "gmod_1", source: null });
  // An older agent, unless a test is about a newer one.
  mail.recentPeople.mockResolvedValue(null);
  forgetRecentPeople();
  mail.discardAttachments.mockResolvedValue(undefined);
  pod.available = undefined;
  pod.later = false;
  pod.files = false;
  pod.tasks = [];
  drafts.saveMailDraft.mockResolvedValue(savedAs);
  drafts.readSavedDraft.mockImplementation(async (_box: unknown, draft: MailDraft, names: DraftNames, answering?: string) => ({
    ...kept, ...names, to: draft.to, cc: (draft.cc ?? []).join(", "), bcc: (draft.bcc ?? []).join(", "), subject: draft.subject, body: draft.body,
    attachments: draft.attachments ?? [], reply: Boolean(answering), answers: answering ?? null,
  }));
  hold.waits = false;
  hold.over = undefined;
  vi.spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms?: number) => {
    if (ms !== HOLD_MS) return realTimeout(run, ms);
    hold.over = run;
    return hold.waits ? 0 : realTimeout(run, 0);
  }) as typeof setTimeout);
});
afterEach(() => { cleanup(); for (const mock of [...Object.values(mail), ...Object.values(delivery), ...Object.values(drafts)]) mock.mockReset(); vi.restoreAllMocks(); vi.clearAllMocks(); window.sessionStorage.clear(); });

describe("a reply", () => {
  it("names the sending address for one mailbox only when asked to", () => {
    const page = render(<MailComposer request={{ kind: "new", box: work }} boxes={[work]} onClose={onClose} />);
    expect(screen.queryByLabelText("From")).toBeNull();
    page.unmount();
    render(<MailComposer request={{ kind: "new", box: work }} boxes={[work]} onClose={onClose} showSender />);
    expect(screen.getByLabelText("From")).toHaveTextContent(work.address);
  });

  it("keeps Calendar proposal text on the source thread and sends only on confirmation", async () => {
    const initialBody = "Could we meet on Tue 29 Dec, 11:00–11:30 PM IST instead?";
    show({ ...reply, to: null, initialBody });
    await ready();
    expect(field("Message")).toHaveValue(initialBody);
    expect(mail.sendReply).not.toHaveBeenCalled();
    expect(mail.draft).not.toHaveBeenCalled();
    const send = button("Confirm and send");
    expect(button("Cancel").compareDocumentPosition(send) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    fireEvent.click(send);
    fireEvent.click(send);
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    expect(mail.sendReply.mock.calls[0]![1]).toMatchObject({ source, draft: { body: initialBody, to: "ada@example.test", subject: "Re: Venue" } });
  });

  it("opens with its recipient and subject, an empty message ready to type in, and asks no model", async () => {
    show();
    // The person is a chip as in Cc, without a way to take them off.
    expect(goesTo()).toEqual(["ada@example.test"]);
    expect(screen.queryByRole("button", { name: "Remove ada@example.test from To" })).toBeNull();
    expect(field("Subject")).toHaveValue("Re: Venue");
    expect(field("Subject")).toHaveAttribute("readonly");
    expect(field("Message")).toHaveValue("");
    await waitFor(() => expect(field("Message")).toHaveFocus());
    await ready();
    expect(mail.blankReply).toHaveBeenCalledWith(work, source, expect.any(AbortSignal));
    expect(mail.draft).not.toHaveBeenCalled();
    expect(delivery.draft).not.toHaveBeenCalled();
    expect(screen.queryByLabelText("From")).toBeNull();
  });

  it("says why To and Subject are fixed, and can become a new email that is not tied to the conversation", async () => {
    show();
    await ready();
    type("Message", "The small hall.");
    fireEvent.click(button("Write a new email instead"));
    expect(screen.getByRole("dialog", { name: "New email" })).toBeVisible();
    expect(field("Message")).toHaveValue("The small hall.");
    fireEvent.click(button("Remove ada@example.test from To"));
    type("To", "lee@example.test");
    type("Subject", "Another hall");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalled());
    expect(sentDraft()).toMatchObject({ to: "lee@example.test", subject: "Another hall", delegate: true });
    expect(drafts.saveMailDraft.mock.calls[0]![1]).toMatchObject({ answering: undefined, draft: { to: "lee@example.test" } });
  });

  it("gives focus back to the button that opened it", async () => {
    const page = (request: MailComposerRequest | null) => <><button type="button">Reply to Ada</button><MailComposer request={request} boxes={[work]} onClose={onClose} /></>;
    const view = render(page(null));
    button("Reply to Ada").focus();
    view.rerender(page(reply));
    await waitFor(() => expect(field("Message")).toHaveFocus());
    view.rerender(page(null));
    await waitFor(() => expect(button("Reply to Ada")).toHaveFocus());
  });

  it("goes to whom the email itself says, also when the owner wrote the last message", async () => {
    mail.blankReply.mockResolvedValue({ to: "desk@example.test", subject: "Re: Venue", replyAllCc: [] });
    show({ ...reply, to: "work@example.test" });
    expect(field("To")).toHaveTextContent("Reading the email…");
    await waitFor(() => expect(goesTo()).toEqual(["desk@example.test"]));
  });

  it("keeps what the Inbox showed when an older agent cannot say, and cannot send without a recipient", async () => {
    mail.blankReply.mockRejectedValue(new Error("older pod"));
    show();
    await ready();
    expect(goesTo()).toEqual(["ada@example.test"]);
    cleanup();
    show({ ...reply, to: null });
    expect(await screen.findByRole("button", { name: "Try again" })).toBeVisible();
    expect(button("Confirm and send")).toBeDisabled();
  });

  it("goes to everyone the owner wrote to when it answers their own email, and Reply all adds the rest", async () => {
    mail.blankReply.mockResolvedValue({ to: "desk@example.test", subject: "Re: Venue", cc: ["kay@example.test"], replyAllCc: ["kay@example.test", "lee@example.test"] });
    show({ ...reply, to: work.address });
    await ready();
    expect(goesTo()).toEqual(["desk@example.test"]);
    expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent("kay@example.test");
    const all = screen.getByRole("checkbox", { name: /Reply all/ });
    fireEvent.click(all);
    expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent(/kay@example.test.*lee@example.test/);
    fireEvent.click(all);
    type("Message", "One more thing.");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
    expect(sentDraft()).toMatchObject({ to: "desk@example.test", cc: ["kay@example.test"] });
  });

  it("goes to the owner for a note they wrote to themselves, once the email says so", async () => {
    mail.blankReply.mockResolvedValue({ to: work.address, subject: "Re: Note", replyAllCc: [] });
    show({ ...reply, to: work.address });
    await ready();
    expect(goesTo()).toEqual([work.address]);
  });

  it("says why an email cannot be answered, and does not offer to try again", async () => {
    mail.blankReply.mockRejectedValue(new ReplyRefused("This email is from you. Write a new email instead."));
    show();
    await waitFor(() => expect(field("To")).toHaveTextContent("This email is from you. Write a new email instead."));
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(button("Write it for me")).toBeDisabled();
    expect(button("Confirm and send")).toBeDisabled();
  });

  it("is sent once on a double press, to its own email with the Cc the owner chose", async () => {
    let finish = (_: unknown) => {};
    drafts.saveMailDraft.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const told = vi.fn();
    const stop = onReplySent(told);
    show();
    await ready();
    type("Message", "The small hall.");
    fireEvent.click(button("Cc Bcc"));
    type("Add Cc", "max@example.test");
    fireEvent.keyDown(field("Add Cc"), { key: "Enter" });
    const send = button("Confirm and send");
    fireEvent.click(send);
    fireEvent.click(send);
    fireEvent.click(await screen.findByRole("button", { name: "Sending…" }));
    await act(async () => finish(savedAs));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1);
    expect(mail.sendReply.mock.calls[0]![1]).toMatchObject({ owner: "owner", source });
    expect(sentDraft()).toMatchObject({ to: "ada@example.test", subject: "Re: Venue", body: "The small hall.", cc: ["max@example.test"] });
    // It goes out as the draft it was saved as, in its conversation.
    expect(drafts.saveMailDraft.mock.calls[0]![1]).toMatchObject({ answering: source });
    expect(sentDraft()).toMatchObject({ saved: { draft: kept.draft, source: kept.source } });
    expect(onClose).toHaveBeenCalledTimes(1);
    // The conversation it answers can show it.
    expect(told).toHaveBeenCalledExactlyOnceWith(work, source);
    stop();
  });

  it("says when a message is full, because a longer paste is cut", async () => {
    show();
    await ready();
    type("Message", "a".repeat(11_999));
    expect(screen.queryByText(/This message is full/)).toBeNull();
    type("Message", "a".repeat(12_000));
    expect(screen.getByText("This message is full at 12,000 characters. Anything more is left out.")).toBeVisible();
  });

  it("does not leave out an address that is typed but not finished", async () => {
    show();
    await ready();
    type("Message", "The small hall.");
    fireEvent.click(button("Cc Bcc"));
    type("Add Cc", "max@");
    fireEvent.blur(field("Add Cc"));
    fireEvent.click(button("Confirm and send"));
    expect(await screen.findByText("Finish the Cc or Bcc address, or clear it.")).toBeVisible();
    expect(mail.sendReply).not.toHaveBeenCalled();
    type("Add Cc", "");
    await waitFor(() => expect(screen.queryByText("Finish the Cc or Bcc address, or clear it.")).toBeNull());
  });

  it("says to check Gmail when the answer is lost, keeps the words, and settles before it could send again", async () => {
    mail.sendReply.mockImplementation(async (_box: unknown, { onPrepared }: { onPrepared: (id: string) => void }) => { onPrepared("gmod_1"); throw new SendUnconfirmed("lost"); });
    mail.settleSend.mockResolvedValue({ state: "open" });
    const view = show();
    await ready();
    type("Message", "The small hall.");
    fireEvent.click(button("Confirm and send"));
    const lost = await notice("We could not confirm this email was sent. Check Gmail before you send it again.");
    expect(toast).not.toHaveBeenCalled();
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    act(() => lost.action.onClick());
    await waitFor(() => expect(field("Message")).toHaveValue("The small hall."));
    expect(screen.getByRole("alert")).toHaveTextContent("Check Gmail before you send it again.");
    mail.settleSend.mockResolvedValue({ state: "sent", source: null });
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    // The draft may be on its way out, so it is not written over.
    expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1);
  });

  it("says nothing was sent when it was refused, and can be sent again", async () => {
    mail.sendReply.mockRejectedValueOnce(new SendRefused("Gmail did not accept this email. Review it and try again."));
    const view = show();
    await ready();
    type("Message", "Yes.");
    fireEvent.click(button("Confirm and send"));
    const refused = await notice(/^Gmail did not accept this email\./);
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    act(() => refused.action.onClick());
    await ready();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(2));
    expect(drafts.saveMailDraft.mock.lastCall![1]).toMatchObject({ saved: { draft: kept.draft } });
  });
});

describe("the 30 seconds before an email goes out", () => {
  const onItsWay = async (request: MailComposerRequest = fresh, says = "Sending in 30 seconds. Keep the app open.") => {
    hold.waits = true;
    const view = show(request);
    if (request === fresh) { type("To", "ada@example.test, max@example.test"); type("Subject", "Venue"); }
    else await ready();
    fireEvent.click(button("Cc Bcc"));
    type("Add Bcc", "lee@example.test");
    fireEvent.keyDown(field("Add Bcc"), { key: "Enter" });
    type("Message", "Hi Ada,\n\nThe small hall.");
    fireEvent.click(button("Confirm and send"));
    const waiting = await notice(says);
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    return { view, undo: () => act(() => waiting.action.onClick()) };
  };

  it("keeps the email in Gmail Drafts first, and sends nothing until they are over", async () => {
    await onItsWay();
    expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1);
    expect(mail.sendReply).not.toHaveBeenCalled();
    await act(async () => hold.over!());
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  });

  it("moves the notice off the buttons of a mail window that opens on a wide screen, and back when it closes", async () => {
    vi.stubGlobal("matchMedia", (query: string) => ({ matches: query === "(min-width: 768px)", addEventListener: vi.fn(), removeEventListener: vi.fn() }));
    const { view } = await onItsWay();
    const at = () => (toast.noticeText.mock.lastCall![1] as { position: string }).position;
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    await waitFor(() => expect(at()).toBe("bottom-center"));
    view.rerender(<MailComposer request={fresh} boxes={[work]} onClose={onClose} />);
    await waitFor(() => expect(at()).toBe("top-center"));
    view.unmount();
    expect(at()).toBe("bottom-center");
    await act(async () => hold.over!());
    vi.unstubAllGlobals();
  });

  it("brings back every word, recipient and file on Undo, and that email is not sent", async () => {
    const { view, undo } = await onItsWay();
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    undo();
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall."));
    expect(goesTo()).toEqual(["ada@example.test", "max@example.test"]);
    expect(field("Subject")).toHaveValue("Venue");
    expect(screen.getByText("lee@example.test")).toBeVisible();
    await act(async () => hold.over!());
    expect(mail.sendReply).not.toHaveBeenCalled();
    expect(mail.discardAttachments).not.toHaveBeenCalled();
    // Nothing changed since, so closing asks nothing: the draft is in Gmail.
    close();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("sends at once when the owner leaves the iPhone or Android app, and only once", async () => {
    phone.native = true;
    try {
      await onItsWay(fresh, "Sending in 30 seconds.");
      await waitFor(() => expect(phone.leave).not.toBeNull());
      expect(mail.sendReply).not.toHaveBeenCalled();
      await act(async () => phone.leave!());
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
      await act(async () => hold.over!());
      expect(mail.sendReply).toHaveBeenCalledTimes(1);
    } finally { phone.native = false; }
  });

  it("sends at once when the owner left while the email was made ready, and marks it until it is sent", async () => {
    const mark = globalThis as { mailOnItsWay?: number };
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    phone.native = true;
    let arrive = () => {};
    mail.sendReply.mockImplementationOnce(() => new Promise((done) => { arrive = () => done({ status: "sent" } as never); }));
    try {
      await onItsWay(fresh, "Sending in 30 seconds.");
      await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
      expect(mark.mailOnItsWay).toBeGreaterThan(0);
      await act(async () => arrive());
      await waitFor(() => expect(mark.mailOnItsWay).toBe(0));
    } finally { phone.native = false; hidden.mockRestore(); }
  });

  it("takes the older agent's notice away once that email went out from Drafts", async () => {
    drafts.saveMailDraft.mockResolvedValueOnce({ content: "c".repeat(64), names: null });
    const first = show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "Hi Ada.");
    fireEvent.click(button("Confirm and send"));
    const stayed = await notice(/^Nothing was sent\./);
    // The reason is read to its end, not cut at two lines.
    expect(stayed.classNames).toEqual({ title: "line-clamp-none!" });
    expect(toast.dismiss).not.toHaveBeenCalledWith("mail-older-agent");
    first.unmount();

    // Another draft that goes out says nothing about that email.
    drafts.openSavedDraft.mockResolvedValue(kept);
    const other = show({ kind: "draft", box: work, source, subject: "Venue" });
    await screen.findByText("plan.pdf");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(toast.dismiss).not.toHaveBeenCalledWith("mail-older-agent");
    other.unmount();

    // Nor does the same email from another mailbox.
    toast.mockClear();
    drafts.openSavedDraft.mockResolvedValue({ ...kept, body: "Hi Ada.\n" });
    const otherBox = show({ kind: "draft", box: home, source, subject: "Venue" });
    await screen.findByText("plan.pdf");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(toast.dismiss).not.toHaveBeenCalledWith("mail-older-agent");
    otherBox.unmount();
    // The first email's notice would answer the wait below before this one is held.
    toast.noticeText.mockClear();

    hold.waits = true;
    show({ kind: "draft", box: work, source, subject: "Venue" });
    await screen.findByText("plan.pdf");
    fireEvent.click(button("Confirm and send"));
    await notice("Sending in 30 seconds. Keep the app open.");
    expect(toast.dismiss).not.toHaveBeenCalledWith("mail-older-agent");
    await act(async () => hold.over!());
    await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith("mail-older-agent"));
  });

  it("asks before the page closes while an email waits, and not after", async () => {
    const leave = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const { view } = await onItsWay();
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    expect(leave()).toBe(true);
    await act(async () => hold.over!());
    await waitFor(() => expect(leave()).toBe(false));
  });

  it("says that an email was not sent when the app was closed first, once and only to its owner", async () => {
    window.localStorage.setItem("mail_waiting_send:old", JSON.stringify({ owner: "owner", due: Date.now() - 120_000 }));
    window.localStorage.setItem("mail_waiting_send:other", JSON.stringify({ owner: "someone", due: Date.now() - 120_000 }));
    window.localStorage.setItem("mail_waiting_send:live", JSON.stringify({ owner: "owner", due: Date.now() + 10_000 }));
    const { unmount } = render(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    const told = await notice("An email was not sent, because the app was closed first. It is in your Gmail Drafts.");
    told.onDismiss?.();
    unmount();
    expect(Object.keys(window.localStorage).filter((key) => key.startsWith("mail_waiting_send:")).sort()).toEqual(["mail_waiting_send:live", "mail_waiting_send:other"]);
    window.localStorage.clear();
  });

  it("takes the closed app's notice away only for the draft it is about", async () => {
    window.localStorage.setItem("mail_waiting_send:old", JSON.stringify({ owner: "owner", due: Date.now() - 120_000, draft: names.draft }));
    const { unmount } = render(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    await notice(/^An email was not sent, because the app was closed first/);
    unmount();
    const sendFromDrafts = async (draft: string) => {
      toast.mockClear();
      drafts.openSavedDraft.mockResolvedValue({ ...kept, draft });
      drafts.saveMailDraft.mockResolvedValue({ ...savedAs, names: { ...names, draft } });
      drafts.readSavedDraft.mockResolvedValue({ ...kept, ...names, draft });
      show({ kind: "draft", box: work, source, subject: "Venue" });
      await screen.findByText("plan.pdf");
      fireEvent.click(button("Confirm and send"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
      cleanup();
    };
    await sendFromDrafts(`ms1.${"z".repeat(24)}`);
    expect(toast.dismiss).not.toHaveBeenCalledWith("mail-unsent");
    await sendFromDrafts(names.draft);
    await waitFor(() => expect(toast.dismiss).toHaveBeenCalledWith("mail-unsent"));
    window.localStorage.clear();
  });

  it("leaves no mark behind once an email is sent", async () => {
    await onItsWay();
    expect(Object.keys(window.localStorage).some((key) => key.startsWith("mail_waiting_send:"))).toBe(true);
    await act(async () => hold.over!());
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(Object.keys(window.localStorage).some((key) => key.startsWith("mail_waiting_send:"))).toBe(false);
  });

  it("shows Undo again when another notice took its place", async () => {
    await onItsWay();
    toast.noticeText.mockClear();
    toast.getToasts.mockReturnValue([]);
    await waitFor(() => expect(toast.noticeText).toHaveBeenCalledWith(expect.stringMatching(/^Sending in \d+ seconds/), expect.anything()), { timeout: 3000 });
    toast.getToasts.mockReturnValue([{}]);
    await act(async () => hold.over!());
  });

  it("says that Undo worked when another email is open", async () => {
    const { view, undo } = await onItsWay();
    view.rerender(<MailComposer request={{ ...reply }} boxes={[work]} onClose={onClose} />);
    undo();
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Not sent. That email opens when you close this one."));
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall."));
    close();
  });

  it("keeps the files of an email that is taken back", async () => {
    hold.waits = true;
    drafts.openSavedDraft.mockResolvedValue(kept);
    const view = show({ kind: "draft", box: work, source, subject: "Venue" });
    await screen.findByText("plan.pdf");
    fireEvent.click(button("Confirm and send"));
    const waiting = await notice("Sending in 30 seconds. Keep the app open.");
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    act(() => waiting.action.onClick());
    expect(await screen.findByText("plan.pdf")).toBeVisible();
    expect(mail.discardAttachments).not.toHaveBeenCalled();
    close();
  });

  it("sends once when the owner moved to another screen, and Undo opens in the window there", async () => {
    const { view, undo } = await onItsWay(reply);
    view.unmount();
    undo();
    render(<MailComposer request={null} boxes={[home]} onClose={onClose} />);
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall."));
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(drafts.saveMailDraft).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(toast.noticeText).toHaveBeenCalledTimes(2));
    cleanup();
    await act(async () => hold.over!());
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
    expect(mail.sendReply.mock.calls[0]![0]).toEqual(work);
  });

  it("does not send once the vault is locked, and says where the email is", async () => {
    await onItsWay();
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    expect(toast).not.toHaveBeenCalled();
    act(() => advanceVaultSessionEpoch());
    expect(toast).toHaveBeenCalledWith("Your email was not sent. It is in your Gmail Drafts.");
    await act(async () => hold.over!());
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("does not send long after the wait, when the device was asleep", async () => {
    await onItsWay();
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
    await act(async () => hold.over!());
    await notice("Your email was not sent while the app was asleep. It is in your Gmail Drafts.");
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("sends nothing when the email could not be kept as a draft, and a retry is about that same draft", async () => {
    drafts.readSavedDraft.mockResolvedValueOnce(null);
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "The small hall.");
    fireEvent.click(button("Confirm and send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was sent.");
    expect(onClose).not.toHaveBeenCalled();
    await ready();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(drafts.saveMailDraft.mock.lastCall![1]).toMatchObject({ saved: names, tried: ["c".repeat(64)] });
    expect(drafts.readSavedDraft.mock.lastCall![2]).toEqual(names);
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  });

  it("does not reuse that draft once the email is sent from another mailbox", async () => {
    drafts.readSavedDraft.mockResolvedValueOnce(null);
    show(fresh, [work, home]);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "The small hall.");
    fireEvent.click(button("Confirm and send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Nothing was sent.");
    await ready();
    fireEvent.keyDown(button(`From ${work.address}`), { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: home.address }));
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(drafts.saveMailDraft.mock.calls.map(([from, { saved }]) => [from.account, saved])).toEqual([[work.account, null], [home.account, null]]);
  });

  it("leaves the email in Drafts when an older agent does not say which draft it made", async () => {
    drafts.saveMailDraft.mockResolvedValue({ content: "c".repeat(64), names: null });
    show();
    await ready();
    type("Message", "The small hall.");
    fireEvent.click(button("Confirm and send"));
    await notice(/^Nothing was sent\. Your private agent needs an update\. Send it from Drafts instead\.$/);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1);
    expect(drafts.readSavedDraft).not.toHaveBeenCalled();
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  describe("two at once", () => {
    const other: MailComposerRequest = { ...reply, source: `ms1.${"b".repeat(24)}` } as MailComposerRequest;
    const overs: (() => void | Promise<void>)[] = [];
    const both = async () => {
      overs.length = 0;
      for (const [index, request] of [reply, other].entries()) {
        const letter = "gh"[index]!;
        drafts.saveMailDraft.mockResolvedValueOnce({ content: "c".repeat(64), names: { draft: `ms1.${letter.repeat(24)}`, source: `ms1.${letter.repeat(25)}` } });
        const { view } = await onItsWay(request, index ? "Sending 2 emails. Keep the app open." : undefined);
        overs.push(hold.over!);
        onClose.mockClear();
        view.unmount();
      }
      return toast.noticeText.mock.lastCall![1] as { id: string; action: { label: string; onClick: () => void } };
    };

    it("sends each reply from its own draft, though the words are the same", async () => {
      const waiting = await both();
      expect(new Set(toast.noticeText.mock.calls.map(([, options]) => options.id))).toEqual(new Set([waiting.id]));
      await act(async () => {
        const first = overs[0]!();
        expect(toast.noticeText.mock.lastCall![0]).toMatch(/^Sending in \d+ seconds/);
        await Promise.all([first, overs[1]!()]);
      });
      // Independent review hashes can finish in either order. Keep each source bound to its draft.
      const pairs = mail.sendReply.mock.calls.map(([, sent]) => [sent.source, sent.draft.saved.draft]);
      expect(pairs).toHaveLength(2);
      expect(pairs).toContainEqual([source, `ms1.${"g".repeat(24)}`]);
      expect(pairs).toContainEqual([other.kind === "reply" && other.source, `ms1.${"h".repeat(24)}`]);
    });

    it("takes back every email that waits, and opens them one after the other", async () => {
      const waiting = await both();
      expect(waiting.action.label).toBe("Undo all");
      act(() => waiting.action.onClick());
      await act(async () => { for (const over of overs) over(); });
      expect(mail.sendReply).not.toHaveBeenCalled();
      render(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
      for (let index = 0; index < 2; index += 1) {
        await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall."));
        close();
      }
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });

    it("does not let the notice of a failed email cover the Undo of the next", async () => {
      await both();
      mail.sendReply.mockRejectedValueOnce(new SendRefused("Review the email again. Nothing was sent."));
      await act(async () => overs[0]!());
      expect(mail.sendReply).toHaveBeenCalledTimes(1);
      expect(toast.noticeText.mock.lastCall![0]).toMatch(/^Sending in \d+ seconds/);
      await act(async () => overs[1]!());
      await notice("Review the email again. Nothing was sent.");
    });

    it("sends neither once the vault is locked, and leaves no mark of them", async () => {
      await both();
      act(() => advanceVaultSessionEpoch());
      await act(async () => { for (const over of overs) over(); });
      expect(mail.sendReply).not.toHaveBeenCalled();
      expect(toast.mock.calls).toEqual([["Your email was not sent. It is in your Gmail Drafts."], ["Your email was not sent. It is in your Gmail Drafts."]]);
      expect(Object.keys({ ...window.localStorage, ...window.sessionStorage }).filter((key) => /^mail_(waiting|held)_send:/.test(key))).toEqual([]);
    });

    it("sends neither when the device slept through the wait", async () => {
      await both();
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 10 * 60_000);
      await act(async () => { for (const over of overs) over(); });
      await notice("Your email was not sent while the app was asleep. It is in your Gmail Drafts.");
      expect(mail.sendReply).not.toHaveBeenCalled();
    });
  });

  it("does not let a second reply to the same email out behind the first", async () => {
    const { view, undo } = await onItsWay(reply);
    view.unmount();
    show();
    await ready();
    type("Message", "Again.");
    fireEvent.click(button("Confirm and send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("This email is already waiting to go out.");
    cleanup();
    undo();
    act(() => advanceVaultSessionEpoch());
  });
});

describe("what is asked before an email goes out", () => {
  const written = (body: string, to = "ada@example.test") => { show(fresh); type("To", to); type("Subject", "Venue"); type("Message", body); fireEvent.click(button("Confirm and send")); };

  it("asks when the greeting names someone the email does not go to", async () => {
    written("Hi Jordan,\n\nThe small hall.");
    expect(screen.getByRole("alert")).toHaveTextContent("The greeting names Jordan, who is not in To or Cc. Send it anyway?");
    expect(field("Message")).toHaveValue("Hi Jordan,\n\nThe small hall.");
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
  });

  it("asks when the message mentions a file and there is none", () => {
    written("Please see attached.");
    expect(screen.getByRole("alert")).toHaveTextContent("Your message mentions an attachment, but no file is attached.");
    expect(screen.queryByRole("button", { name: "Confirm and send" })).toBeNull();
    expect(button("Attach file")).toBeEnabled();
    expect(button("Send without file")).toBeEnabled();
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
  });

  it("sends without the file, or goes back to Send once there is one", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    written("Please see attached.");
    fireEvent.click(button("Send without file"));
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
    clock.mockReturnValue(1_002_000);
    const open = vi.spyOn(screen.getByTestId("attach-input"), "click");
    fireEvent.click(button("Attach file"));
    expect(open).toHaveBeenCalledTimes(1);
    mail.attach.mockResolvedValue({ id: "a1", name: "plan.pdf", mime: "application/pdf", size: 3, sha256: "f".repeat(64) });
    fireEvent.change(screen.getByTestId("attach-input"), { target: { files: [new File(["abc"], "plan.pdf", { type: "application/pdf" })] } });
    await ready();
    expect(screen.queryByRole("button", { name: "Send without file" })).toBeNull();
    clock.mockRestore();
  });

  it("asks the same for Send later, and keeps the time until a file is really added", async () => {
    pod.later = true;
    mail.scheduleReply.mockResolvedValue({});
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "Please see attached.");
    await sendLater();
    const clock = vi.spyOn(Date, "now");
    fireEvent.click(button("Schedule send"));
    clock.mockReturnValue(realNow() + 2_000);
    fireEvent.click(button("Attach file"));
    expect(field("Send at").value).not.toBe("");
    mail.attach.mockResolvedValue({ id: "a1", name: "plan.pdf", mime: "application/pdf", size: 3, sha256: "f".repeat(64) });
    fireEvent.change(screen.getByTestId("attach-input"), { target: { files: [new File(["abc"], "plan.pdf", { type: "application/pdf" })] } });
    await ready();
    expect(screen.queryByLabelText("Send at")).toBeNull();
    expect(screen.getByText(/^Not scheduled any more/)).toBeVisible();
    fireEvent.click(button("Remove plan.pdf"));
    await sendLater();
    fireEvent.click(button("Schedule send"));
    clock.mockReturnValue(realNow() + 4_000);
    fireEvent.click(button("Send without file"));
    clock.mockRestore();
    await waitFor(() => expect(mail.scheduleReply).toHaveBeenCalledTimes(1));
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("asks once when the file is another kind of document than the subject names", async () => {
    mail.attach.mockResolvedValue({ id: "a1", name: "Jane_Resume.pdf", mime: "application/pdf", size: 3, sha256: "f".repeat(64) });
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Invoice for December");
    type("Message", "Here it is.");
    fireEvent.change(screen.getByTestId("attach-input"), { target: { files: [new File(["abc"], "Jane_Resume.pdf", { type: "application/pdf" })] } });
    await screen.findByTestId("attachment-row");
    fireEvent.click(button("Confirm and send"));
    expect(screen.getByRole("alert")).toHaveTextContent("The subject is about an invoice, but the file looks like a resume. Send it anyway?");
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
  });

  it("drops a question about a person once their own field answers it, and keeps the others", async () => {
    const lee = "¿Cuál es la dirección de Lee?";
    const sam = "Email address for Sam";
    const other = "Should the bcc list be mentioned?";
    delivery.draft.mockResolvedValue({
      to: "", cc: "", bcc: "", subject: "Hall", body: "Is it free?", missingDetails: [other, lee, sam],
      missingPeople: [{ field: "to", name: "Lee", question: lee }, { field: "bcc", name: "Sam", question: sam }],
    });
    show(fresh);
    fireEvent.click(button("Write it for me"));
    type("What should this email say?", "Ask if the hall is free");
    fireEvent.click(button("Write it"));
    expect(await screen.findByText(lee)).toBeVisible();
    type("To", "ada@example.test");
    type("Subject", "The hall on Friday");
    expect(screen.queryByText(lee)).toBeNull();
    expect(screen.getByText("Check To. It may not have Lee’s address.")).toBeVisible();
    type("To", "ada@example.test, lee@example.test");
    expect(screen.queryByText(lee)).toBeNull();
    expect(screen.queryByText(/It may not have Lee/)).toBeNull();
    expect(screen.getByText(sam)).toBeVisible();
    fireEvent.click(button("Cc Bcc"));
    type("Add Bcc", "sam@example.test");
    fireEvent.keyDown(field("Add Bcc"), { key: "Enter" });
    await waitFor(() => expect(screen.queryByText(sam)).toBeNull());
    expect(screen.getByText(other)).toBeVisible();
  });

  it("keeps every question of an older agent, which does not say what each one asks for", async () => {
    delivery.draft.mockResolvedValue({ to: "", cc: "", bcc: "", subject: "Hall", body: "Is it free?", missingDetails: ["Who should be in Bcc?"] });
    show(fresh);
    fireEvent.click(button("Write it for me"));
    type("What should this email say?", "Ask if the hall is free");
    fireEvent.click(button("Write it"));
    await screen.findByText("Who should be in Bcc?");
    type("To", "lee@example.test");
    expect(screen.getByText("Who should be in Bcc?")).toBeVisible();
  });

  it("does not offer to send later before there is someone to send it to", async () => {
    pod.later = true;
    show(fresh);
    expect(await screen.findByRole("button", { name: "Send later" })).toBeDisabled();
    type("To", "ada@");
    expect(button("Send later")).toBeDisabled();
    type("To", "ada@example.test");
    expect(button("Send later")).toBeEnabled();
  });

  it("says why Send later is not there for an email with files", async () => {
    pod.later = true;
    drafts.openSavedDraft.mockResolvedValue(kept);
    show({ kind: "reply", box: work, source, subject: "Venue", to: "ada@example.test" });
    await screen.findByRole("button", { name: "Send later" });
    expect(screen.queryByText("Your private agent needs an update to schedule an email with files.")).toBeNull();
    mail.attach.mockResolvedValue(kept.attachments[0]);
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["plan"], "plan.pdf", { type: "application/pdf" })] } });
    expect(await screen.findByText("Your private agent needs an update to schedule an email with files.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Send later" })).toBeNull();
  });

  it("says nothing about files when the agent can keep them", async () => {
    pod.later = pod.files = true;
    show({ kind: "reply", box: work, source, subject: "Venue", to: "ada@example.test" });
    mail.attach.mockResolvedValue(kept.attachments[0]);
    await screen.findByRole("button", { name: "Send later" });
    fireEvent.change(document.querySelector('input[type="file"]')!, { target: { files: [new File(["plan"], "plan.pdf", { type: "application/pdf" })] } });
    await screen.findByText("plan.pdf");
    expect(button("Send later")).toBeInTheDocument();
    expect(screen.queryByText("Your private agent needs an update to schedule an email with files.")).toBeNull();
  });

  it("offers ready times, and names the time zone they are in", async () => {
    pod.later = true;
    show(fresh);
    type("To", "ada@example.test");
    fireEvent.click(await screen.findByRole("button", { name: "Send later" }));
    const times = await screen.findByRole("dialog", { name: "Send later" });
    const zone = new Intl.DateTimeFormat(undefined, { timeZoneName: "long" }).formatToParts(new Date()).find(({ type: part }) => part === "timeZoneName")!.value;
    expect(times).toHaveTextContent(`Times are in ${zone}.`);
    expect(within(times).getByRole("button", { name: "Choose date and time" })).toBeVisible();
    fireEvent.click(within(times).getByRole("button", { name: /^Tomorrow/ }));
    const tomorrow = new Date();
    tomorrow.setDate(tomorrow.getDate() + 1);
    expect(new Date((await screen.findByLabelText<HTMLInputElement>("Send at")).value).toDateString()).toBe(tomorrow.toDateString());
    // On a phone, focus in the time field opens the phone's own picker.
    await waitFor(() => expect(field("Send at").parentElement).toHaveFocus());
  });

  it("says why a time that has passed cannot be used", async () => {
    pod.later = true;
    show(fresh);
    type("To", "ada@example.test");
    await sendLater();
    type("Send at", "2020-01-05T09:30");
    expect(screen.getByText("That time has passed. Choose a later time.")).toBeVisible();
  });

  it("never shows a scheduler code, and can be scheduled again", async () => {
    pod.later = true;
    mail.scheduleReply.mockRejectedValueOnce(new Error("SCHEDULE_OWNER_CHANGED")).mockResolvedValueOnce({});
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "Shall we meet?");
    await sendLater();
    fireEvent.click(button("Schedule send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your sign-in was refreshed, so this was not scheduled. Try again.");
    await waitFor(() => expect(button("Schedule send")).toBeEnabled());
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
  });

  it("shows a wrong Cc and a wrong Bcc each under its own field", () => {
    show(fresh);
    fireEvent.click(button("Cc Bcc"));
    for (const [name, value] of [["Add Cc", "max@"], ["Add Bcc", "lee@"]] as const) { type(name, value); fireEvent.blur(field(name)); }
    expect(field("Add Cc")).toHaveAccessibleDescription("“max@” is not an email address.");
    expect(field("Add Bcc")).toHaveAccessibleDescription("“lee@” is not an email address.");
  });
});

describe("finding a person by name", () => {
  const mailFrom = (name: string, address: string) => ({ sender: name, sender_address: address });
  const alexes = [mailFrom("Alex Example", "alex.example@example.com"), mailFrom("Alex Example", "alex@other.example"), mailFrom("Sam Rivera", "sam@example.com")];
  const twins = async (box = "To") => {
    inbox.page.mockResolvedValue({ items: alexes });
    show(fresh);
    await waitFor(() => expect(field("To")).toHaveFocus());
    if (box !== "To") fireEvent.click(button("Cc Bcc"));
    type(box, "alex");
    return within(await screen.findByRole("listbox", { name: "People" })).getAllByRole("option");
  };

  it("asks which one when two people share a name, and never chooses for the owner", async () => {
    const options = await twins();
    expect(options.map((option) => option.getAttribute("aria-label"))).toEqual(["Alex Example, alex.example@example.com", "Alex Example, alex@other.example"]);
    expect(screen.getByText("More than one person has this name. Check the address.")).toBeVisible();
    fireEvent.keyDown(field("To"), { key: "Enter" });
    expect(field("To")).toHaveAccessibleDescription("Choose a person from the list, or type the full email address.");
    expect(button("Confirm and send")).toBeDisabled();
    fireEvent.keyDown(field("To"), { key: "ArrowDown" });
    fireEvent.keyDown(field("To"), { key: "ArrowDown" });
    fireEvent.keyDown(field("To"), { key: "Enter" });
    expect(goesTo()).toEqual(["Alex Example alex@other.example"]);
    expect(field("To")).toHaveValue("");
    fireEvent.click(button("Remove alex@other.example from To"));
    expect(screen.queryByRole("list", { name: "To recipients" })).toBeNull();
  });

  it("leaves out addresses no one reads", async () => {
    inbox.page.mockResolvedValue({ items: [mailFrom("Alex Example", "no-reply@example.com"), ...alexes] });
    show(fresh);
    type("To", "alex");
    const list = within(await screen.findByRole("listbox", { name: "People" }));
    expect(list.getAllByRole("option").map((option) => option.getAttribute("aria-label"))).toEqual(["Alex Example, alex.example@example.com", "Alex Example, alex@other.example"]);
  });

  it.each(["Add Cc", "Add Bcc"])("works the same in %s", async (box) => {
    const options = await twins(box);
    fireEvent.click(options[0]!);
    expect(screen.getByRole("list", { name: `${box.slice(4)} recipients` })).toHaveTextContent("alex.example@example.com");
  });

  it("finds someone lately written to from half a name, and reads them once until Mail locks", async () => {
    mail.recentPeople.mockResolvedValue([{ name: "Priyanka Example", address: "priyanka@example.com" }]);
    for (const [reads, after] of [[1, "renewal"], [1, "lock"], [2, "lock"]] as const) {
      const { unmount } = show(fresh);
      type("To", "priy");
      expect(await screen.findByRole("option", { name: "Priyanka Example, priyanka@example.com" })).toBeVisible();
      expect(mail.recentPeople).toHaveBeenCalledTimes(reads);
      // The newest mail is not read as well.
      expect(inbox.page.mock.calls.every(([, input]) => (input as { filters?: object }).filters)).toBe(true);
      unmount();
      advanceVaultSessionEpoch({ renewal: after === "renewal" });
    }
  });

  it("closes the list on Escape, and not the email", async () => {
    await twins();
    fireEvent.keyDown(field("To"), { key: "Escape" });
    expect(screen.queryByRole("listbox")).toBeNull();
    expect(screen.queryByRole("group", { name: "Close this email" })).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("reads no mail for an address, or before anything is typed", async () => {
    show(fresh);
    type("To", "ada@example.test");
    await new Promise((done) => realTimeout(done, 300));
    expect(inbox.page).not.toHaveBeenCalled();
  });
});

describe("Write it for me", () => {
  it("reads the email, puts the draft in the message, and Undo brings back what was typed", async () => {
    mail.draft.mockResolvedValue({ to: "ada@example.test", subject: "Re: Venue", body: "Hi Ada,\n\nThe small hall works." });
    show();
    await ready();
    type("Message", "my own words");
    fireEvent.click(button("Write it for me"));
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall works."));
    expect(mail.draft).toHaveBeenCalledWith(work, source, "Reply to this message: Venue", expect.any(AbortSignal), expect.objectContaining({ direct: true, fresh: true, signer: "Sam Rivera" }));
    await waitFor(() => expect(field("Message")).not.toHaveAttribute("readonly"));
    expect(screen.getByText("One wrote this message. Undo brings back your own words.")).toBeVisible();
    fireEvent.click(button("Undo"));
    expect(field("Message")).toHaveValue("my own words");
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("goes back to the owner's words after it was written twice", async () => {
    mail.draft.mockResolvedValueOnce({ to: "ada@example.test", subject: "", body: "First" }).mockResolvedValueOnce({ to: "ada@example.test", subject: "", body: "Second" });
    show();
    await ready();
    type("Message", "mine");
    for (const body of ["First", "Second"]) {
      fireEvent.click(button("Write it for me"));
      await waitFor(() => expect(field("Message")).toHaveValue(body));
      await waitFor(() => expect(button("Write it for me")).toBeEnabled());
    }
    fireEvent.click(button("Undo"));
    expect(field("Message")).toHaveValue("mine");
  });

  it.each([
    ["a draft for someone else", { to: "lee@example.test", subject: "", body: "Hi Lee", delegate: true }],
    ["another recipient", { to: "lee@example.test", subject: "", body: "Hi Lee" }],
  ])("does not use %s, and keeps the owner's words", async (_, answer) => {
    mail.draft.mockResolvedValue(answer);
    show();
    await ready();
    type("Message", "mine");
    fireEvent.click(button("Write it for me"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your own words are unchanged.");
    expect(field("Message")).toHaveValue("mine");
  });

  it("shows the words as they come, and Stop leaves the message as it was", async () => {
    mail.draft.mockImplementation((_b: unknown, _s: unknown, _e: unknown, signal: AbortSignal, extra: { onProgress: (p: unknown) => void }) => {
      extra.onProgress({ stage: "writing", again: false, text: "Hi Ada, the" });
      return new Promise((_, no) => signal.addEventListener("abort", () => no(new DOMException("Aborted", "AbortError"))));
    });
    show();
    await ready();
    type("Message", "mine");
    fireEvent.click(button("Write it for me"));
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada, the"));
    expect(button("Confirm and send")).toBeDisabled();
    fireEvent.click(button("Stop"));
    await waitFor(() => expect(field("Message")).toHaveValue("mine"));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks what a new email should say, keeps a subject already typed, and adds no recipient", async () => {
    delivery.draft.mockResolvedValue({ to: "invented@example.test", cc: "", bcc: "", subject: "Hall on Friday", body: "Hi,\n\nIs the hall free?", missingDetails: ["The time is not stated."] });
    show(fresh);
    fireEvent.click(button("Write it for me"));
    expect(delivery.draft).not.toHaveBeenCalled();
    type("Subject", "Hall");
    type("What should this email say?", "Ask if the hall is free");
    fireEvent.click(button("Write it"));
    await waitFor(() => expect(field("Message")).toHaveValue("Is the hall free?"));
    expect(delivery.draft.mock.calls[0]![0]).toMatchObject({ instruction: "Ask if the hall is free\n\nSubject: Hall", plain: { signer: "Sam Rivera" } });
    expect(field("Subject")).toHaveValue("Hall");
    expect(field("To")).toHaveValue("");
    expect(screen.getByText("The time is not stated.")).toBeVisible();
  });
});

describe("Change it", () => {
  it("is offered only when there are words, and changes them in place with one Undo", async () => {
    delivery.draft.mockResolvedValue({ to: "", cc: "", bcc: "", subject: "Other", body: "Hi Ada,\n\nThe small hall.", missingDetails: ["Who is it for?"] });
    show();
    await ready();
    expect(screen.queryByRole("button", { name: "Change it" })).toBeNull();
    const before = "Hi Ada,\n\nI think that the small hall would work.\n\n---------- Forwarded message ---------\nPrivate words";
    type("Message", before);
    fireEvent.click(button("Change it"));
    expect(delivery.draft).not.toHaveBeenCalled();
    type("What should change?", "make it shorter");
    fireEvent.click(button("Change it"));
    await waitFor(() => expect(field("Message")).toHaveValue("Hi Ada,\n\nThe small hall.\n\n---------- Forwarded message ---------\nPrivate words"));
    expect(delivery.draft).toHaveBeenCalledTimes(1);
    expect(mail.draft).not.toHaveBeenCalled();
    const { instruction } = delivery.draft.mock.calls[0]![0];
    expect(instruction).toContain("make it shorter");
    expect(instruction).toContain("I think that the small hall would work.");
    expect(instruction).not.toContain("Private words");
    expect(field("Subject")).toHaveValue("Re: Venue");
    fireEvent.click(button("Undo"));
    expect(field("Message")).toHaveValue(before);
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("does not ask for more than the agent takes", async () => {
    show();
    await ready();
    type("Message", "न".repeat(9_000));
    fireEvent.click(button("Change it"));
    type("What should change?", "make it shorter");
    fireEvent.click(button("Change it"));
    expect(screen.getByRole("alert")).toHaveTextContent("This message is too long for One to change.");
    expect(delivery.draft).not.toHaveBeenCalled();
  });
});

it("greets the one person a new email goes to by name", async () => {
  inbox.page.mockResolvedValue({ items: [{ sender: "Alex Example", sender_address: "alex.example@example.com" }] });
  delivery.draft.mockResolvedValue({ to: "", cc: "", bcc: "", subject: "Hall", body: "Hello,\n\nIs the hall free?", missingDetails: [] });
  show(fresh);
  type("To", "alex");
  fireEvent.click(await screen.findByRole("option", { name: /^Alex Example/ }));
  fireEvent.click(button("Write it for me"));
  type("What should this email say?", "Ask if the hall is free");
  fireEvent.click(button("Write it"));
  await waitFor(() => expect(field("Message")).toHaveValue("Hello Alex,\n\nIs the hall free?"));
});

describe("an email that is passed on", () => {
  const quote = "---------- Forwarded message ---------\nFrom: Alex Example\n\nHi Jordan,\n\nThe plan is attached.";
  const passed: MailComposerRequest = { kind: "new", box: work, prefill: { to: "", subject: "Fwd: Plan", body: "", title: "Forward", quote, attachments: [{ id: `att_${"f".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 4, sha256: "d".repeat(64) }] } };

  it("opens with the signature above it and its files, and closes without a question", async () => {
    show(passed);
    expect(screen.getByRole("dialog", { name: "Forward" })).toBeVisible();
    await waitFor(() => expect(field("To")).toHaveFocus());
    expect(field("Message")).toHaveValue(`Sam Rivera\n\n${quote}`);
    expect(screen.getByText("plan.pdf")).toBeVisible();
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mail.discardAttachments).toHaveBeenCalledWith([`att_${"f".repeat(24)}`]);
  });

  it("is not questioned for words the owner did not write, and keeps them under new ones", async () => {
    delivery.draft.mockResolvedValue({ to: "", cc: "", bcc: "", subject: "", body: "Here is the plan.", missingDetails: [] });
    show(passed);
    type("To", "ada@example.test");
    fireEvent.click(button("Remove plan.pdf"));
    fireEvent.click(button("Write it for me"));
    type("What should this email say?", "Pass on the plan");
    fireEvent.click(button("Write it"));
    await waitFor(() => expect(field("Message")).toHaveValue(`Here is the plan.\n\n${quote}`));
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
  });
});

it("starts with everyone in Cc for Reply all", async () => {
  show({ ...reply, replyAll: true } as MailComposerRequest);
  await ready();
  expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent("lee@example.test");
  type("Message", "Yes.");
  fireEvent.click(button("Confirm and send"));
  await waitFor(() => expect(drafts.saveMailDraft).toHaveBeenCalled());
  expect(drafts.saveMailDraft.mock.calls[0]![1].draft).toMatchObject({ cc: ["lee@example.test"], replyAll: true });
  await waitFor(() => expect(mail.sendReply).toHaveBeenCalled());
});

describe("people found late for Reply all", () => {
  type Found = { to: string; subject: string; replyAllCc: string[] };
  const add = (name: "Cc" | "Bcc", address: string) => { type(`Add ${name}`, address); fireEvent.keyDown(field(`Add ${name}`), { key: "Enter" }); };
  const list = (name: "Cc" | "Bcc") => screen.queryByRole("list", { name: `${name} recipients` })?.textContent ?? "";
  /** Opens Reply all while the email is still being read, and says who was found when asked to. */
  function opening() {
    let finish!: (found: Found) => void;
    mail.blankReply.mockReturnValueOnce(new Promise<Found>((resolve) => { finish = resolve; }));
    show({ ...reply, replyAll: true } as MailComposerRequest);
    fireEvent.click(button("Cc Bcc"));
    return (replyAllCc: string[], to = "ada@example.test") => act(async () => finish({ to, subject: "Re: Venue", replyAllCc }));
  }

  it("leaves someone in Bcc there, and out of what is sent as Cc", async () => {
    const found = opening();
    add("Bcc", "lee@example.test");
    await found(["Lee@example.test", "kim@example.test"]);
    expect(list("Cc")).toContain("kim@example.test");
    expect(list("Cc")).not.toMatch(/lee@/i);
    expect(list("Bcc")).toContain("lee@example.test");
    type("Message", "Yes.");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(drafts.saveMailDraft).toHaveBeenCalled());
    expect(drafts.saveMailDraft.mock.calls[0]![1].draft).toMatchObject({ cc: ["kim@example.test"], bcc: ["lee@example.test"] });
  });

  it("moves someone from Cc to Bcc when they are added there", async () => {
    await opening()(["lee@example.test", "kim@example.test"]);
    add("Bcc", "lee@example.test");
    expect(list("Bcc")).toContain("lee@example.test");
    expect(list("Cc")).toContain("kim@example.test");
    expect(list("Cc")).not.toContain("lee@example.test");
  });

  it("does not add the person in To", async () => {
    await opening()(["ada@example.test", "kim@example.test"]);
    expect(list("Cc")).toContain("kim@example.test");
    expect(list("Cc")).not.toContain("ada@example.test");
  });

  it("does not bring back someone the owner removed", async () => {
    const found = opening();
    add("Cc", "lee@example.test");
    fireEvent.click(button("Remove lee@example.test from Cc"));
    await found(["lee@example.test", "kim@example.test"]);
    expect(list("Cc")).toContain("kim@example.test");
    expect(list("Cc")).not.toContain("lee@example.test");
  });

  it("stays off once the owner turned it off, when the email is read again", async () => {
    await opening()(["lee@example.test"], "");
    fireEvent.click(screen.getByRole("checkbox", { name: /^Reply all/ }));
    expect(list("Cc")).not.toContain("lee@example.test");
    fireEvent.click(button("Try again"));
    await ready();
    expect(screen.getByRole("checkbox", { name: /^Reply all/ })).not.toBeChecked();
    expect(list("Cc")).not.toContain("lee@example.test");
  });
});

describe("a new email", () => {
  it("is sent from the mailbox chosen in the window, to everyone typed", async () => {
    show(fresh, [work, home]);
    await waitFor(() => expect(field("To")).toHaveFocus());
    expect(button("Confirm and send")).toBeDisabled();
    const from = screen.getByRole("button", { name: `From ${work.address}` });
    fireEvent.keyDown(from, { key: "Enter" });
    fireEvent.click(screen.getByRole("menuitemradio", { name: home.address }));
    expect(await screen.findByRole("button", { name: `From ${home.address}` })).toBeVisible();
    type("To", "ada@example.test, Max@example.test");
    type("Subject", "Venue");
    type("Message", "Shall we meet?");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalled());
    expect(mail.sendReply.mock.calls[0]![0]).toEqual(home);
    expect(sentDraft()).toMatchObject({ to: "ada@example.test, max@example.test", subject: "Venue", delegate: true });
    expect(mail.blankReply).not.toHaveBeenCalled();
  });

  it("names an address that is not one, and cannot be sent to it", () => {
    show(fresh);
    type("To", "ada@");
    fireEvent.blur(field("To"));
    expect(screen.getByRole("alert")).toHaveTextContent("“ada@” is not an email address.");
    expect(button("Confirm and send")).toBeDisabled();
  });

  it.each(["Confirm and send", "Schedule send"])("is never sent empty: %s", async (press) => {
    pod.later = true;
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "  ");
    if (press === "Schedule send") await sendLater();
    for (let again = 0; again < 2; again += 1) fireEvent.click(button(press));
    expect(screen.getByRole("alert")).toHaveTextContent("Write a message first. An empty email cannot be sent.");
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
    expect(mail.scheduleReply).not.toHaveBeenCalled();
    type("Message", "Is it free?");
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("asks once about an empty subject, and a double press is not the answer", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    show(fresh);
    type("To", "ada@example.test");
    type("Message", "Shall we meet?");
    fireEvent.click(button("Confirm and send"));
    expect(screen.getByRole("alert")).toHaveTextContent("There is no subject. Send it anyway?");
    fireEvent.click(button("Confirm and send"));
    expect(mail.sendReply).not.toHaveBeenCalled();
    clock.mockReturnValue(1_002_000);
    fireEvent.click(button("Confirm and send"));
    clock.mockRestore();
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
  });

  it("can go later where the agent can do that", async () => {
    pod.later = true;
    mail.scheduleReply.mockResolvedValue({});
    show(fresh);
    type("To", "ada@example.test");
    type("Subject", "Venue");
    type("Message", "Shall we meet?");
    await sendLater();
    type("Send at", "2099-01-05T09:30");
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
    expect(mail.scheduleReply.mock.calls[0]![1]).toMatchObject({ sendAt: new Date("2099-01-05T09:30"), draft: { delegate: true } });
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  const forward: MailComposerRequest = { kind: "new", box: work, prefill: { to: "ada@example.test", subject: "Plan", body: "The plan is attached.", title: "Forward",
    attachments: [{ id: `att_${"f".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 4, sha256: "d".repeat(64) }] } };

  it("can go later with its files where the agent can keep them", async () => {
    pod.later = pod.files = true;
    mail.scheduleReply.mockResolvedValue({});
    show(forward);
    await sendLater();
    expect(screen.queryByText(/needs an update/)).toBeNull();
    expect(button("Attach files")).toBeEnabled();
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
    expect(mail.scheduleReply.mock.calls[0]![1].draft.attachments).toEqual(forward.prefill!.attachments);
    expect(mail.discardAttachments).toHaveBeenCalledWith([`att_${"f".repeat(24)}`]);
  });

  it("keeps the files in the window when it could not be scheduled", async () => {
    pod.later = pod.files = true;
    mail.scheduleReply.mockRejectedValue(new Error("Your files could not be stored until that time, so nothing was scheduled."));
    show(forward);
    await sendLater();
    fireEvent.click(button("Schedule send"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Your files could not be stored until that time");
    expect(screen.getByText("plan.pdf")).toBeVisible();
    expect(mail.discardAttachments).not.toHaveBeenCalled();
  });

  it("does not offer to send files later on an agent that cannot keep them", async () => {
    pod.later = true;
    show(forward);
    fireEvent.click(await screen.findByRole("button", { name: "Remove plan.pdf" }));
    expect(await screen.findByRole("button", { name: "Send later" })).toBeVisible();
    cleanup();
    show(forward);
    await act(async () => {});
    expect(screen.queryByRole("button", { name: "Send later" })).toBeNull();
  });
});

describe("closing", () => {
  it("asks before the page is left while words are not saved, and not without any", async () => {
    const leave = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
    const view = show();
    await ready();
    expect(leave()).toBe(false);
    type("Message", "Half an answer");
    expect(leave()).toBe(true);
    view.unmount();
    expect(leave()).toBe(false);
  });


  it("closes at once when nothing was typed", async () => {
    show();
    await ready();
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks before a reply is thrown away, and can keep it as a draft in its conversation", async () => {
    show();
    await ready();
    type("Message", "half a thought");
    close();
    expect(onClose).not.toHaveBeenCalled();
    const question = screen.getByRole("group", { name: "Close this email" });
    expect(question).toHaveTextContent("Save this reply in Gmail Drafts?");
    // Out of the message, so a phone's keyboard makes room for the question.
    expect(within(question).getByRole("button", { name: "Keep writing" })).toHaveFocus();
    fireEvent.click(within(question).getByRole("button", { name: "Keep writing" }));
    expect(field("Message")).toHaveValue("half a thought");
    close();
    fireEvent.click(button("Discard"));
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
    cleanup();
    show();
    await ready();
    type("Message", "half a thought");
    close();
    fireEvent.click(button("Save draft"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts."));
    expect(drafts.saveMailDraft.mock.calls[0]![1]).toMatchObject({ answering: source, saved: null, draft: { to: "ada@example.test", body: "half a thought" } });
    expect(onDrafts).toHaveBeenCalledTimes(1);
  });

  it("saves a new email in Gmail Drafts, and never says so when it is not known", async () => {
    drafts.saveMailDraft.mockRejectedValueOnce(new SaveUnconfirmed("c".repeat(64))).mockResolvedValueOnce(undefined);
    show(fresh);
    type("To", "ada@example.test");
    type("Message", "half a thought");
    close();
    fireEvent.click(button("Save draft"));
    expect(await screen.findByText("We could not confirm this draft was saved. Check Gmail Drafts before you close this.")).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    await waitFor(() => expect(button("Save draft")).toBeEnabled());
    fireEvent.click(button("Save draft"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts."));
    expect(drafts.saveMailDraft.mock.calls[1]![0]).toEqual(work);
    // The second save names what the first one held, so it finds that draft and never makes another.
    expect(drafts.saveMailDraft.mock.calls[1]![1]).toMatchObject({ tried: ["c".repeat(64)], draft: { to: "ada@example.test", body: "half a thought" } });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("starts the next message empty", () => {
    const view = show(fresh);
    type("Message", "old words");
    view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} />);
    view.rerender(<MailComposer request={{ kind: "new", box: work }} boxes={[work]} onClose={onClose} />);
    expect(field("Message")).toHaveValue("");
  });
});

const file = { id: `att_${"f".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 4, sha256: "d".repeat(64) };
const kept: SavedDraft = {
  draft: `ms1.${"d".repeat(24)}`, source: `ms1.${"e".repeat(24)}`, to: "ada@example.test", cc: "lee@example.test", bcc: "", subject: "Venue",
  body: "Which hall?", attachments: [file], formatted: false, read_only: null, reply: false, answers: null, scheduled: null,
};
const open = async (more: Partial<SavedDraft> = {}) => {
  drafts.openSavedDraft.mockResolvedValue({ ...kept, ...more });
  show({ kind: "draft", box: work, source, subject: "Venue" });
  await waitFor(() => expect(field("Message")).toHaveValue("Which hall?"));
};

describe("a draft", () => {
  it("opens filled in, and closes without a question when nothing changed", async () => {
    await open();
    expect(goesTo()).toEqual(["ada@example.test"]);
    expect(field("Subject")).toHaveValue("Venue");
    expect(screen.getByText("lee@example.test")).toBeVisible();
    expect(screen.getByText("plan.pdf")).toBeVisible();
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mail.discardAttachments).toHaveBeenCalledWith([file.id]);
  });

  it("saves and sends that same draft", async () => {
    await open();
    type("Message", "The small one.");
    close();
    expect(screen.getByRole("group", { name: "Close this email" })).toHaveTextContent("Save your changes to this draft?");
    fireEvent.click(button("Save draft"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
    expect(drafts.saveMailDraft.mock.calls[0]![1]).toMatchObject({ saved: { draft: kept.draft, source: kept.source }, draft: { body: "The small one.", attachments: [file] } });
    cleanup();
    await open();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(sentDraft()).toMatchObject({ delegate: true, saved: { draft: kept.draft, source: kept.source, tried: [] }, cc: ["lee@example.test"], attachments: [file] });
    // Saved, saved again to be sent, and gone from Drafts.
    await waitFor(() => expect(onDrafts).toHaveBeenCalledTimes(3));
  });

  it("is scheduled as that same Gmail draft, so no second copy can go out", async () => {
    pod.later = true;
    mail.scheduleReply.mockResolvedValue({});
    await open({ attachments: [] });
    type("Message", "The small one.");
    await sendLater();
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for .+\. It stays in Drafts until then\. Changing it stops the send\.$/)));
    expect(drafts.saveMailDraft.mock.calls[0]![1]).toMatchObject({ saved: { draft: kept.draft }, draft: { body: "The small one." } });
    expect(mail.scheduleReply.mock.calls[0]![1]).toMatchObject({ source: names.source, draft: { body: "The small one.", saved: { draft: kept.draft, source: names.source } } });
    expect(mail.sendReply).not.toHaveBeenCalled();
    expect(onDrafts).toHaveBeenCalled();
  });

  it("cannot be scheduled with an older agent, which does not say whether it waits already", async () => {
    pod.later = pod.files = true;
    await open({ scheduled: undefined });
    expect(await screen.findByText("Your private agent needs an update to schedule a draft.")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Send later" })).toBeNull();
    expect(button("Confirm and send")).toBeEnabled();
  });

  describe("that is scheduled", () => {
    const task = { id: `schedule_${"a".repeat(32)}`, state: "scheduled" };
    const scheduled = { id: task.id, at: Date.parse("2099-01-05T09:30") / 1000, changed: false };
    const order = () => [pod.control, drafts.saveMailDraft, drafts.deleteMailDraft].map((call) => call.mock.invocationCallOrder[0] ?? 0);
    beforeEach(() => { pod.available = true; pod.tasks = [task]; pod.control.mockReset().mockImplementation(async () => (pod.tasks = [{ ...task, state: "cancelled" }])[0]); });

    it("says so, warns before saving, and ends the schedule before the draft changes", async () => {
      await open({ scheduled });
      expect(screen.getByText(/^Scheduled for Jan 5, 2099, 9:30.AM\. If you change, send or delete it here, that send stops\.$/)).toBeVisible();
      type("Message", "The small one.");
      close();
      expect(screen.getByRole("group", { name: "Close this email" })).toHaveTextContent(/It will then not be sent on Jan 5, 2099/);
      expect(pod.control).not.toHaveBeenCalled();
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts. It is not scheduled any more."));
      expect(pod.control).toHaveBeenCalledWith(task, "cancel", expect.anything());
      const [ended, saved] = order();
      expect(ended).toBeLessThan(saved!);
    });

    it("does not promise a send that a change in Gmail already stopped, and clears it", async () => {
      await open({ scheduled: { ...scheduled, changed: true } });
      expect(screen.getByText(/^This draft changed after it was scheduled, so it will not be sent on Jan 5, 2099/)).toBeVisible();
      type("Message", "The small one.");
      close();
      expect(screen.getByRole("group", { name: "Close this email" })).not.toHaveTextContent(/It will then not be sent/);
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(pod.control).toHaveBeenCalledWith(task, "cancel", expect.anything()));
    });

    it("says the schedule is gone when sending it now is undone", async () => {
      hold.waits = true;
      drafts.openSavedDraft.mockResolvedValue({ ...kept, scheduled });
      const view = show({ kind: "draft", box: work, source, subject: "Venue" });
      await screen.findByText(/^Scheduled for Jan 5/);
      fireEvent.click(button("Confirm and send"));
      const { action } = await notice(/^Sending in/);
      view.rerender(<MailComposer request={null} boxes={[work]} onClose={onClose} onDrafts={onDrafts} />);
      act(() => action.onClick());
      expect(await screen.findByText("This email is not scheduled any more.")).toBeVisible();
    });

    it("keeps its schedule when the changes are discarded", async () => {
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Discard changes"));
      expect(onClose).toHaveBeenCalled();
      expect(pod.control).not.toHaveBeenCalled();
    });

    it("ends the schedule before it is sent now or deleted", async () => {
      await open({ scheduled });
      fireEvent.click(button("Confirm and send"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
      expect(order()[0]).toBeLessThan(order()[1]!);
      cleanup();
      vi.clearAllMocks();
      const now = vi.spyOn(Date, "now");
      await open({ scheduled });
      fireEvent.click(button("Delete draft"));
      expect(screen.getByRole("group", { name: "Delete this draft" })).toHaveTextContent(/It will not be sent on Jan 5, 2099/);
      now.mockReturnValue(realNow() + 5000);
      fireEvent.click(button("Delete draft"));
      await waitFor(() => expect(drafts.deleteMailDraft).toHaveBeenCalled());
      expect(order()[0]).toBeLessThan(order()[2]!);
      now.mockRestore();
    });

    it.each([
      ["running", "The scheduled send could not be stopped, so nothing was changed. Try again."],
      ["cancelling", "The scheduled send could not be stopped, so nothing was changed. Try again."],
      ["refused", "The scheduled send could not be stopped, so nothing was changed. Try again."],
      ["control-cancelling", "The scheduled send could not be stopped, so nothing was changed. Try again."],
      ["unavailable", "The scheduled send could not be checked, so nothing was changed. Try again."],
      ["missing", "The scheduled send could not be found, so nothing was changed. Refresh Drafts and try again."],
      ["completed", "This scheduled send already finished, so nothing was changed. Check Sent or Drafts."],
      ["needs_review", "This scheduled send is waiting for review, so nothing was changed. Open Scheduled emails to resolve it first."],
    ] as const)("changes nothing on Save when the schedule cannot be confirmed cancelled (%s)", async (why, expected) => {
      if (why === "unavailable") pod.available = false;
      else if (why === "missing") pod.tasks = [];
      else if (why === "refused") pod.control.mockRejectedValue(new Error("SCHEDULE_REVISION_CONFLICT"));
      else if (why === "control-cancelling") pod.control.mockResolvedValue({ ...task, state: "cancelling" });
      else pod.tasks = [{ ...task, state: why }];
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      expect(await screen.findByText(expected)).toBeVisible();
      expect(drafts.saveMailDraft).not.toHaveBeenCalled();
      expect(screen.getByText(/^Scheduled for Jan 5/)).toBeVisible();
      expect(screen.queryByText("This email is not scheduled any more.")).toBeNull();
    });

    it.each([
      ["unavailable", /could not be checked/],
      ["missing", /could not be found/],
      ["completed", /already finished/],
      ["needs_review", /waiting for review/],
      ["control-cancelling", /could not be stopped/],
    ] as const)("blocks Send and Delete when schedule cancellation is not authoritatively confirmed (%s)", async (why, pattern) => {
      const setup = () => {
        pod.available = why !== "unavailable";
        pod.tasks = why === "missing" ? [] : why === "control-cancelling" ? [task] : [{ ...task, state: why === "unavailable" ? "scheduled" : why }];
        pod.control.mockReset().mockResolvedValue(why === "control-cancelling" ? { ...task, state: "cancelling" } : { ...task, state: "cancelled" });
      };
      setup();
      await open({ scheduled });
      fireEvent.click(button("Confirm and send"));
      expect(await screen.findByText(pattern)).toBeVisible();
      expect(drafts.saveMailDraft).not.toHaveBeenCalled();
      expect(mail.sendReply).not.toHaveBeenCalled();
      expect(screen.getByText(/^Scheduled for Jan 5/)).toBeVisible();

      cleanup();
      vi.clearAllMocks();
      setup();
      const now = vi.spyOn(Date, "now");
      await open({ scheduled });
      fireEvent.click(button("Delete draft"));
      now.mockReturnValue(realNow() + 5000);
      fireEvent.click(button("Delete draft"));
      expect(await screen.findByText(pattern)).toBeVisible();
      expect(drafts.deleteMailDraft).not.toHaveBeenCalled();
      expect(screen.getByText(/^Scheduled for Jan 5/)).toBeVisible();
      now.mockRestore();
    });

    it("lets a draft go on whose old send was refused because it changed", async () => {
      pod.tasks = [{ ...task, state: "needs_review" }];
      await open({ scheduled: { ...scheduled, changed: true } });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1));
      expect(pod.control).not.toHaveBeenCalled();
    });

    it("proceeds without calling cancel again when the schedule is already cancelled", async () => {
      pod.tasks = [{ ...task, state: "cancelled" }];
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts. It is not scheduled any more."));
      expect(pod.control).not.toHaveBeenCalled();
      expect(drafts.saveMailDraft).toHaveBeenCalledTimes(1);
    });

    it("keeps the iPhone app awake from ending the old schedule until the new one is made", async () => {
      pod.later = true;
      const mark = globalThis as { mailOnItsWay?: number };
      const before = mark.mailOnItsWay ?? 0;
      const seen: number[] = [];
      const look = () => void seen.push((mark.mailOnItsWay ?? 0) - before);
      pod.control.mockImplementation(async () => { look(); return { ...task, state: "cancelled" }; });
      drafts.saveMailDraft.mockImplementation(async () => { await new Promise((done) => realTimeout(done, 5)); look(); return savedAs; });
      mail.scheduleReply.mockImplementation(async () => { await new Promise((done) => realTimeout(done, 5)); look(); return {}; });
      await open({ scheduled, attachments: [] });
      await sendLater();
      fireEvent.click(button("Schedule send"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
      expect(seen).toEqual([1, 1, 1]);
      expect(mark.mailOnItsWay ?? 0).toBe(before);
    });

    it("makes the new time before it ends the old one, and the browser asks before it closes meanwhile", async () => {
      pod.later = true;
      const leave = () => !window.dispatchEvent(new Event("beforeunload", { cancelable: true }));
      const steps: [string, boolean][] = [];
      drafts.saveMailDraft.mockImplementation(async () => { steps.push(["save", leave()]); return savedAs; });
      mail.scheduleReply.mockImplementation(async () => { steps.push(["schedule", leave()]); return {}; });
      pod.control.mockImplementation(async () => { steps.push(["end", leave()]); throw new Error("lost"); });
      await open({ scheduled, attachments: [] });
      await sendLater();
      expect(leave()).toBe(false);
      fireEvent.click(button("Schedule send"));
      // The old entry sends nothing any more, so failing to end it is not a failure of the new time.
      await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
      expect(steps).toEqual([["save", true], ["schedule", true], ["end", true]]);
      expect(leave()).toBe(false);
    });

    it("ends the old time first when it could go out while the draft is saved", async () => {
      pod.later = true;
      mail.scheduleReply.mockResolvedValue({});
      await open({ scheduled: { ...scheduled, at: Date.now() / 1000 + 20 }, attachments: [] });
      await sendLater();
      fireEvent.click(button("Schedule send"));
      await waitFor(() => expect(mail.scheduleReply).toHaveBeenCalled());
      expect(order()[0]).toBeLessThan(order()[1]!);
    });

    it.each([
      ["was not saved", false, new Error("This draft could not be saved. Try again.")],
      ["may have been saved", true, new SaveUnconfirmed("c".repeat(64), "We could not confirm this draft was saved.")],
      ["changed in Gmail", true, new DraftRefused("This draft changed in Gmail after you opened it. Nothing was saved.", "GMAIL_DRAFT_CHANGED")],
    ])("names the old time only while it still holds (%s)", async (_why, ends, cause) => {
      pod.later = true;
      drafts.saveMailDraft.mockRejectedValue(cause);
      await open({ scheduled, attachments: [] });
      await sendLater();
      fireEvent.click(button("Schedule send"));
      expect(await screen.findByText(ends ? "This email is not scheduled any more." : /^This draft could not be saved/)).toBeVisible();
      expect(pod.control).toHaveBeenCalledTimes(ends ? 1 : 0);
      if (!ends) expect(screen.getByText(/^Scheduled for Jan 5/)).toBeVisible();
      expect(mail.scheduleReply).not.toHaveBeenCalled();
    });

    it("ends the old time when the saved draft cannot be shown whole any more", async () => {
      pod.later = true;
      drafts.readSavedDraft.mockResolvedValueOnce({ ...kept, ...names, attachments: [], read_only: "pictures" });
      await open({ scheduled, attachments: [] });
      await sendLater();
      fireEvent.click(button("Schedule send"));
      expect(await screen.findByText("This email is not scheduled any more.")).toBeVisible();
      expect(mail.scheduleReply).not.toHaveBeenCalled();
    });

    it.each([["is made", false], ["fails, and that is said", true]])("goes on when the owner moves to another screen (the new time %s)", async (_what, fails) => {
      pod.later = true;
      let saved = () => {};
      let signal: AbortSignal | undefined;
      drafts.saveMailDraft.mockImplementation(async (_box: unknown, _email: unknown, given: AbortSignal) => { signal = given; await new Promise<void>((done) => { saved = done; }); return savedAs; });
      if (fails) mail.scheduleReply.mockRejectedValue(new Error("This email could not be scheduled. Try again."));
      else mail.scheduleReply.mockResolvedValue({});
      drafts.openSavedDraft.mockResolvedValue({ ...kept, scheduled, attachments: [] });
      const view = show({ kind: "draft", box: work, source, subject: "Venue" });
      await screen.findByText(/^Scheduled for Jan 5/);
      await sendLater();
      fireEvent.click(button("Schedule send"));
      await waitFor(() => expect(signal).toBeDefined());
      view.unmount();
      saved();
      if (fails) await waitFor(() => expect(toast.error).toHaveBeenCalledWith("This email could not be scheduled. Try again."));
      else await waitFor(() => expect(toast).toHaveBeenCalledWith(expect.stringMatching(/^Scheduled for /)));
      expect(signal!.aborted).toBe(false);
      expect(mail.scheduleReply).toHaveBeenCalledTimes(1);
    });

    it("goes on when the schedule ended but the answer was lost", async () => {
      pod.control.mockImplementation(async () => { pod.tasks = [{ ...task, state: "cancelled" }]; throw new Error("lost"); });
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts. It is not scheduled any more."));
      expect(pod.control).toHaveBeenCalledTimes(1);
    });

    it("changes nothing more when the vault locks while the schedule ends", async () => {
      pod.control.mockImplementation(async () => { advanceVaultSessionEpoch(); return { ...task, state: "cancelled" }; });
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      await screen.findByText(/^Mail was locked, so nothing else was changed\./);
      expect(drafts.saveMailDraft).not.toHaveBeenCalled();
    });

    it("still says the schedule ended when the save then fails", async () => {
      drafts.saveMailDraft.mockRejectedValue(new Error("This draft could not be saved. Try again."));
      await open({ scheduled });
      type("Message", "The small one.");
      close();
      fireEvent.click(button("Save draft"));
      expect(await screen.findByText("This email is not scheduled any more.")).toBeVisible();
      fireEvent.click(button("Save draft"));
      await waitFor(() => expect(drafts.saveMailDraft).toHaveBeenCalledTimes(2));
      expect(pod.control).toHaveBeenCalledTimes(1);
    });
  });

  it("is scheduled with its files, and then lets go of them", async () => {
    pod.later = pod.files = true;
    mail.scheduleReply.mockResolvedValue({});
    const copy = { ...file, id: `att_${"r".repeat(24)}` };
    drafts.readSavedDraft.mockResolvedValue({ ...kept, ...names, attachments: [copy] });
    await open();
    await sendLater();
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(mail.scheduleReply).toHaveBeenCalled());
    expect(mail.scheduleReply.mock.calls[0]![1]).toMatchObject({ draft: { attachments: [copy] } });
    await waitFor(() => expect(mail.discardAttachments.mock.calls.flat(2)).toEqual([file.id, copy.id]));
  });

  it("does not schedule a draft when the vault was locked while it was kept", async () => {
    pod.later = true;
    drafts.saveMailDraft.mockImplementation(async () => { advanceVaultSessionEpoch(); return savedAs; });
    await open({ attachments: [] });
    await sendLater();
    fireEvent.click(button("Schedule send"));
    await screen.findByText(/nothing was scheduled/);
    expect(mail.scheduleReply).not.toHaveBeenCalled();
  });

  it("does not schedule a draft that changed in Gmail", async () => {
    pod.later = true;
    drafts.saveMailDraft.mockRejectedValue(new DraftRefused("This draft changed in Gmail after you opened it. Nothing was saved.", "GMAIL_DRAFT_CHANGED"));
    await open({ attachments: [] });
    await sendLater();
    fireEvent.click(button("Schedule send"));
    await screen.findByText(/changed in Gmail/);
    expect(mail.scheduleReply).not.toHaveBeenCalled();
  });

  it("warns once, before changed words lose their formatting", async () => {
    await open({ formatted: true });
    type("Subject", "Hall");
    close();
    expect(screen.queryByText(/formatting/)).toBeNull();
    fireEvent.click(button("Keep writing"));
    type("Message", "The small one.");
    close();
    expect(screen.getByRole("group", { name: "Close this email" })).toHaveTextContent("They remove its formatting.");
    fireEvent.click(button("Keep writing"));
    fireEvent.click(button("Confirm and send"));
    expect(screen.getByRole("alert")).toHaveTextContent("Your changes remove this draft’s formatting. Send it anyway?");
    expect(mail.sendReply).not.toHaveBeenCalled();
    type("Message", "The small one, please.");
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalledTimes(1));
  });

  it("is written for the owner from the email it answers, and keeps the conversation's subject", async () => {
    mail.draft.mockResolvedValue({ to: "ada@example.test", subject: "Re: Venue", body: "The small hall." });
    await open({ reply: true, subject: "Re: Venue", answers: source });
    expect(field("Subject")).toHaveAttribute("readonly");
    fireEvent.click(button("Write it for me"));
    await waitFor(() => expect(field("Message")).toHaveValue("The small hall."));
    expect(mail.draft.mock.calls[0]!.slice(0, 2)).toEqual([work, source]);
  });

  it("is read only, with the reason, when it cannot be kept whole", async () => {
    await open({ read_only: "pictures", attachments: [{ name: "big.mov", mime: "video/quicktime", size: 9_000_000 }] } as Partial<SavedDraft>);
    expect(screen.getByText("This draft has pictures in its text. You can read it here and change it in Gmail.")).toBeVisible();
    expect(field("Message")).toHaveAttribute("readonly");
    expect(field("Cc").tagName).toBe("OUTPUT");
    expect(screen.queryByRole("button", { name: /^Remove/ })).toBeNull();
    expect(screen.getByText(/big\.mov/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Confirm and send" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Write it for me" })).toBeNull();
  });

  it("can be asked for again when it did not open, and cannot be sent before it did", async () => {
    drafts.openSavedDraft.mockRejectedValueOnce(new Error("This draft could not be opened. Try again.")).mockResolvedValueOnce(kept);
    show({ kind: "draft", box: work, source, subject: "Venue" });
    expect(button("Confirm and send")).toBeDisabled();
    expect(field("Message")).toHaveAttribute("readonly");
    fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
    await waitFor(() => expect(field("Message")).toHaveValue("Which hall?"));
  });
});

describe("deleting a draft", () => {
  const question = () => screen.queryByRole("group", { name: "Delete this draft" });
  /** A second press belongs to the first one until this much later. */
  const later = () => vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
  afterEach(() => { vi.restoreAllMocks(); });

  it("asks once, plainly, and says it was deleted only when it was", async () => {
    await open();
    fireEvent.click(button("Delete draft"));
    expect(question()).toHaveTextContent("Delete this draft? You can't get it back.");
    fireEvent.click(button("Delete draft"));
    expect(drafts.deleteMailDraft).not.toHaveBeenCalled();
    fireEvent.click(button("Keep it"));
    expect(question()).toBeNull();
    expect(field("Message")).toHaveValue("Which hall?");
    fireEvent.click(button("Delete draft"));
    later();
    drafts.deleteMailDraft.mockRejectedValueOnce(new Error("We could not confirm this draft was deleted. Check Gmail Drafts."));
    fireEvent.click(button("Delete draft"));
    expect(await screen.findByText(/^We could not confirm this draft was deleted/)).toBeVisible();
    expect(onClose).not.toHaveBeenCalled();
    drafts.deleteMailDraft.mockResolvedValueOnce(undefined);
    await waitFor(() => expect(button("Delete draft")).toBeEnabled());
    fireEvent.click(button("Delete draft"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Draft deleted."));
    expect(drafts.deleteMailDraft.mock.lastCall!.slice(0, 2)).toEqual([work, expect.objectContaining({ owner: "owner", saved: kept })]);
    expect(mail.discardAttachments).toHaveBeenCalledWith([file.id]);
    expect(onDrafts).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("asks at once when Delete was pressed in the list, and lets a read only draft go too", async () => {
    drafts.openSavedDraft.mockResolvedValue({ ...kept, read_only: "pictures", attachments: [] });
    show({ kind: "draft", box: work, source, subject: "Venue", remove: true });
    expect(question()).toBeNull();
    await waitFor(() => expect(question()).toBeVisible());
    expect(field("Message")).toHaveValue("Which hall?");
    await waitFor(() => expect(button("Keep it")).toHaveFocus());
    later();
    fireEvent.click(button("Delete draft"));
    await waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("is not offered for an email that is not a draft yet", async () => {
    show(fresh);
    expect(screen.queryByRole("button", { name: "Delete draft" })).toBeNull();
  });
});

describe("a draft that was changed in Gmail", () => {
  const newer = { ...kept, source: `ms1.${"n".repeat(24)}`, body: "Changed in Gmail.", attachments: [{ ...file, id: `att_${"g".repeat(24)}` }] };
  const changed = new DraftRefused("This draft changed in Gmail after you opened it. Nothing was saved.", "GMAIL_DRAFT_CHANGED");
  const both = async () => {
    const choice = await screen.findByRole("group", { name: "This draft changed in Gmail" });
    expect(within(choice).getAllByRole("button")).toHaveLength(2);
    return choice;
  };

  it("is not written over, and either version can be kept", async () => {
    drafts.saveMailDraft.mockRejectedValueOnce(changed).mockResolvedValueOnce(undefined);
    await open();
    type("Message", "My words.");
    close();
    fireEvent.click(button("Save draft"));
    await both();
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was saved.");
    expect(field("Message")).toHaveValue("My words.");
    drafts.openSavedDraft.mockResolvedValue(newer);
    fireEvent.click(button("Save mine"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Gmail Drafts."));
    // Read again by its own handle: the message it was opened by is gone.
    expect(drafts.openSavedDraft.mock.lastCall![3]).toBe(kept.draft);
    expect(drafts.saveMailDraft.mock.lastCall![1]).toMatchObject({ saved: { draft: kept.draft, source: newer.source }, draft: { body: "My words." } });
    expect(mail.discardAttachments).toHaveBeenCalledWith([newer.attachments[0]!.id]);
  });

  it("can be opened as it is in Gmail now", async () => {
    drafts.saveMailDraft.mockRejectedValueOnce(changed);
    await open();
    type("Message", "My words.");
    close();
    fireEvent.click(button("Save draft"));
    await both();
    drafts.openSavedDraft.mockResolvedValue(newer);
    fireEvent.click(button("Open the Gmail version"));
    await waitFor(() => expect(field("Message")).toHaveValue("Changed in Gmail."));
    expect(drafts.openSavedDraft.mock.lastCall![3]).toBe(kept.draft);
    close();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("is not sent over either", async () => {
    drafts.saveMailDraft.mockRejectedValueOnce(changed);
    await open();
    fireEvent.click(button("Confirm and send"));
    await both();
    expect(screen.getByRole("alert")).toHaveTextContent("Nothing was sent.");
    drafts.openSavedDraft.mockResolvedValue(newer);
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent."));
    expect(drafts.saveMailDraft.mock.lastCall![1]).toMatchObject({ draft: { body: "Which hall?" }, saved: { draft: kept.draft, source: newer.source } });
    expect(mail.sendReply.mock.lastCall![1].draft).toMatchObject({ body: "Which hall?", saved: { draft: kept.draft } });
  });
});

describe("a reply asked for on a card", () => {
  const words = "Hi Ada,\n\nThe small hall works.";
  const answer = { to: "ada@example.test", subject: "Re: Venue", body: words };
  const kept = { ...answer, body: "Kept earlier.", draftedAt: "2020-03-05T12:00:00.000Z" };
  const keep = vi.fn(async () => undefined);
  const sent = vi.fn(async () => true);
  const ask = { expectation: "Reply to this message: Choose a hall", obligations: [], writing: { tone: "Brief" as const, purpose: "reply" as const } };
  const asked = (card: Partial<MailReplyCard> | null = {}): MailComposerRequest =>
    ({ kind: "reply", box: work, source, subject: "", to: null, ask, ...(card ? { card: { keep, sent, ...card } } : {}) });
  const notes = (over: object) => mail.draft.mockImplementation(async (...args: unknown[]) => {
    (args[4] as { onNotes: (value: object) => void }).onNotes({ missing: [], replyAllCc: [], suggestions: [], ...over });
    return answer;
  });
  beforeEach(() => { mail.draft.mockResolvedValue(answer); sent.mockResolvedValue(true); });

  it("is written at once from what was asked, once, and nothing is sent or kept by itself", async () => {
    render(<StrictMode><MailComposer request={asked()} boxes={[work]} onClose={onClose} /></StrictMode>);
    await waitFor(() => expect(field("Message")).toHaveValue(words));
    expect(goesTo()).toEqual(["ada@example.test"]);
    expect(field("Subject")).toHaveValue("Re: Venue");
    expect(mail.draft).toHaveBeenLastCalledWith(work, source, ask.expectation, expect.any(AbortSignal), expect.objectContaining({ obligations: [], writing: ask.writing, fresh: false, signer: "Sam Rivera" }));
    expect(mail.draft.mock.lastCall![4]).not.toHaveProperty("direct");
    expect(mail.blankReply).not.toHaveBeenCalled();
    expect(keep).not.toHaveBeenCalled();
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it("tells its card once Gmail confirmed the send, and that the owner waits for an answer", async () => {
    show(asked({ canWait: true }));
    await ready();
    fireEvent.click(screen.getByRole("checkbox", { name: "Keep this open until they reply" }));
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent. Waiting for their reply."));
    expect(sent).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ body: words }), { source: null, at: expect.any(String), keepOpen: true });
  });

  it("finds the delivered email instead of sending it again when the card could not be updated", async () => {
    sent.mockResolvedValue(false);
    const first = show(asked());
    await ready();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    // The window closes before the email goes out. The drafts are read again once more when that send is over.
    await waitFor(() => expect(onDrafts).toHaveBeenCalledTimes(2));
    expect(sent).toHaveBeenCalledTimes(1);
    first.unmount();
    mail.settleSend.mockResolvedValue({ state: "sent", source: null });
    sent.mockResolvedValue(true);
    show(asked());
    await ready();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(sent).toHaveBeenCalledTimes(2));
    expect(mail.sendReply).toHaveBeenCalledTimes(1);
  });

  it("reads who it goes to when it could not be written, so the owner can write it", async () => {
    mail.draft.mockRejectedValue(new Error("offline"));
    show(asked());
    expect(await screen.findByRole("alert")).toHaveTextContent("One could not write this");
    await waitFor(() => expect(goesTo()).toEqual(["ada@example.test"]));
    type("Message", "The small hall.");
    await ready();
  });

  it("becomes an email of its own when the message is for someone else, and leaves the card open", async () => {
    mail.draft.mockResolvedValue({ to: "raj@example.test", subject: "Missed call", body: "Hi Raj", delegate: true });
    show(asked({ canWait: true }));
    await ready();
    expect(screen.getByRole("dialog", { name: "New email" })).toBeVisible();
    expect(goesTo()).toEqual(["raj@example.test"]);
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Sent. This request stays open until you have what you need."));
    expect(sentDraft()).toMatchObject({ to: "raj@example.test", delegate: true });
    expect(sent).not.toHaveBeenCalled();
  });

  it("leaves someone in Bcc there when the written reply names them for Cc", async () => {
    let write!: () => void;
    mail.draft.mockReturnValueOnce(new Promise((resolve) => {
      write = () => resolve({ to: "kim@example.test", subject: "Re: Venue", body: "Hello", cc: ["lee@example.test", "pat@example.test"], handOver: true });
    }));
    show(asked());
    fireEvent.click(button("Cc Bcc"));
    type("Add Bcc", "lee@example.test");
    fireEvent.keyDown(field("Add Bcc"), { key: "Enter" });
    await act(async () => write());
    expect(screen.getByRole("list", { name: "Cc recipients" })).toHaveTextContent("pat@example.test");
    expect(screen.getByRole("list", { name: "Cc recipients" })).not.toHaveTextContent("lee@example.test");
  });

  it("goes to the person waiting when the owner takes over, with the people already on it", async () => {
    mail.draft.mockResolvedValue({ ...answer, body: "Hi Lee", to: "lee@example.test", cc: ["max@example.test"], handOver: true });
    show(asked());
    await ready();
    fireEvent.click(button("Confirm and send"));
    await waitFor(() => expect(mail.sendReply).toHaveBeenCalled());
    // The draft has to know it too, or it would go back to the sender.
    expect(drafts.saveMailDraft.mock.calls[0]![1].draft).toMatchObject({ to: "lee@example.test", handOver: true });
    expect(sentDraft()).toMatchObject({ to: "lee@example.test", cc: ["max@example.test"] });
  });

  it("opens the draft its card kept as it was left, says its age, and closes without a question", async () => {
    show(asked({ draft: kept }));
    expect(field("Message")).toHaveValue("Kept earlier.");
    await ready();
    expect(screen.getByText(/^Drafted .* The conversation may have moved on\.$/)).toBeVisible();
    expect(mail.draft).not.toHaveBeenCalled();
    close();
    expect(onClose).toHaveBeenCalled();
  });

  it("keeps changes on its card, with the files, and lets go only of files the card does not hold", async () => {
    const file = (id: string) => ({ id, name: `${id}.pdf`, mime: "application/pdf", size: 9, sha256: "a".repeat(64) });
    mail.attach.mockResolvedValue(file("new"));
    show(asked({ draft: { ...kept, attachments: [file("old")] } }));
    await ready();
    type("Message", "Changed.");
    close();
    fireEvent.click(button("Save draft"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Saved in Follow-ups."));
    expect(keep).toHaveBeenCalledWith(expect.objectContaining({ body: "Changed.", attachments: [file("old")], draftedAt: expect.not.stringContaining("2020") }), expect.any(AbortSignal));
    expect(drafts.saveMailDraft).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Discard changes" }));
    expect(mail.discardAttachments).not.toHaveBeenCalled();
  });

  it("deletes the draft its card kept, with its files, and only offers it when there is one", async () => {
    const remove = vi.fn(async () => undefined);
    const plan = { id: "old", name: "old.pdf", mime: "application/pdf", size: 9, sha256: "a".repeat(64) };
    show(asked({ draft: { ...kept, attachments: [plan] }, remove }));
    await ready();
    fireEvent.click(button("Delete draft"));
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 1000);
    fireEvent.click(button("Delete draft"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Draft deleted."));
    vi.restoreAllMocks();
    expect(remove).toHaveBeenCalledTimes(1);
    expect(mail.discardAttachments).toHaveBeenCalledWith(["old"]);
    expect(drafts.deleteMailDraft).not.toHaveBeenCalled();
    cleanup();
    show(asked({ remove }));
    await ready();
    expect(screen.queryByRole("button", { name: "Delete draft" })).toBeNull();
  });

  it("ends when their answer has arrived, and throws the draft away", async () => {
    let arrive!: (value: boolean) => void;
    mail.draft.mockReturnValue(new Promise(() => undefined));
    show(asked({ check: () => new Promise((resolve) => { arrive = resolve; }) }));
    await waitFor(() => expect(mail.draft).toHaveBeenCalled());
    await act(async () => arrive(true));
    expect(toast).toHaveBeenCalledWith("Their reply arrived.");
    expect(onClose).toHaveBeenCalled();
    expect(mail.draft.mock.lastCall![3].aborted).toBe(true);
  });

  it("cannot be sent twice while its card already has a send, and says why", async () => {
    show(asked({ draft: kept, blocked: "A follow-up is already scheduled for this." }));
    expect(await screen.findByText("A follow-up is already scheduled for this.")).toBeVisible();
    expect(button("Confirm and send")).toBeDisabled();
  });

  it("goes later the way its card does, at the time chosen there", async () => {
    const later = vi.fn(async () => "Follow-up scheduled.");
    show(asked({ schedule: { at: "2099-01-05T09:30", send: later } }));
    await waitFor(() => expect(button("Schedule send")).toBeEnabled());
    fireEvent.click(button("Schedule send"));
    await waitFor(() => expect(toast).toHaveBeenCalledWith("Follow-up scheduled."));
    expect(later).toHaveBeenCalledWith(expect.objectContaining({ body: words }), new Date("2099-01-05T09:30"), expect.any(AbortSignal));
    expect(mail.scheduleReply).not.toHaveBeenCalled();
    expect(mail.sendReply).not.toHaveBeenCalled();
  });

  it.each([
    ["files", { attachments: [{ id: `att_${"a".repeat(24)}`, name: "plan.pdf", mime: "application/pdf", size: 12, sha256: "0".repeat(64) }] }],
    ["another recipient", { delegate: true }],
  ])("cannot go later with %s, which would be lost, and can still go now", async (_name, over) => {
    const later = vi.fn(async () => "Follow-up scheduled.");
    show(asked({ draft: { ...kept, ...over }, schedule: { at: "2099-01-05T09:30", send: later } }));
    await waitFor(() => expect(button("Send now instead")).toBeEnabled());
    expect(button("Schedule send")).toBeDisabled();
    fireEvent.click(button("Send now instead"));
    await ready();
    expect(later).not.toHaveBeenCalled();
  });

  it("offers short replies that fill the message, and asks before replacing the owner's words", async () => {
    notes({ missing: ["Which hall?"], suggestions: [{ label: "Accept", body: "Yes." }] });
    show(asked(null));
    fireEvent.click(await screen.findByRole("button", { name: "Accept" }));
    expect(field("Message")).toHaveValue("Yes.");
    expect(screen.getByText("Which hall?")).toBeVisible();
    type("Message", "My own words.");
    fireEvent.click(button("Accept"));
    expect(field("Message")).toHaveValue("My own words.");
    fireEvent.click(button("Replace"));
    expect(field("Message")).toHaveValue("Yes.");
    expect(mail.draft).toHaveBeenCalledTimes(1);
  });
});
