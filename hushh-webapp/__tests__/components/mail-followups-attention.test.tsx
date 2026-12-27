/**
 * The Overview lists each request once: what the owner has to do under Needs your attention, with one count
 * everywhere, and what someone else has to do in the Follow-ups tab.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { PrivateMailOverview } from "@/components/gmail/private-mail-overview";
import { needsOwner } from "@/lib/mail/mail-followup-model";
import type { PrivateMailAccount } from "@/lib/services/private-google-connections";

vi.mock("@/lib/services/mail-followups-service", () => ({
  MailFollowupsService: { folderCounts: async () => ({ drafts: 0 }), open: vi.fn(), draftAhead: vi.fn(), conversationAhead: vi.fn() },
}));
const session = vi.hoisted(() => ({
  brief: undefined as unknown, briefUpdating: false, briefError: false, retryBrief: vi.fn(),
  mailItems: [] as unknown[], attentionCounts: {}, choose: vi.fn(), viewAll: false, lanes: [] as unknown[],
}));
vi.mock("@/lib/mail/private-mail-session", () => ({ usePrivateMailSession: () => session }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({
  useVault: () => ({ isVaultUnlocked: true, vaultKey: "key", vaultOwnerToken: "token" }),
}));
const toasts = vi.hoisted(() => ({ show: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(toasts.show, { error: vi.fn(), success: vi.fn(), dismiss: vi.fn() }) }));
const setStatus = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
const restoreMail = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
const decide = vi.hoisted(() => vi.fn(async (..._args: unknown[]) => ({ success: true })));
vi.mock("@/lib/services/todo-list-pkm-service", () => ({ TodoListPkmService: { decideMailItem: decide, setStatus, restoreMail, load: async () => ({ tasks: session.mailItems }) } }));

const box = { account: "acct", connection: "cred", address: "me@example.com" };
const mailbox = { accountId: "acct", credentialId: "cred", email: "me@example.com" } as unknown as PrivateMailAccount;
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const card = (id: string, title: string) => {
  const evidence = [{ sourceId: sid(id), from: "Priya Rao", on: "2026-12-18", direction: "received", quote: `Please ${title}.` }];
  return {
    id, kind: "reply", title, reason: `Priya asked: ${title}.`, context: null, person: "Priya Rao", due: null, term: null,
    action: { kind: "draft_reply", sourceId: sid(id), draft: null }, evidence,
    obligations: [{ id, kind: "reply", title, reason: title, due: null, term: null, status: "open", evidence, resolution: null }],
  };
};
const tracked = (id: string, over: object = {}, status = "pending") => ({
  id, title: `Tracked ${id}`, sourceAgent: "gmail", status, revision: 1, createdAt: "2026-12-20T09:00:00Z",
  mailFollowup: {
    account: box.account, connection: box.connection, source_kind: "mail_thread", key: id.padEnd(64, "c"), thread: sid(id), source: sid(id),
    title: `Tracked ${id}`, participant: "Morgan Lee", debtor: "morgan@example.test", waiting_on: "owner", fulfilment: "A reply",
    quote: "Please reply.", document: null, promised_wording: null, ...over,
  },
});
const brief = (attention: unknown[]) => ({
  account: "acct", generatedAt: "2026-12-22T09:00:00Z", attention, updates: [], reminders: [], coverage: { messages: 9, mayBePartial: false },
});
const noop = () => undefined;

type View = "overview" | "followups";
const at = (view: View) => <PrivateMailOverview mailbox={mailbox} view={view} onReconnect={noop} onUnlock={noop} />;
let page: ReturnType<typeof render>;
const mount = (view: View = "overview") => (page = render(at(view)));
/** Both tabs are drawn from one page, so opening the other one reads nothing. */
const open = (view: View) => page.rerender(at(view));
const region = (name: string) => {
  open(name === "Follow-ups" ? "followups" : "overview");
  return within(screen.getByRole("region", { name }));
};
const listed = (name: string, list: string) => {
  const found = region(name).queryByTestId(list);
  return found ? [...found.children].map((row) => (row.querySelector("[data-testid=attention-title], h4") ?? row).textContent) : [];
};
const needed = () => listed("Needs your attention", "attention-list");
const moving = () => listed("Follow-ups", "followups-list");
const waits = (id: string, title: string) => {
  const promise = card(id, title);
  return { ...promise, kind: "follow_up", action: { ...promise.action, kind: "draft_followup" }, obligations: [{ ...promise.obligations[0]!, kind: "follow_up" }] };
};
/** The banner, the number the badge and the dashboard say, and the rows. */
function says(count: number) {
  open("overview");
  expect(screen.getByRole("heading", { name: count === 1 ? "1 email needs you" : `${count} emails need you` })).toBeVisible();
  expect(needed()).toHaveLength(count);
  expect(needsOwner((session.brief as { attention: never[] }).attention, session.mailItems as never[], box, new Date())).toBe(count);
}

beforeEach(() => {
  vi.clearAllMocks();
  Object.assign(session, { brief: brief([card("one", "Send the invoice"), card("two", "Confirm the date")]), briefError: false, mailItems: [] });
});
afterEach(cleanup);

it("says one number everywhere, and shows that many rows", async () => {
  session.brief = brief([card("one", "Send the invoice"), waits("wait", "Revised floor plan"), card("two", "Confirm the date")]);
  session.mailItems = [tracked("three"), tracked("four", { waiting_on: "participant" })];
  mount();
  says(3);
  expect(needed()).toEqual(["Send the invoice", "Confirm the date", "Tracked three"]);
  expect(moving()).toEqual(["Revised floor plan", "Tracked four"]);
  expect(region("Follow-ups").getByRole("heading", { name: "In progress 2" })).toBeVisible();
  // The saved ones were read: nothing moves.
  await act(async () => undefined);
  says(3);
  expect(moving()).toHaveLength(2);
});

it("lists a request One already tracks once, whatever became of it", () => {
  const same = { automatic: true, source: sid("one"), quote: "Please Send the invoice." };
  for (const status of ["pending", "done", "deleted"]) {
    session.mailItems = [tracked("auto", same, status)];
    mount();
    says(status === "pending" ? 2 : 1);
    expect(moving()).toEqual([]);
    cleanup();
  }
  // Moved to In progress by hand, it is not the owner's next step now.
  session.mailItems = [tracked("auto", { ...same, manualColumn: "In Progress" })];
  mount();
  says(1);
  expect(moving()).toEqual(["Tracked auto"]);
});

it("marks what One tracks for a card done from its menu, and takes it back", async () => {
  const saved = tracked("auto", { automatic: true, source: sid("one"), quote: "Please Send the invoice." });
  session.mailItems = [saved];
  setStatus.mockImplementationOnce(async () => { session.mailItems = [{ ...saved, status: "done", revision: 2 }]; return { success: true }; });
  restoreMail.mockImplementationOnce(async () => { session.mailItems = [{ ...saved, revision: 3 }]; return { success: true }; });
  mount();
  await act(async () => undefined);
  fireEvent.click(screen.getByRole("button", { name: "More for Confirm the date" }));
  // Nothing is tracked for this one, so there is nothing to mark.
  expect(within(await screen.findByRole("dialog")).queryByTestId("card-done")).toBeNull();
  fireEvent.keyDown(document.activeElement!, { key: "Escape" });
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: "More for Send the invoice" }));
  fireEvent.click(await screen.findByTestId("card-done"));
  await waitFor(() => expect(setStatus).toHaveBeenCalledWith(expect.objectContaining({ task: expect.objectContaining({ id: "auto" }), status: "done" })));
  await waitFor(() => expect(needed()).toEqual(["Confirm the date"]));
  expect(region("Follow-ups").getByRole("button", { name: "Done 1" })).toBeVisible();
  await act(async () => (toasts.show.mock.lastCall![1] as { action: { onClick: () => void } }).action.onClick());
  await waitFor(() => expect(needed()).toEqual(["Send the invoice", "Confirm the date"]));
});

it("dismisses an email that waits on someone else at once, and takes it back", async () => {
  session.brief = brief([card("one", "Send the invoice"), waits("wait", "Revised floor plan")]);
  mount();
  fireEvent.click(region("Follow-ups").getByRole("button", { name: "More for Revised floor plan" }));
  await act(async () => { fireEvent.click(await screen.findByTestId("card-dismiss")); });
  expect(moving()).toEqual([]);
  says(1);
  await waitFor(() => expect(decide).toHaveBeenCalledOnce());
  expect(decide.mock.calls[0]![1]).toMatchObject({ meta: { subject: "attention", item: "wait", state: "dismissed" }, status: "deleted" });
  act(() => (toasts.show.mock.lastCall![1] as { action: { onClick: () => void } }).action.onClick());
  await waitFor(() => expect(moving()).toEqual(["Revised floor plan"]));
});

it("shows the time of an email from the last day, the date of an older one, and only the day of an old finding", () => {
  vi.useFakeTimers({ toFake: ["Date"], now: new Date(2026, 11, 22, 9, 0) });
  try {
    const came = (id: string, title: string, at?: Date) => {
      const made = card(id, title);
      return { ...made, evidence: [{ ...made.evidence[0]!, ...(at && { at: at.toISOString() }) }] };
    };
    session.brief = brief([came("new", "Send the invoice", new Date(2026, 11, 21, 19, 57)), came("older", "Confirm the date", new Date(2026, 11, 20, 8, 15)), came("saved", "Pick a room")]);
    // Another request in each of the same emails, which the owner tracks.
    session.mailItems = ["new", "older", "saved"].map((id) => tracked(id, { quote: "Another request." }));
    mount();
    const shown = [...document.querySelectorAll("article footer time, article time")].map((time) => time.textContent!.replace(/\s/g, " "));
    expect([...new Set(shown)].sort()).toEqual(["7:57 PM", "Dec 18", "Dec 20"]);
  } finally {
    vi.useRealTimers();
  }
});

it("never says that nothing waits before the mail was checked", async () => {
  Object.assign(session, { brief: undefined });
  mount("followups");
  expect(screen.queryByText("Nothing is waiting on someone else.")).toBeNull();
  expect(screen.queryByRole("heading", { name: "Needs your attention" })).toBeNull();
  session.brief = brief([card("one", "Send the invoice")]);
  open("followups");
  expect(await screen.findByText("Nothing is waiting on someone else.")).toBeVisible();
});

it("shows each section in one tab only", () => {
  session.brief = brief([card("one", "Send the invoice"), waits("wait", "Revised floor plan")]);
  const names = () => screen.getAllByRole("heading", { level: 2 }).map((heading) => heading.textContent);
  mount();
  expect(names()).toEqual(expect.arrayContaining(["Needs your attention", "Reminders", "Recent updates"]));
  expect(names()).not.toContain("Follow-ups");
  open("followups");
  expect(names()).toEqual(["1 waiting on someone else", "Follow-ups"]);
});
