import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { MailInbox } from "@/components/gmail/mail-inbox";
import type { MailInboxRow } from "@/lib/mail/mail-inbox-model";
import type { InboxItem } from "@/lib/mail/mail-inbox-list";
import { snoozeMeta } from "@/lib/mail/mail-snooze-model";
import { mailReminderSchema } from "@/lib/mail/mail-reminder-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import { ROUTES } from "@/lib/navigation/routes";
import { openMailMenu } from "../utils/mail-places";

const go = vi.hoisted(() => vi.fn());
vi.mock("@/lib/utils/browser-navigation", async (original) => ({ ...await original<typeof import("@/lib/utils/browser-navigation")>(), requestInternalAppNavigation: go }));
const mail = vi.hoisted(() => ({ page: vi.fn(), conversation: vi.fn(), toast: Object.assign(vi.fn(), { error: vi.fn(), dismiss: vi.fn() }) }));
vi.mock("@/lib/services/mail-inbox-service", async (original) => ({
  ...await original<typeof import("@/lib/services/mail-inbox-service")>(), MailInboxService: { page: mail.page, act: vi.fn() },
}));
vi.mock("@/lib/services/mail-followups-service", () => ({ MailFollowupsService: { conversation: mail.conversation, conversationAhead: () => undefined, folderCounts: async () => ({ inbox: null, drafts: 0 }) } }));
vi.mock("@/lib/capacitor/native-feedback", () => ({ nativeFeedbackToast: Object.assign(mail.toast, {
  noticeText: (text: string, options: object, tone?: string) => (tone === "error" ? mail.toast.error : mail.toast)(text, options),
}) }));

const box = { account: "account-work", connection: "grant-work", address: "work@example.test" };
const mailOf = (name: string, message = 1): MailInboxRow => ({
  source: `ms1.${name}-${message}-xxxxxxxxxxxxxxxxxxxx`, thread_ref: name, subject: `${name} subject`, sender: "Maya Rao", preview: "Hello",
  received_at: "2026-12-20T12:00:00Z", unread: false, starred: false, has_attachment: false, message_count: message,
});
/** The Task a snooze is saved as. */
const taskOf = (row: MailInboxRow, dueAt: string): TodoItem => ({
  id: row.thread_ref, title: row.subject, notes: row.sender, status: "pending", sourceAgent: "gmail",
  mailReminder: mailReminderSchema.parse(snoozeMeta({ ...row, box }, "snoozed")), personalReminder: { id: "r", dueAt, state: "pending" },
} as TodoItem);
const later = () => new Date(Date.now() + 86_400_000).toISOString();
const save = vi.fn<(item: InboxItem, until: Date | null, isCurrent: () => boolean) => Promise<void>>();
const show = (tasks: TodoItem[] = []) => render(<MailInbox boxes={[box]} tasks={tasks} onSnooze={save} onReply={vi.fn()} onCompose={vi.fn()} onAllowChanges={vi.fn()} />);
const listed = () => within(screen.getByRole("list", { name: "Conversations" })).getAllByRole("listitem").map((item) => /[a-z]+ subject/.exec(item.textContent!)![0]);
const snooze = async (name: string) => {
  fireEvent.click(within(await screen.findByRole("group", { name: `Actions for ${name} subject` })).getByRole("button", { name: "Snooze" }));
  fireEvent.click(await screen.findByTestId("when-tomorrow"));
};

beforeEach(() => {
  mail.page.mockResolvedValue({ items: [mailOf("lunch"), mailOf("lease")], next_cursor: null, total: 2 });
  mail.conversation.mockResolvedValue({ truncated: false, items: [{ source: "ms1.opened", subject: "Opened", sender: "Maya Rao", body: "Hello.", body_truncated: false, files: [], received_at: null }] });
  save.mockResolvedValue();
});
afterEach(() => { cleanup(); advanceVaultSessionEpoch(); vi.clearAllMocks(); window.localStorage.clear(); });

it("leads from the list menu to the emails that are scheduled", async () => {
  show();
  openMailMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Scheduled emails" }));
  expect(go).toHaveBeenCalledWith({ href: ROUTES.ONE_TASKS, source: "tap" });
});

it("hides a snoozed email at once, says when it is back, and Undo returns it", async () => {
  show();
  await snooze("lunch");
  await waitFor(() => expect(listed()).toEqual(["lease subject"]));
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ source: mailOf("lunch").source }), expect.any(Date), expect.any(Function));
  expect(mail.toast.mock.lastCall![0]).toMatch(/^Snoozed until .+, 9:00/);
  await act(async () => { mail.toast.mock.lastCall![1].action.onClick(); });
  expect(listed()).toEqual(["lunch subject", "lease subject"]);
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ source: mailOf("lunch").source }), null, expect.any(Function));
});

const bringBack = async (name: string) => {
  openMailMenu();
  fireEvent.click(await screen.findByRole("menuitem", { name: "Snoozed, 1" }));
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: `Bring back ${name} subject` })); });
  await waitFor(() => expect(listed()).toContain(`${name} subject`));
};
/** What each notice of a snooze offers to undo, oldest first. */
const undos = () => mail.toast.mock.calls.flatMap(([, options]) => (options.action ? [options.action.onClick as () => void] : []));
const saves = () => save.mock.calls.map(([, until]) => (until ? "snooze" : "back"));

it("never lets an older Undo take back a newer snooze", async () => {
  show();
  await snooze("lunch");
  await waitFor(() => expect(listed()).toEqual(["lease subject"]));
  const first = mail.toast.mock.lastCall![1].id;
  await bringBack("lunch");
  expect(mail.toast.dismiss).toHaveBeenCalledWith(first);
  // Undo of a snooze that was already brought back has nothing left to do.
  await act(async () => { undos()[0]!(); });
  expect(saves()).toEqual(["snooze", "back"]);
  await snooze("lunch");
  await waitFor(() => expect(listed()).toEqual(["lease subject"]));
  await act(async () => { undos()[0]!(); });
  expect(saves()).toEqual(["snooze", "back", "snooze"]);
  expect(listed()).toEqual(["lease subject"]);
  // The newest one still works, and another conversation is never touched by it.
  await snooze("lease");
  await act(async () => { undos()[1]!(); });
  expect(saves()).toEqual(["snooze", "back", "snooze", "snooze", "back"]);
  expect(listed()).toEqual(["lunch subject"]);
});

it("checks again once a slow save ends, so an Undo pressed before it spares the newer snooze", async () => {
  let saved!: () => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
  show();
  await snooze("lunch");
  await waitFor(() => expect(listed()).toEqual(["lease subject"]));
  undos()[0]!();
  await bringBack("lunch");
  await snooze("lunch");
  await act(async () => saved());
  expect(saves()).toEqual(["snooze", "back", "snooze"]);
  expect(listed()).toEqual(["lease subject"]);
});

it("keeps a newer snooze when an older one turns out not to have saved", async () => {
  let refuse!: (error: Error) => void;
  save.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  show();
  await snooze("lunch");
  await waitFor(() => expect(listed()).toEqual(["lease subject"]));
  await bringBack("lunch");
  await snooze("lunch");
  await act(async () => refuse(new Error("no")));
  expect(listed()).toEqual(["lease subject"]);
  expect(mail.toast.error).not.toHaveBeenCalled();
});

it("holds an older Undo back after Mail was left and opened again", async () => {
  const { unmount } = show();
  await snooze("lunch");
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  unmount();
  show();
  await snooze("lunch");
  await waitFor(() => expect(saves()).toEqual(["snooze", "snooze"]));
  await act(async () => { undos()[0]!(); });
  expect(saves()).toEqual(["snooze", "snooze"]);
  expect(listed()).toEqual(["lease subject"]);
});

it.each(["while the snooze is still saving", "after it saved"])("starts no second write when the session ends %s", async (when) => {
  let saved!: () => void;
  save.mockImplementationOnce(() => new Promise((resolve) => { saved = resolve; }));
  show();
  await snooze("lunch");
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  const isCurrent = save.mock.calls[0]![2];
  expect(isCurrent()).toBe(true);
  const saving = when.startsWith("while");
  if (!saving) await act(async () => saved());
  if (saving) undos()[0]!();
  // A lock and an account change both start a new session.
  await act(async () => advanceVaultSessionEpoch());
  expect(isCurrent()).toBe(false);
  if (saving) await act(async () => saved());
  else await act(async () => { undos()[0]!(); });
  expect(save).toHaveBeenCalledOnce();
  expect(mail.toast.error).toHaveBeenCalledExactlyOnceWith("Couldn’t bring this email back. Try again.", expect.anything());
});

it("stays quiet about a snooze that the end of its session stopped", async () => {
  let refuse!: (error: Error) => void;
  save.mockImplementationOnce(() => new Promise((_, reject) => { refuse = reject; }));
  show();
  await snooze("lunch");
  await waitFor(() => expect(save).toHaveBeenCalledOnce());
  await act(async () => advanceVaultSessionEpoch());
  await act(async () => refuse(new DOMException("Session changed", "AbortError")));
  expect(save).toHaveBeenCalledOnce();
  expect(mail.toast.error).not.toHaveBeenCalled();
});

it("ties a snooze to the message the Inbox shows, wherever it was made", async () => {
  mail.page.mockResolvedValue({ items: [{ ...mailOf("lunch", 2), inbox_source: mailOf("lunch").source }], next_cursor: null, total: 1 });
  show();
  await snooze("lunch");
  await waitFor(() => expect(save).toHaveBeenCalledWith(expect.objectContaining({ source: mailOf("lunch").source }), expect.any(Date), expect.any(Function)));
});

it("says once that Gmail still shows it", async () => {
  show();
  fireEvent.click(within(await screen.findByRole("group", { name: "Actions for lunch subject" })).getByRole("button", { name: "Snooze" }));
  expect((await screen.findAllByText("Hidden in One until then. Gmail still shows it."))[0]).toBeInTheDocument();
  fireEvent.click(screen.getByTestId("when-tomorrow"));
  await snooze("lease");
  expect(screen.queryByText("Hidden in One until then. Gmail still shows it.")).toBeNull();
});

it("puts the email back and says so when the snooze did not save", async () => {
  save.mockRejectedValue(new Error("no"));
  show();
  await snooze("lunch");
  await waitFor(() => expect(mail.toast.error).toHaveBeenCalledWith("Couldn’t snooze this email. Back in the list.", expect.anything()));
  expect(listed()).toEqual(["lunch subject", "lease subject"]);
});

it("keeps a saved snooze hidden until its time, lists it, and brings it back", async () => {
  show([taskOf(mailOf("lunch"), later()), taskOf(mailOf("lease"), "2026-01-01T09:00:00.000Z")]);
  expect(await screen.findByText("lease subject")).toBeVisible();
  expect(listed()).toEqual(["lease subject"]);
  openMailMenu();
  fireEvent.click(screen.getByRole("menuitem", { name: "Snoozed, 1" }));
  await act(async () => { fireEvent.click(await screen.findByRole("button", { name: "Bring back lunch subject" })); });
  expect(listed()).toEqual(["lunch subject", "lease subject"]);
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ source: mailOf("lunch").source }), null, expect.any(Function));
});

it("stays snoozed in a part of the Inbox that shows an older message of it", async () => {
  mail.page.mockResolvedValue({ items: [{ ...mailOf("lunch"), inbox_source: mailOf("lunch", 2).source }, mailOf("lease")], next_cursor: null, total: 2 });
  show([taskOf(mailOf("lunch", 2), later())]);
  expect(await screen.findByText("lease subject")).toBeVisible();
  expect(listed()).toEqual(["lease subject"]);
  expect(save).not.toHaveBeenCalled();
});

it("never ends a snooze for a row it only remembers from the last visit", async () => {
  show();
  await screen.findByText("lunch subject");
  cleanup();
  let answer!: () => void;
  mail.page.mockImplementation(() => new Promise((resolve) => { answer = () => resolve({ items: [mailOf("lunch", 2), mailOf("lease")], next_cursor: null, total: 2 }); }));
  // A newer message came and was snoozed somewhere else since.
  show([taskOf(mailOf("lunch", 2), later())]);
  expect(screen.getByText("lunch subject")).toBeVisible();
  await waitFor(() => expect(answer).toBeDefined());
  await act(async () => answer());
  expect(save).not.toHaveBeenCalled();
});

it("brings the email back early when a new message arrives, and cancels its reminder", async () => {
  mail.page.mockResolvedValue({ items: [mailOf("lunch", 2)], next_cursor: null, total: 1 });
  show([taskOf(mailOf("lunch"), later())]);
  expect(await screen.findByText("lunch subject")).toBeVisible();
  await waitFor(() => expect(save).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ source: mailOf("lunch").source }), null, expect.any(Function)));
  openMailMenu();
  // Always there, and it says so when nothing is snoozed.
  fireEvent.click(screen.getByRole("menuitem", { name: "Snoozed" }));
  expect(await screen.findByText("Nothing is snoozed.")).toBeVisible();
});
