/**
 * The Overview's new surfaces: the "…" menu on each card, the Reminders timeline, the signal lines
 * and the one-time "How far back should One look?" choice. Each action only calls what the screen's
 * owner hands in; nothing here sends, completes or changes an email.
 */

import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailBriefSections, type MailBriefSectionsProps } from "@/components/gmail/mail-brief";
import type { AttentionItem, BriefReminder, MailBrief } from "@/lib/mail/mail-brief-client";
import { reminderRows, type ReminderRow } from "@/lib/mail/mail-reminder-model";
import type { BriefPart } from "@/lib/mail/use-mail-brief";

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
      add: vi.fn(async () => undefined),
      openEmail: vi.fn(),
    },
    card: {
      snooze: vi.fn(async () => undefined),
      dismiss: vi.fn(async () => undefined),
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
      receiptUpdates={[]}
      ownerInitial="N"
      draftBusy={null}
      draftFailure={null}
      onWhy={vi.fn()}
      onDraft={vi.fn()}
      onOpenReceipt={vi.fn()}
      onOpenFollowups={vi.fn()}
      onRetry={vi.fn()}
      onReconnect={vi.fn()}
      onUnlock={vi.fn()}
      inlineSuggestions
      now={NOW}
      cardActions={spies.card}
      reminders={{ rows: rows ?? reminderRows(brief.reminders, [], box, NOW), actions: spies.reminder, canWrite: true }}
      {...over}
    />,
  );
  return { ...view, spies };
}

describe("the order of the Overview", () => {
  it("is Needs your attention, then Reminders, then Recent updates", () => {
    mount({}, briefOf({ reminders: [suggestion("rem_a", "2026-12-20")] }));
    const headings = within(screen.getByTestId("mail-brief"))
      .getAllByRole("heading", { level: 2 })
      .map((heading) => heading.textContent);
    expect(headings).toEqual(["Needs your attention", "Reminders", "Recent updates"]);
  });

  it("has no Reminders section where the screen offers none, and no menu on the cards", () => {
    mount({ reminders: undefined, cardActions: undefined });
    expect(screen.queryByTestId("reminders-section")).toBeNull();
    expect(screen.queryByTestId("attention-more")).toBeNull();
  });
});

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

  it("shows Draft reply and Why this? on the face, and moves the menu into the detail", () => {
    mount();
    const one = screen.getByTestId("attention-card");
    expect(within(one).getByRole("button", { name: "Draft reply" })).toBeVisible();
    expect(within(one).getByTestId("why-this")).toBeVisible();
    expect(within(one).queryByTestId("attention-more")).toBeNull();
    expect(openDetail(one).getByTestId("attention-more")).toBeVisible();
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
    fireEvent.change(field, { target: { value: "2026-12-04T09:00" } });
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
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

  it("shows a save that fails, and leaves the card where it is", async () => {
    const { spies } = mount();
    spies.card.dismiss.mockRejectedValueOnce(new Error("That did not save. Try again."));
    fireEvent.click(openDetail().getByTestId("attention-more"));
    fireEvent.click(await screen.findByTestId("card-dismiss"));
    expect(await screen.findByRole("alert")).toHaveTextContent("That did not save. Try again.");
    expect(screen.getByTestId("attention-card")).toBeVisible();
  });
});

describe("Reminders", () => {
  const reminders = [suggestion("rem_a", "2026-12-20"), suggestion("rem_b", "2026-12-10", { title: "Offer reply due", kind: "deadline", reason: "Reply to the offer." })];

  it("is one compact timeline, nearest date first, with a date tile, the reason and View email", () => {
    mount({}, briefOf({ reminders }));
    const rows = screen.getAllByTestId("reminder-row");
    expect(rows.map((row) => within(row).getByRole("heading", { level: 3 }).textContent)).toEqual(["Offer reply due", "Passport expires"]);
    expect(within(rows[0]!).getByText("Reply to the offer.")).toBeVisible();
    expect(within(rows[0]!).getByTestId("reminder-view-email")).toBeVisible();
    expect(within(rows[0]!).getByTestId("reminder-remind")).toHaveTextContent("Remind me");
    expect(rows[0]!.textContent).toContain("10"); // the day on the date tile
    expect(screen.getByTestId("add-reminder")).toHaveTextContent("Add reminder");
  });

  it("puts the day of the reminder on the tile, and keeps the date of the event apart on the line above the title", () => {
    // The mail says 20 December; One suggests being reminded on 7 December.
    const early = suggestion("rem_e", "2026-12-20", { kind: "deadline", title: "Renewal deadline", remindOn: "2026-12-07" });
    mount({}, briefOf({ reminders: [early] }));
    const row = screen.getByTestId("reminder-row");
    expect(row.querySelector("span[aria-hidden='true']")?.textContent).toBe("Dec7");
    expect(within(row).getByTestId("reminder-kicker")).toHaveTextContent(/^Deadline .*20/);
    expect(within(row).getByTestId("reminder-suggested-time")).toHaveTextContent(/^Suggested reminder Dec 7, 9:00/);
  });

  it("shows the time the owner chose instead of a suggestion, and the owner's own reminder as theirs", () => {
    const at = new Date(2026, 11, 8, 15, 30);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at, effectiveAt: at };
    const mine: ReminderRow = { ...set, key: "own_1", title: "Call the bank", manual: true, kind: null, suggestion: null, reason: null, remindAt: null, effectiveAt: new Date(2026, 11, 9, 9, 0) };
    mount({}, briefOf({ reminders: [] }), [set, mine]);
    const [first, second] = screen.getAllByTestId("reminder-row");
    expect(first!.querySelector("span[aria-hidden='true']")?.textContent).toBe("Dec8");
    expect(within(first!).queryByTestId("reminder-suggested-time")).toBeNull();
    expect(within(first!).getByTestId("reminder-time")).toHaveTextContent("Dec 8, 3:30");
    expect(within(second!).getByTestId("reminder-kicker")).toHaveTextContent("Your reminder");
    expect(within(second!).queryByTestId("reminder-suggested-time")).toBeNull();
  });

  it("says where a date moved from when a later email changed it, and says nothing otherwise", () => {
    const moved = suggestion("rem_m", "2026-12-21", {
      kind: "delivery",
      title: "Delivery of the shelving order",
      revised: { from: "2026-12-16", fromText: "16 Dec 2026" },
    });
    mount({}, briefOf({ reminders: [moved, suggestion("rem_p", "2026-12-24", { title: "Plain date" })] }));
    const [first, second] = screen.getAllByTestId("reminder-row");
    expect(within(first!).getByTestId("reminder-revised")).toHaveTextContent(/^Moved from .*16.* by a later email\.$/);
    expect(within(second!).queryByTestId("reminder-revised")).toBeNull();
  });

  it("says plainly when there is nothing yet", () => {
    mount({}, briefOf({ reminders: [] }));
    expect(screen.getByTestId("reminders-empty")).toBeVisible();
    expect(screen.getByTestId("add-reminder")).toBeVisible();
  });

  it("shows four and the true count behind Show all", () => {
    const many = ["01", "02", "03", "04", "05", "06"].map((n) => suggestion(`rem_${n}`, `2026-12-${10 + Number(n)}`, { title: `Date ${n}` }));
    mount({}, briefOf({ reminders: many }));
    expect(screen.getAllByTestId("reminder-row")).toHaveLength(4);
    fireEvent.click(screen.getByRole("button", { name: "Show all 6" }));
    expect(screen.getAllByTestId("reminder-row")).toHaveLength(6);
  });

  it("sets the suggested time in two taps", async () => {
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

  it("shows a set reminder's time, and lets the owner change, snooze or dismiss it", async () => {
    const at = new Date(2026, 11, 9, 9, 0);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at };
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }), [set]);
    expect(screen.getByTestId("reminder-time")).toHaveTextContent(/Dec 9/);
    fireEvent.click(screen.getByTestId("reminder-more"));
    expect(await screen.findByTestId("reminder-change")).toBeVisible();
    expect(screen.getByTestId("reminder-snooze")).toBeVisible();
    fireEvent.click(screen.getByTestId("reminder-snooze"));
    fireEvent.click(await screen.findByTestId("when-tomorrow"));
    await waitFor(() => expect(spies.reminder.set).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" }), new Date(2026, 11, 6, 9, 0)));
  });

  it("opens Change reminder from the time on a row, and the list of choices from the ... control", async () => {
    const at = new Date(2026, 11, 9, 9, 0);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at };
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }), [set]);

    fireEvent.click(screen.getByTestId("reminder-time"));
    expect(await screen.findByRole("heading", { name: "Change reminder" })).toBeVisible();
    expect(screen.getByTestId("when-suggested")).toBeVisible();
    expect(screen.queryByTestId("reminder-snooze")).toBeNull();
    fireEvent.click(screen.getByTestId("when-suggested"));
    await waitFor(() => expect(spies.reminder.set).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" }), new Date(2026, 11, 10, 9, 0)));
  });

  it("keeps Manage reminder behind the ... control", async () => {
    const at = new Date(2026, 11, 9, 9, 0);
    const set: ReminderRow = { ...reminderRows([reminders[1]!], [], box, NOW)[0]!, remindAt: at };
    mount({}, briefOf({ reminders: [reminders[1]!] }), [set]);

    fireEvent.click(screen.getByTestId("reminder-more"));
    expect(await screen.findByRole("heading", { name: "Manage reminder" })).toBeVisible();
    expect(screen.getByTestId("reminder-change")).toBeVisible();
    expect(screen.getByTestId("reminder-snooze")).toBeVisible();
  });

  it("dismisses a reminder", async () => {
    const { spies } = mount({}, briefOf({ reminders: [reminders[1]!] }));
    fireEvent.click(screen.getByTestId("reminder-more"));
    fireEvent.click(await screen.findByTestId("reminder-dismiss"));
    await waitFor(() => expect(spies.reminder.dismiss).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b" })));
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
    fireEvent.click(screen.getByTestId("reminder-view-email"));
    expect(spies.reminder.openEmail).toHaveBeenCalledWith(expect.objectContaining({ key: "rem_b", source: sid("rem_b") }));
  });
});

describe("Recent updates", () => {
  it("offers View email and Thank them, in a compact list", () => {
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
    expect(within(row).getByRole("button", { name: "Thank Priya" })).toBeVisible();
    fireEvent.click(within(row).getByRole("button", { name: "View email" }));
    expect(onWhy).toHaveBeenCalledWith({ title: "Proposal approved", reason: "Scope confirmed.", evidence: [update.evidence[0]], openFirst: true });
  });
});

describe("How far back should One look?", () => {
  const needing = briefOf({ attention: [], window: { days: null, needed: true } });

  it("is asked once, with 7 days chosen and no label on it, and nothing else on the screen", () => {
    const onChoose = vi.fn();
    mount({ scanWindow: { onChoose, updating: false } }, needing);
    expect(screen.getByText("How far back should One look?", { selector: "legend" })).toBeVisible();
    const radios = screen.getAllByRole("radio");
    expect(radios.map((radio) => (radio as HTMLInputElement).value)).toEqual(["1", "7", "30", "90"]);
    expect(radios.map((radio) => (radio as HTMLInputElement).checked)).toEqual([false, true, false, false]);
    expect(screen.queryByText("Recommended")).toBeNull();
    expect(screen.getByLabelText("Last 24 hours")).toBeVisible();
    expect(screen.queryByTestId("reminders-section")).toBeNull();
    expect(screen.queryByText("Needs your attention")).toBeNull();
    fireEvent.click(screen.getByTestId("scan-window-continue"));
    expect(onChoose).toHaveBeenCalledWith(7);
  });

  it("takes the length the owner picks, and waits while it is being applied", () => {
    const onChoose = vi.fn();
    const { rerender } = mount({ scanWindow: { onChoose, updating: false } }, needing);
    fireEvent.click(screen.getByLabelText("Last 30 days"));
    fireEvent.click(screen.getByTestId("scan-window-continue"));
    expect(onChoose).toHaveBeenCalledWith(30);
    rerender(
      <MailBriefSections
        brief={part(needing)}
        receiptUpdates={[]}
        ownerInitial="N"
        draftBusy={null}
        draftFailure={null}
        onWhy={vi.fn()}
        onDraft={vi.fn()}
        onOpenReceipt={vi.fn()}
        onOpenFollowups={vi.fn()}
        onRetry={vi.fn()}
        onReconnect={vi.fn()}
        onUnlock={vi.fn()}
        scanWindow={{ onChoose, updating: true }}
      />,
    );
    expect(screen.getByTestId("scan-window-continue")).toBeDisabled();
    expect(onChoose).toHaveBeenCalledTimes(1);
  });

  it("is never asked of a mailbox that already has a window", () => {
    mount({ scanWindow: { onChoose: vi.fn(), updating: false } }, briefOf({ window: { days: 21, needed: false } }));
    expect(screen.queryByTestId("scan-window")).toBeNull();
    expect(screen.getByText("Needs your attention")).toBeVisible();
  });
});
