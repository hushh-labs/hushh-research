/**
 * The Overview's new surfaces: the "…" menu on each card, the Reminders timeline, the signal lines
 * and a just-connected mailbox that goes straight to the board. Each action only calls what the screen's
 * owner hands in; nothing here sends, completes or changes an email.
 */

import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";

import { MailBriefSections, type MailBriefSectionsProps } from "@/components/gmail/mail-brief";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";
import type { AttentionItem, BriefReminder, MailBrief } from "@/lib/mail/mail-brief-client";
import { zoneName } from "@/components/gmail/mail-brief-menu";
import { reminderRows, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import type { BriefPart } from "@/lib/mail/use-mail-brief";

const toasts = vi.hoisted(() => ({ show: vi.fn(), error: vi.fn() }));
vi.mock("sonner", () => ({ toast: Object.assign(toasts.show, { error: toasts.error, dismiss: vi.fn() }) }));

const calendar = vi.hoisted(() => ({ accounts: [] as object[], review: vi.fn(), execute: vi.fn() }));
vi.mock("next/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ user: { getIdToken: async () => "id" }, userId: "owner" }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({ vaultOwnerToken: "vault" }) }));
vi.mock("@/lib/calendar/use-calendar-connection-status", () => ({ useCalendarConnectionStatus: () => ({ status: { accounts: calendar.accounts }, loaded: true, error: null, refresh: vi.fn() }) }));
vi.mock("@/lib/services/google-calendar-service", async (original) => ({ ...await original<object>(), GoogleCalendarService: { reviewBoardBooking: calendar.review, executeProposal: calendar.execute } }));

afterEach(cleanup);

const box = { account: "acct", connection: "cred" };
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
// Saturday 5 December 2026, 10:00 local time.
const NOW = new Date(2026, 11, 5, 10, 0, 0, 0);

const evidence = (name: string) => ({
  sourceId: sid(name),
  from: "Maya Rao",
  on: "2026-12-01",
  direction: "received" as const,
  quote: "Please confirm by Friday",
});

function card(name: string, over: Partial<AttentionItem> = {}): AttentionItem {
  return {
    id: `att_${name}`,
    kind: "reply",
    title: `Task ${name}`,
    reason: "They asked.",
    context: null,
    person: "Maya Rao",
    due: null,
    term: null,
    action: { kind: "draft_reply", sourceId: sid(name), draft: null },
    evidence: [evidence(name)],
    obligations: [],
    ...over,
  };
}

const suggestion = (id: string, eventDate: string, over: Partial<BriefReminder> = {}): BriefReminder => ({
  id,
  kind: "expiry",
  title: "Passport expires",
  reason: "Your passport expires on this date.",
  person: "Passport Office",
  eventDate,
  dateText: eventDate,
  remindOn: eventDate,
  evidence: [evidence(id)],
  ...over,
});

const briefOf = (over: Partial<MailBrief> = {}): MailBrief => ({
  account: "acct",
  generatedAt: "2026-12-05T09:00:00.000Z",
  coverage: { messages: 12, windowDays: 7, mayBePartial: false },
  attention: [card("a")],
  updates: [],
  reminders: [],
  ...over,
});

const part = (data: MailBrief): BriefPart<MailBrief> => ({ status: "ready", data, error: null, refreshing: false, fetchedAt: NOW.getTime() });

function actions() {
  return {
    reminder: {
      set: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
      restore: vi.fn(async () => undefined),
      add: vi.fn(async () => undefined),
      openEmail: vi.fn(),
    },
    card: {
      snooze: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
      restore: vi.fn(async () => undefined),
      remindDue: vi.fn(async () => undefined),
      openEmail: vi.fn(),
    },
  };
}

function mount(over: Partial<MailBriefSectionsProps> = {}, brief: MailBrief = briefOf(), rows?: ReminderRow[]) {
  const spies = actions();
  const view = render(
    <MailBriefSections
      brief={part(brief)}
      draftBusy={null}
      draftFailure={null}
      onWhy={vi.fn()}
      onDraft={vi.fn()}
      onRetry={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
      now={NOW}
      cardActions={spies.card}
      reminders={{ rows: rows ?? reminderRows(brief.reminders, [], box, NOW), actions: spies.reminder, canWrite: true }}
      {...over}
    />,
  );
  return { ...view, spies };
}

describe("the order of the Overview", () => {
  it("opens with the verified input count before attention, reminders and recent updates", () => {
    mount({}, briefOf({ reminders: [suggestion("rem_a", "2026-12-20")] }));
    const headings = within(screen.getByTestId("mail-brief"))
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["1 email needs you", "Needs your attention", "Reminders", "Recent updates"]);
  });

  it("lists and counts only what the owner has to do", async () => {
    const items = [card("a"), card("w", { kind: "follow_up", obligations: [] }), card("b"), card("c"), card("d"), card("e")];
    mount({ attention: items }, briefOf({ attention: items }));
    const needs = within(screen.getByRole("region", { name: "Needs your attention" }));
    const says = (count: number) => {
      expect(screen.getByRole("heading", { name: `${count} emails need you` })).toBeVisible();
      expect(needs.getAllByTestId("attention-title")).toHaveLength(count);
    };
    fireEvent.click(needs.getByRole("button", { name: "Show all 5" }));
    says(5);
    expect(screen.queryByRole("region", { name: "Follow-ups" })).toBeNull();
    await dismiss("Task a");
    says(4);
  });

  it("puts what waits on someone else in the Follow-ups tab", async () => {
    const items = [card("a"), card("w", { kind: "follow_up", obligations: [] })];
    mount({ attention: items, view: "followups" }, briefOf({ attention: items }));
    const followups = within(screen.getByRole("region", { name: "Follow-ups" }));
    expect(followups.getAllByTestId("attention-title").map((title) => title.textContent)).toEqual(["Task w"]);
    await dismiss("Task w");
    expect(followups.getByText("Nothing is waiting on someone else.")).toBeVisible();
  });

  it("leaves mail folders, search and writing to the Inbox", () => {
    mount({ mailboxes: [{ connection: "cred" }] });
    expect(screen.queryByRole("group", { name: "Mail shortcuts" })).toBeNull();
    for (const name of ["Sent", "Drafts", "Compose", "Search mail"]) expect(screen.queryByRole("button", { name })).toBeNull();
  });

  it("has no Reminders section where the screen offers none, and no menu on the cards", () => {
    mount({ reminders: undefined, cardActions: undefined });
    expect(screen.queryByTestId("reminders-section")).toBeNull();
    expect(screen.queryByTestId("attention-more")).toBeNull();
  });
});

async function dismiss(title: string) {
  fireEvent.click(screen.getByRole("button", { name: `More for ${title}` }));
  await act(async () => { fireEvent.click(await screen.findByTestId("card-dismiss")); });
}

function openDetail(card = screen.getByTestId("attention-card")) {
  fireEvent.click(within(card).getByTestId("attention-open"));
  return within(screen.getByTestId("attention-detail"));
}

describe("the cards", () => {
  it("shows up to four cards, with the true count behind Show all", () => {
    const items = ["a", "b", "c", "d", "e", "f", "g"].map((name) => card(name));
    mount({ attention: items.slice(0, 6) }, briefOf({ attention: items }));
    expect(screen.getAllByTestId("attention-card")).toHaveLength(4);
    // The count is what is on the screen: six after the owner hid one, not the seven the brief holds.
    fireEvent.click(screen.getByRole("button", { name: "Show all 6" }));
    expect(screen.getAllByTestId("attention-card")).toHaveLength(6);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByTestId("attention-card")).toHaveLength(4);
  });

  it("shows one action and the dots on the row, and keeps everything else behind the dots", async () => {
    const onWhy = vi.fn();
    const { spies } = mount({ onWhy });
    const one = within(screen.getByTestId("attention-card"));
    expect(one.getAllByRole("button").map((button) => button.getAttribute("aria-label") ?? button.textContent)).toEqual(["View details: Task a", "Task a", "Draft reply", "More for Task a"]);
    fireEvent.click(one.getByTestId("attention-more"));
    fireEvent.click(await screen.findByRole("button", { name: "Why am I seeing this?" }));
    expect(onWhy).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ title: "Task a", reason: expect.any(String) }));
    fireEvent.click(one.getByTestId("attention-more"));
    fireEvent.click(await screen.findByRole("button", { name: "View conversation" }));
    expect(spies.card.openEmail).toHaveBeenCalledWith(expect.objectContaining({ id: "att_a" }));
  });

  it("says a star, an important mark or a reaction only as one quiet badge", () => {
    const items = [
      card("star", { signals: { starred: true } }),
      card("imp", { signals: { important: true } }),
      card("react", { signals: { reaction: { emoji: "👍", by: "Maya Rao" } } }),
    ];
    mount({ attention: items }, briefOf({ attention: items }));
    const lines = screen.getAllByTestId("attention-card").map((card) => {
      const badge = openDetail(card).getByTestId("attention-badge").textContent;
      fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /close/i }));
      return badge;
    });
    expect(lines).toEqual(["Starred", "Marked important", "Maya reacted 👍"]);
  });

  it("snoozes from the menu with a ready time, or one the owner picks", async () => {
    const { spies } = mount();
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-snooze"));
    expect(await screen.findByText("Later today")).toBeVisible();
    expect(screen.getByText("Tomorrow")).toBeVisible();
    expect(screen.getByText("Next week")).toBeVisible();
    fireEvent.click(screen.getByTestId("when-tomorrow"));
    await waitFor(() => expect(spies.card.snooze).toHaveBeenCalledTimes(1));
    expect(spies.card.snooze).toHaveBeenCalledWith(expect.objectContaining({ id: "att_a" }), new Date(2026, 11, 6, 9, 0));
  });

  it("snoozes to a chosen date and time, and refuses a time that has passed", async () => {
    const { spies } = mount();
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-snooze"));
    fireEvent.click(await screen.findByTestId("when-custom"));
    const field = await screen.findByLabelText("Date and time");
    expect(field).toHaveAccessibleDescription(`Times are in ${zoneName(new Date(2026, 11, 4))}.`);
    fireEvent.change(field, { target: { value: "2026-12-04T09:00" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent("Choose a time that has not passed.");
    fireEvent.change(field, { target: { value: "2026-12-12T15:30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(spies.card.snooze).toHaveBeenCalledTimes(1));
    expect(spies.card.snooze).toHaveBeenCalledWith(expect.objectContaining({ id: "att_a" }), new Date(2026, 11, 12, 15, 30));
  });

  it("dismisses without marking anything done, and says so", async () => {
    const { spies } = mount();
    fireEvent.click(openDetail().getByTestId("attention-more"));
    const dismiss = await screen.findByTestId("card-dismiss");
    expect(dismiss).toHaveTextContent("This does not mark it done.");
    fireEvent.click(dismiss);
    await waitFor(() => expect(spies.card.dismiss).toHaveBeenCalledTimes(1));
    expect(spies.card.snooze).not.toHaveBeenCalled();
  });

  it("offers a reminder for the due date only while the date is ahead, never later than it", async () => {
    const due = card("due", { due: { date: "2026-12-06", role: "due", label: "Due 6 December" } });
    const { spies } = mount({ attention: [due] }, briefOf({ attention: [due] }));
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-remind"));
    // The morning before has gone, so the morning of the due date, then ready times not after it.
    expect(await screen.findByText("Suggested")).toBeVisible();
    expect(screen.getByTestId("when-later_today")).toBeVisible();
    expect(screen.queryByTestId("when-next_week")).toBeNull();
    fireEvent.click(screen.getByTestId("when-suggested"));
    await waitFor(() => expect(spies.card.remindDue).toHaveBeenCalledTimes(1));
    expect(spies.card.remindDue).toHaveBeenCalledWith(expect.objectContaining({ id: "att_due" }), new Date(2026, 11, 6, 9, 0));
  });

  it("offers no due-date reminder for a card with none, or one already past", async () => {
    const past = card("past", { due: { date: "2026-12-01", role: "due", label: "Due 1 December" } });
    mount({ attention: [past] }, briefOf({ attention: [past] }));
    fireEvent.click(openDetail().getByTestId("attention-more"));
    await screen.findByTestId("card-snooze");
    expect(screen.queryByTestId("card-remind")).toBeNull();
  });

  it("opens the email from the menu", async () => {
    const { spies } = mount();
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-open-email"));
    expect(spies.card.openEmail).toHaveBeenCalledWith(expect.objectContaining({ id: "att_a" }));
  });

  it("dismisses from the menu, lowers the count with it, and offers Undo", async () => {
    const items = ["a", "b"].map((name) => card(name));
    const { spies } = mount({ attention: items }, briefOf({ attention: items }));
    await dismiss("Task a");
    expect(screen.getAllByTestId("attention-title").map((row) => row.textContent)).toEqual(["Task b"]);
    expect(screen.getByRole("heading", { name: "1 email needs you" })).toBeVisible();
    await waitFor(() => expect(screen.getByRole("heading", { name: "Needs your attention" })).toHaveFocus());
    expect(spies.card.dismiss).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "att_a" }));
    const [text, options] = toasts.show.mock.lastCall as unknown as [string, { action: { label: string; onClick: () => void } }];
    expect([text, options.action.label]).toEqual(["Dismissed: Task a", "Undo"]);
    options.action.onClick();
    await waitFor(() => expect(screen.getAllByTestId("attention-card")).toHaveLength(2));
    expect(spies.card.restore).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: "att_a" }), expect.any(Function));
  });

  it("does not save while the vault is locked, and says how to carry on", async () => {
    const onUnlock = vi.fn();
    const { spies } = mount({ onUnlock, reminders: { rows: [], actions: actions().reminder, canWrite: false } });
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-dismiss"));
    expect(await screen.findByRole("alert")).toHaveTextContent("Unlock your vault to save this.");
    expect(spies.card.dismiss).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Unlock" }));
    expect(onUnlock).toHaveBeenCalledOnce();
  });

  it("shows a save that fails, and puts the card back", async () => {
    const { spies } = mount();
    spies.card.dismiss.mockRejectedValueOnce(new Error("That did not save. Try again."));
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-dismiss"));
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("That did not save. Try again.", expect.anything()));
    expect(await screen.findByTestId("attention-card")).toBeInTheDocument();
  });
});

describe("Reminders", () => {
  // The calendar window loads on demand. Loading it first keeps a slow machine out of the waits below.
  beforeAll(async () => { await import("@/components/gmail/mail-reminder-calendar"); }, 30_000);

  const reminders = [suggestion("rem_a", "2026-12-20"), suggestion("rem_b", "2026-12-10", { title: "Offer reply due", kind: "deadline", reason: "Reply to the offer." })];

  const openRow = (row = screen.getAllByTestId("reminder-row")[0]!) => {
    fireEvent.click(within(row).getByTestId("reminder-open"));
    return within(row);
  };

  it("is two lines a row, nearest first, with the bell always in reach and the rest on a tap", () => {
    mount({}, briefOf({ reminders }));
    const rows = screen.getAllByTestId("reminder-row");
    expect(rows.map((row) => row.querySelector("[data-slot=title]")!.textContent)).toEqual(["Offer reply due", "Passport expires"]);
    const row = within(rows[0]!);
    expect(row.getByTestId("reminder-kicker")).toHaveTextContent(/^Deadline .*10/);
    expect(row.getByRole("button", { name: "Remind me about Offer reply due" })).toBeVisible();
    expect(row.getByRole("button", { name: "Dismiss Offer reply due" })).toBeVisible();
    expect(row.queryByTestId("reminder-calendar")).toBeNull();
    expect(row.queryByText("Reply to the offer.")).toBeNull();
    openRow(rows[0]!);
    expect(row.getByText("Reply to the offer.")).toBeVisible();
    expect(row.getByTestId("reminder-view-email")).toBeVisible();
    expect(row.getByRole("button", { name: "Add Offer reply due to your calendar" })).toBeVisible();
  });

  it("offers to connect Calendar when it is not, and otherwise asks for a review before anything is added", async () => {
    mount({}, briefOf({ reminders: [suggestion("rem_far", "2099-12-10", { title: "Offer reply due" })] }));
    const ask = () => fireEvent.click(screen.getByTestId("reminder-calendar"));
    openRow();
    ask();
    expect(await screen.findByTestId("reminder-connect-calendar")).toHaveAttribute("href", "/one/calendar");
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    calendar.accounts = [{ account_id: "default", google_email: "alex@example.test", connected: true, access_level: "manage" }];
    ask();
    expect(await screen.findByRole("heading", { name: "Add to calendar" })).toBeVisible();
    expect(screen.getByLabelText("Title")).toHaveValue("Offer reply due");
    expect(screen.getByLabelText("Date")).toHaveValue("2099-12-10");
    expect(screen.queryByLabelText("Guests")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Review" }));
    await waitFor(() => expect(calendar.review).toHaveBeenCalledWith(expect.objectContaining({ title: "Offer reply due", attendees: [], location: "", meetingType: "phone", reviewFirst: true })));
    expect(calendar.execute).not.toHaveBeenCalled();
    calendar.accounts = [];
  });

  it("opens the calendar at the time the email states", async () => {
    calendar.accounts = [{ account_id: "default", google_email: "alex@example.test", connected: true, access_level: "manage" }];
    const quote = "Your interview is on 10 December 2099 from 2:15 to 3 PM";
    mount({}, briefOf({ reminders: [suggestion("rem_far", "2099-12-10", { kind: "event", dateText: "10 December 2099", evidence: [{ ...evidence("rem_far"), quote }] })] }));
    openRow();
    fireEvent.click(screen.getByTestId("reminder-calendar"));
    expect(await screen.findByLabelText("Date")).toHaveValue("2099-12-10");
    expect(screen.getByLabelText("Start")).toHaveValue("14:15");
    expect(screen.getByLabelText("End")).toHaveValue("15:00");
    calendar.accounts = [];
  });

  it("keeps the date of the event apart from the time One suggests", () => {
    // The mail says 20 December; One suggests being reminded on 7 December.
    const early = suggestion("rem_e", "2026-12-20", { kind: "deadline", title: "Renewal deadline", remindOn: "2026-12-07" });
    mount({}, briefOf({ reminders: [early] }));
    const row = openRow();
    expect(row.getByTestId("reminder-kicker")).toHaveTextContent(/^Deadline .*20/);
    expect(row.getByTestId("reminder-suggested-time")).toHaveTextContent(/^Suggested reminder Dec 7, 9:00/);
  });

  it("shows the time the owner chose instead of a suggestion, and the owner's own reminder as theirs", () => {
    const at = new Date(2026, 11, 8, 15, 30);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at, effectiveAt: at };
    const mine: ReminderRow = { ...set, key: "own_1", title: "Call the bank", manual: true, kind: null, suggestion: null, reason: null, remindAt: null, effectiveAt: new Date(2026, 11, 9, 9, 0) };
    mount({}, briefOf({ reminders: [] }), [set, mine]);
    const rows = screen.getAllByTestId("reminder-row");
    const [first, second] = [openRow(rows[0]), openRow(rows[1])];
    expect(first.queryByTestId("reminder-suggested-time")).toBeNull();
    expect(first.getByTestId("reminder-time")).toHaveTextContent("Dec 8, 3:30");
    expect(second.getByTestId("reminder-kicker")).toHaveTextContent(/^Your reminder .*10/);
    expect(second.queryByTestId("reminder-suggested-time")).toBeNull();
  });

  it("says where a date moved from when a later email changed it, and says nothing otherwise", () => {
    const moved = suggestion("rem_m", "2026-12-21", {
      kind: "delivery",
      title: "Delivery of the shelving order",
      revised: { from: "2026-12-16", fromText: "16 Dec 2026" },
    });
    mount({}, briefOf({ reminders: [moved, suggestion("rem_p", "2026-12-24", { title: "Plain date" })] }));
    const [first, second] = screen.getAllByTestId("reminder-row").map((row) => openRow(row));
    expect(first!.getByTestId("reminder-revised")).toHaveTextContent(/^Moved from .*16.* by a later email\.$/);
    expect(second!.queryByTestId("reminder-revised")).toBeNull();
  });

  it("says plainly when there is nothing yet", () => {
    mount({}, briefOf({ reminders: [] }));
    expect(screen.getByTestId("reminders-empty")).toBeVisible();
    expect(screen.getByTestId("add-reminder")).toBeVisible();
  });

  it("shows five and offers the rest once, from the heading", () => {
    const many = ["01", "02", "03", "04", "05", "06"].map((n) => suggestion(`rem_${n}`, `2026-12-${10 + Number(n)}`, { title: `Date ${n}` }));
    mount({}, briefOf({ reminders: many }));
    const section = within(screen.getByTestId("reminders-section"));
    // Show all closes the heading, where Clear all sits in Recent updates.
    expect(section.getAllByRole("button").slice(0, 2).map((button) => button.textContent)).toEqual(["Add reminder", "Show all 6"]);
    expect(section.queryByText(/^Showing|^Show more/)).toBeNull();
    expect(screen.getAllByTestId("reminder-row")).toHaveLength(5);
    fireEvent.click(section.getByRole("button", { name: "Show all 6" }));
    expect(screen.getAllByTestId("reminder-row")).toHaveLength(6);
    fireEvent.click(section.getByRole("button", { name: "Show fewer" }));
    expect(screen.getAllByTestId("reminder-row")).toHaveLength(5);
  });

  it("sets the suggested time from the bell", async () => {
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }));
    fireEvent.click(screen.getByTestId("reminder-remind"));
    fireEvent.click(await screen.findByTestId("when-suggested"));
    await waitFor(() => expect(spies.reminder.set).toHaveBeenCalledTimes(1));
    expect(spies.reminder.set).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b", date: "2026-12-10" }), new Date(2026, 11, 10, 9, 0));
  });

  it("never offers a time after the date the reminder is about", async () => {
    const soon = suggestion("rem_s", "2026-12-06", { remindOn: "2026-12-06" });
    mount({}, briefOf({ reminders: [soon] }));
    fireEvent.click(screen.getByTestId("reminder-remind"));
    await screen.findByTestId("when-suggested");
    expect(screen.getByTestId("when-later_today")).toBeVisible();
    // Tomorrow 9:00 is the suggested time already, so it is not listed twice.
    expect(screen.queryByTestId("when-tomorrow")).toBeNull();
    expect(screen.queryByTestId("when-next_week")).toBeNull();
  });

  it("changes or puts off a set reminder from the bell", async () => {
    const at = new Date(2026, 11, 9, 9, 0);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at };
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }), [set]);

    expect(screen.getByTestId("reminder-time")).toBeVisible();
    fireEvent.click(screen.getByTestId("reminder-remind"));
    expect(await screen.findByRole("heading", { name: "Change reminder" })).toBeVisible();
    expect(screen.getByTestId("when-suggested")).toBeVisible();
    expect(screen.getByTestId("when-tomorrow")).toBeVisible();
    fireEvent.click(screen.getByTestId("when-suggested"));
    await waitFor(() => expect(spies.reminder.set).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" }), new Date(2026, 11, 10, 9, 0)));
    // It names the reminder, and Undo gives back the time it had.
    await waitFor(() => expect(toasts.show.mock.lastCall?.[0]).toMatch(/^Reminder set for .+: Offer reply due$/));
    const [, options] = toasts.show.mock.lastCall as unknown as [string, { action: { label: string; onClick: () => void } }];
    expect(options.action.label).toBe("Undo");
    options.action.onClick();
    await waitFor(() => expect(spies.reminder.restore).toHaveBeenLastCalledWith(expect.objectContaining({ key: "rem_b", remindAt: at }), expect.any(Function)));
  });

  it("takes no reminder back once the vault was locked", async () => {
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }));
    fireEvent.click(screen.getByTestId("reminder-remind"));
    fireEvent.click(await screen.findByTestId("when-tomorrow"));
    await waitFor(() => expect(toasts.show.mock.lastCall?.[0]).toMatch(/^Reminder set for /));
    const [, options] = toasts.show.mock.lastCall as unknown as [string, { action: { onClick: () => void } }];
    advanceVaultSessionEpoch();
    options.action.onClick();
    await waitFor(() => expect(toasts.error).toHaveBeenCalledWith("Couldn’t undo that. Your session changed in between.", expect.anything()));
    expect(spies.reminder.restore).not.toHaveBeenCalled();
  });

  it("starts a change at the time that is set, ticks it, and can take it off again", async () => {
    const at = new Date(2026, 11, 8, 15, 30);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at };
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }), [set]);
    const bell = () => fireEvent.click(screen.getByRole("button", { name: /^Reminder set for Dec 8, 3:30.PM\. Change or remove it: Offer reply due$/ }));
    bell();
    const custom = await screen.findByTestId("when-custom");
    expect(screen.getByText(`Times are in ${zoneName(at)}.`)).toBeVisible();
    expect(custom).toHaveAttribute("aria-current", "true");
    expect(custom).toHaveTextContent(/Dec 8, 3:30/);
    fireEvent.click(custom);
    expect(await screen.findByLabelText("Date and time")).toHaveValue("2026-12-08T15:30");
    fireEvent.click(screen.getByRole("button", { name: "Remove reminder" }));
    expect(spies.reminder.restore).toHaveBeenLastCalledWith(expect.objectContaining({ key: "rem_b", remindAt: null }));
    const [text, options] = toasts.show.mock.lastCall as unknown as [string, { action: { onClick: () => void } }];
    expect(text).toBe("Reminder removed: Offer reply due");
    options.action.onClick();
    await waitFor(() => expect(spies.reminder.restore).toHaveBeenLastCalledWith(expect.objectContaining({ key: "rem_b", remindAt: at }), expect.any(Function)));
  });

  it("dismisses in one tap, offers Undo, and puts it back when the save fails", async () => {
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }));
    const dismiss = () => fireEvent.click(screen.getByTestId("reminder-dismiss"));
    dismiss();
    expect(screen.queryByTestId("reminder-row")).toBeNull();
    expect(spies.reminder.dismiss).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" }));
    const [text, options] = toasts.show.mock.lastCall as unknown as [string, { action: { label: string; onClick: () => void } }];
    expect([text, options.action.label]).toEqual(["Reminder dismissed: Offer reply due", "Undo"]);
    options.action.onClick();
    expect(await screen.findByTestId("reminder-row")).toBeVisible();
    expect(spies.reminder.restore).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" }), expect.any(Function));
    spies.reminder.dismiss.mockRejectedValueOnce(new Error("That did not save. Try again."));
    dismiss();
    expect(await screen.findByTestId("reminder-row")).toBeVisible();
    expect(toasts.error).toHaveBeenCalledWith("That did not save. Try again.", expect.anything());
  });

  it("adds a reminder the owner writes, with a date and time that have not passed", async () => {
    const { spies } = mount({}, briefOf({ reminders: [] }));
    fireEvent.click(screen.getByTestId("add-reminder"));
    const title = await screen.findByTestId("add-reminder-title");
    const save = screen.getByTestId("add-reminder-save");
    expect(save).toBeDisabled();
    fireEvent.change(title, { target: { value: "Call the bank" } });
    fireEvent.change(screen.getByTestId("add-reminder-date"), { target: { value: "2026-12-05" } });
    fireEvent.change(screen.getByTestId("add-reminder-time"), { target: { value: "09:00" } });
    // This morning has gone.
    expect(await screen.findByText("Choose a time that has not passed.")).toBeVisible();
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByTestId("add-reminder-date"), { target: { value: "2026-12-12" } });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(spies.reminder.add).toHaveBeenCalledTimes(1));
    expect(spies.reminder.add).toHaveBeenCalledWith({ title: "Call the bank", day: "2026-12-12", time: "09:00" });
  });

  it("opens the email behind a reminder", () => {
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }));
    fireEvent.click(openRow().getByTestId("reminder-view-email"));
    expect(spies.reminder.openEmail).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b", source: sid("rem_b") }));
  });
});

describe("Recent updates", () => {
  it("offers View conversation and Thank them, in a compact list", () => {
    const update = {
      id: "upd_1",
      kind: "approval" as const,
      title: "Proposal approved",
      line: "Scope confirmed.",
      person: "Priya Nair",
      on: "2026-12-02",
      action: { kind: "thank" as const, sourceId: sid("yes"), draft: null },
      evidence: [evidence("yes")],
    };
    const onWhy = vi.fn();
    mount({ onWhy }, briefOf({ updates: [update] }));
    const row = screen.getByTestId("update-row");
    fireEvent.click(within(row).getByTestId("update-open"));
    expect(within(row).getByRole("button", { name: "Thank Priya" })).toBeVisible();
    fireEvent.click(within(row).getByRole("button", { name: "View conversation" }));
    expect(onWhy).toHaveBeenCalledWith({ title: "Proposal approved", evidence: [update.evidence[0]], openFirst: true });
  });
});

describe("a mailbox that was just connected", () => {
  it("shows the board at once, with no question about how far back to look", () => {
    mount({}, briefOf({ attention: [], scanInProgress: true }));
    expect(screen.queryByText("How far back should One look?")).toBeNull();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.getByText("Needs your attention")).toBeVisible();
    expect(screen.getByText("One is looking over your mail")).toBeVisible();
  });
});
