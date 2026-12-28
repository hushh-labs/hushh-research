/**
 * Recent updates stays calm: what is there shows at once, nothing already drawn moves, a later check's finds
 * wait behind a button, one line per row, and everything the owner clears can be brought back.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { MailBriefSections, type MailBriefSectionsProps } from "@/components/gmail/mail-brief";
import type { MailBrief, UpdateItem } from "@/lib/mail/mail-brief-client";
import type { ReminderRow } from "@/lib/mail/mail-reminder-model";

type ToastOptions = { action?: { label: string; onClick: () => void } };
const toast = vi.hoisted(() => Object.assign(vi.fn((..._args: unknown[]) => undefined), { error: vi.fn(), dismiss: vi.fn() }));
vi.mock("sonner", () => ({ toast }));

const NOW = new Date(2026, 11, 22, 15, 0);
const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const day = (ago: number) => { const at = new Date(2026, 11, 22 - ago); return `${at.getFullYear()}-${String(at.getMonth() + 1).padStart(2, "0")}-${String(at.getDate()).padStart(2, "0")}`; };
const subjects = ["Parcel shipped", "Invoice received", "Meeting moved", "Booking changed", "Contract signed", "Refund issued", "Visa approved", "Rent raised", "Course opened", "Ticket closed", "Lease renewed", "Badge printed"];

function update(index: number, over: Partial<UpdateItem> = {}): UpdateItem {
  const on = over.on ?? day(0);
  return {
    id: `upd_${index}`, kind: "received", title: subjects[index] ?? `Subject${index} noted`, line: `Detail number ${index}.`, person: `Sender ${index}`, on,
    action: { kind: "none", sourceId: null, draft: null },
    evidence: [{ sourceId: sid(`m${index}`), from: `Sender ${index}`, on, direction: "received", quote: `Quote ${index}` }],
    ...over,
  };
}
const some = (count: number) => Array.from({ length: count }, (_, index) => update(index));

function view(updates: UpdateItem[], scanning: boolean, over: Partial<MailBriefSectionsProps> = {}) {
  const data: MailBrief = {
    account: "acct", generatedAt: NOW.toISOString(), attention: [], updates, reminders: [], scanInProgress: scanning,
    coverage: { messages: 12, windowDays: 30, mayBePartial: false },
  };
  const noop = () => undefined;
  return (
    <MailBriefSections
      brief={{ status: "ready", data, error: null, refreshing: false, fetchedAt: 1 }}
      draftBusy={null} draftFailure={null} now={NOW}
      onWhy={noop} onDraft={noop} onRetry={noop} onReconnect={noop} onUnlock={noop}
      {...over}
    />
  );
}
const titles = () => screen.queryAllByTestId("update-row").map((row) => row.querySelector("[data-slot=title]")!.textContent);
const attention = () => screen.getByRole("region", { name: "Needs your attention" });

beforeEach(() => { toast.mockClear(); toast.error.mockClear(); });
afterEach(cleanup);

describe("while One looks", () => {
  it("shows what is there at once, with the space of full lists around it", () => {
    const { rerender } = render(view([], true, { agentName: "Ada" }));
    expect(attention()).toHaveTextContent("Ada is looking over your mail");
    expect(screen.getByTestId("updates-checking")).toBeVisible();
    rerender(view(some(1), true));
    expect(titles()).toHaveLength(1);
  });

  it("fills the free rows at the end, and counts the rest without a button", () => {
    const { rerender } = render(view([update(3)], true));
    rerender(view(some(4), true));
    expect(titles()).toEqual(["Booking changed", "Parcel shipped", "Invoice received", "Meeting moved"]);
    const five = [...titles(), "Contract signed"];
    rerender(view(some(8), true));
    expect(titles()).toEqual(five);
    rerender(view(some(8), false));
    expect(titles()).toEqual(five);
    expect(screen.queryByTestId("updates-new")).toBeNull();
    expect(screen.getByTestId("updates-pager")).toHaveTextContent("Showing 5 of 8");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(titles()).toEqual(subjects.slice(0, 8));
  });

  it("announces only something urgent that found no free row", () => {
    const { rerender } = render(view(some(5).map((item) => ({ ...item, on: day(2) })), true));
    const late = (over: Partial<UpdateItem>) => view([update(9, over), ...some(5).map((item) => ({ ...item, on: day(2) }))], true);
    rerender(late({}));
    expect(screen.queryByTestId("updates-new")).toBeNull();
    rerender(late({ priority: { level: "urgent", why: "Sign-in is blocked." } }));
    fireEvent.click(screen.getByRole("button", { name: "1 new" }));
    expect(titles()[0]).toBe("Ticket closed");
  });

  it("holds what a later check finds behind a button and never moves the rows already there", () => {
    const { rerender } = render(view(some(5), false));
    const before = titles();
    rerender(view([update(7), update(8), ...some(5)], true));
    expect(titles()).toEqual(before);
    fireEvent.click(screen.getByRole("button", { name: "2 new" }));
    expect(titles()).toHaveLength(5);
    expect(screen.getByTestId("updates-pager")).toHaveTextContent("Showing 5 of 7");
    expect(screen.queryByTestId("updates-new")).toBeNull();
  });
});

describe("one line per update", () => {
  it("says who it is from under the title, without the address", () => {
    render(view([update(1, { person: "Lakeview Print <billing@lakeview.example>" })], false));
    expect(screen.getByTestId("update-row").querySelector("[data-slot=note]")).toHaveTextContent(/^Lakeview Print$/);
  });

  it("opens the conversation from the title without opening the row", () => {
    const onWhy = vi.fn();
    render(view([update(4)], false, { onWhy }));
    fireEvent.click(screen.getByRole("button", { name: "Contract signed" }));
    expect(onWhy).toHaveBeenCalledExactlyOnceWith({ title: "Contract signed", evidence: [expect.objectContaining({ sourceId: sid("m4") })], openFirst: true });
    expect(screen.getByTestId("update-open")).toHaveAttribute("aria-expanded", "false");
  });

  it("keeps the details, the email and the draft behind a tap", () => {
    const onWhy = vi.fn();
    const onDraft = vi.fn();
    const item = update(4, { kind: "approval", action: { kind: "thank", sourceId: sid("yes"), draft: null }, repeatCount: 3 });
    render(view([item], false, { onWhy, onDraft }));
    const row = screen.getByTestId("update-row");
    expect(row).not.toHaveTextContent("Detail number 4.");
    fireEvent.click(within(row).getByTestId("update-open"));
    expect(row).toHaveTextContent("Detail number 4.");
    expect(row).toHaveTextContent("Repeated 3 times");
    fireEvent.click(within(row).getByRole("button", { name: "View conversation" }));
    expect(onWhy).toHaveBeenCalledWith(expect.objectContaining({ evidence: [item.evidence[0]], openFirst: true }));
    fireEvent.click(within(row).getByRole("button", { name: "Thank Sender" }));
    expect(onDraft).toHaveBeenCalledWith({ key: "upd_4", sourceId: sid("yes"), draft: null });
  });

  it("says the time when the email's is known, and never makes one up from a day", () => {
    const at = new Date(2026, 11, 22, 7, 57).toISOString();
    const timed = update(0);
    render(view([
      { ...timed, evidence: [{ ...timed.evidence[0]!, at }] },
      update(1), update(2, { on: day(1) }), update(3, { on: day(4) }),
    ], false));
    const stamps = screen.getAllByTestId("update-time").map((node) => node.textContent);
    expect(stamps).toContain(new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" }).format(new Date(at)));
    expect(stamps).toContain("Today");
    expect(stamps).toContain("Yesterday");
    expect(stamps.filter((stamp) => /12:00/.test(stamp ?? ""))).toEqual([]);
  });

  it("ticks only a real yes: a security notice is never green and an urgent one is a warning", () => {
    render(view([
      update(0, { title: "Account locked out", kind: "confirmation", priority: { level: "urgent", why: "Sign-in is blocked." } }),
      update(1, { title: "Password changed", kind: "confirmation" }),
      update(2, { kind: "approval" }),
      update(3, { kind: "confirmation", action: { kind: "thank", sourceId: sid("p"), draft: null } }),
    ], false));
    const tone = (name: string) => screen.getAllByTestId("update-row").find((row) => row.textContent?.includes(name))!.querySelector("[data-tone]")!.getAttribute("data-tone");
    expect(tone("Account locked out")).toBe("warning");
    expect(tone("Password changed")).toBe("neutral");
    expect(tone("Meeting moved")).toBe("done");
    expect(tone("Booking changed")).toBe("done");
  });

  it("shows five from the last seven days, then more on request", () => {
    const rows = [...some(7), ...[8, 9, 10].map((index) => update(index, { on: day(12) }))];
    render(view(rows, false));
    expect(titles()).toHaveLength(5);
    expect(screen.getByTestId("updates-pager")).toHaveTextContent("Showing 5 of 10");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(titles()).toHaveLength(10);
    fireEvent.click(screen.getByRole("button", { name: "Show fewer" }));
    expect(titles()).toHaveLength(5);
  });

  it("does not pass off old updates as this week's", () => {
    render(view([update(0, { on: day(12) })], false));
    expect(titles()).toEqual([]);
    expect(screen.getByRole("region", { name: "Recent updates" })).toHaveTextContent("Nothing new in the last 7 days.");
    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(titles()).toHaveLength(1);
  });
});

describe("clearing", () => {
  const undo = async () => act(async () => { (toast.mock.lastCall![1] as ToastOptions).action!.onClick(); });

  it("dismisses one row at once and brings it back with Undo", async () => {
    const updateActions = { remove: vi.fn(async () => undefined), restore: vi.fn(async () => undefined) };
    render(view(some(3), false, { updateActions }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Parcel shipped" }));
    expect(titles()).toHaveLength(2);
    await waitFor(() => expect(updateActions.remove).toHaveBeenCalledWith([expect.objectContaining({ id: "upd_0" })]));
    await undo();
    await waitFor(() => expect(updateActions.restore).toHaveBeenCalledWith([expect.objectContaining({ id: "upd_0" })], expect.any(Function)));
    expect(titles()).toHaveLength(3);
  });

  it("clears the whole list in one save, not only the rows on screen", async () => {
    const updateActions = { remove: vi.fn(async () => undefined), restore: vi.fn(async () => undefined) };
    render(view(some(8), false, { updateActions }));
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const ask = within(await screen.findByRole("alertdialog", { name: "Clear all 8 updates?" }));
    expect(updateActions.remove).not.toHaveBeenCalled();
    fireEvent.click(ask.getByRole("button", { name: "Clear all" }));
    expect(titles()).toEqual([]);
    expect(toast.mock.lastCall![0]).toBe("8 updates cleared");
    await waitFor(() => expect(updateActions.remove).toHaveBeenCalledOnce());
    await undo();
    await waitFor(() => expect(updateActions.restore).toHaveBeenCalledOnce());
    expect(titles()).toHaveLength(5);
  });

  it("puts the row back and says so when the save fails", async () => {
    const updateActions = { remove: vi.fn(async () => { throw new Error("That did not save. Try again."); }), restore: vi.fn(async () => undefined) };
    render(view(some(2), false, { updateActions }));
    fireEvent.click(screen.getByRole("button", { name: "Dismiss Parcel shipped" }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith("That did not save. Try again.", expect.anything()));
    expect(titles()).toHaveLength(2);
  });

  it("says that new updates, not yet shown, stay when the list is cleared", async () => {
    const updateActions = { remove: vi.fn(async () => undefined), restore: vi.fn(async () => undefined) };
    const { rerender } = render(view(some(5), false, { updateActions }));
    rerender(view([update(7), update(8), ...some(5)], true, { updateActions }));
    fireEvent.click(screen.getByRole("button", { name: "Clear all" }));
    const ask = await screen.findByRole("alertdialog", { name: "Clear all 5 updates?" });
    expect(ask).toHaveTextContent("The 2 new ones stay.");
  });

  it("offers no dismiss while the vault is locked", () => {
    render(view(some(2), false));
    expect(screen.queryByRole("button", { name: /^Dismiss|Clear all/ })).toBeNull();
  });
});

describe("what comes with the list", () => {
  const reminder = (key: string, date: string, over: Partial<ReminderRow> = {}): ReminderRow => ({
    key, title: `Reminder ${key}`, reason: null, date, kind: null, person: null, source: null, remindAt: null,
    effectiveAt: new Date(`${date}T09:00:00`), delivered: false, manual: true, suggestion: null, task: null, signals: null, ...over,
  });
  const noted = vi.fn(async () => undefined);
  const withReminders = (...rows: ReminderRow[]): Partial<MailBriefSectionsProps> => ({
    reminders: { rows, canWrite: true, actions: { set: noted, dismiss: noted, restore: noted, add: noted, openEmail: vi.fn() } },
  });
  const later = reminder("later", "2026-12-30");
  const reminders = () => screen.queryAllByTestId("reminder-row").map((row) => row.textContent);

  it("shows Reminders with the first update, and says when there are no more dates", () => {
    const { rerender } = render(view(some(1), true, withReminders(later)));
    expect(titles()).toHaveLength(1);
    expect(reminders()).toHaveLength(1);
    expect(screen.getByTestId("reminders-section")).toHaveTextContent("Still looking for dates");
    rerender(view(some(1), false, withReminders(later)));
    expect(screen.getByTestId("reminders-section")).toHaveTextContent("No other dates found.");
  });

  it("never hides a reminder due today behind full rows", () => {
    const five = ["a", "b", "c", "d", "e"].map((key) => reminder(key, "2026-12-30", { manual: false }));
    const { rerender } = render(view([], true, withReminders(...five)));
    rerender(view([], true, withReminders(reminder("soon", "2026-12-24", { manual: false }), ...five)));
    expect(screen.queryByTestId("reminders-new")).toBeNull();
    rerender(view([], true, withReminders(reminder("today", day(0), { manual: false }), ...five)));
    fireEvent.click(screen.getByRole("button", { name: "1 new" }));
    expect(reminders()[0]).toContain("Reminder today");
  });

  it("keeps Reminders on screen when a later check starts", () => {
    const { rerender } = render(view([], false, withReminders(later)));
    rerender(view([], true, withReminders(later)));
    expect(reminders()).toHaveLength(1);
  });

  it("keeps reminders found later behind a button, but never one the owner just wrote", () => {
    const { rerender } = render(view(some(5), false, withReminders(later)));
    rerender(view(some(5), false, withReminders(reminder("sooner", "2026-12-24", { manual: false }), reminder("own", "2026-12-25"), later)));
    expect(reminders()).toEqual([expect.stringContaining("Reminder own"), expect.stringContaining("Reminder later")]);
    fireEvent.click(screen.getByRole("button", { name: "1 new" }));
    expect(reminders()).toHaveLength(3);
  });

  it("shows Reminders when the check fails", () => {
    render(view([], true, { ...withReminders(later), brief: {
      status: "error", error: new Error("synthetic") as never, refreshing: false, fetchedAt: 1,
      data: { ...view([], true).props.brief.data },
    } }));
    expect(reminders()).toHaveLength(1);
  });
});

describe("cards that come while the page fills", () => {
  const card = (id: string): MailBrief["attention"][number] => ({
    id, kind: "reply", title: `Card ${id}`, reason: "They asked.", context: null, person: `Person ${id}`, due: null, term: null,
    action: { kind: "draft_reply", sourceId: sid(id), draft: null }, evidence: update(1).evidence, obligations: [],
  });
  const at = (ids: string, scanning: boolean, over: Partial<MailBriefSectionsProps> = {}) =>
    view(some(5), scanning, { attention: [...ids].map(card), ...over });
  const cards = () => screen.queryAllByTestId("attention-card").map((row) => row.textContent!.match(/Card (\w)/)![1]).join("");

  it("fills the four places at the end, whatever order they come in, without a button", () => {
    const { rerender } = render(at("b", true));
    rerender(at("ab", true));
    expect(cards()).toBe("ba");
    rerender(at("cabde", true));
    expect(cards()).toBe("bacd");
    rerender(at("cabde", false));
    expect(cards()).toBe("bacd");
    expect(screen.queryByTestId("attention-new")).toBeNull();
  });

  it.each(["idle", "loading", "error"] as const)("takes its places only when there is an answer, not while the brief is %s", (status) => {
    const before = at("", false);
    const { rerender } = render({ ...before, props: { ...before.props, brief: { ...before.props.brief, status, data: null, error: status === "error" ? new Error("synthetic") as never : null } } });
    rerender(view(some(7), false, { attention: [..."abcde"].map(card) }));
    expect(cards()).toBe("abcd");
    expect(titles()).toHaveLength(5);
    expect(screen.queryByRole("button", { name: / new$/ })).toBeNull();
  });

  const dueIn = (id: string, days: number) => ({ ...card(id), due: { date: day(-days), role: "needed_by" as const, label: `Needed in ${days} days` } });

  it("never leaves a card due within two days behind Show all", () => {
    const { rerender } = render(at("abcd", true));
    const find = (days: number) => rerender(view(some(5), true, { attention: [...[..."abcd"].map(card), dueIn("e", days)] }));
    find(3);
    expect(screen.queryByTestId("attention-new")).toBeNull();
    find(2);
    expect(cards()).toBe("abcd");
    fireEvent.click(screen.getByRole("button", { name: "1 new" }));
    expect(cards()).toBe("abce");
    cleanup();
    // The same on a later visit, when everything is there from the start.
    render(view(some(5), false, { attention: [...[..."abcd"].map(card), dueIn("e", 1)] }));
    expect(cards()).toBe("abce");
    expect(screen.queryByTestId("attention-new")).toBeNull();
  });

  it("says when nothing else came for the places it kept", () => {
    const { rerender } = render(at("a", true));
    expect(attention()).toHaveTextContent("Still looking");
    rerender(at("a", false));
    expect(attention()).toHaveTextContent("Nothing else needs you.");
    const failed = at("a", false);
    rerender({ ...failed, props: { ...failed.props, brief: { ...failed.props.brief, status: "error", error: new Error("synthetic") as never } } });
    expect(attention()).not.toHaveTextContent("Nothing else needs you.");
  });

  it("keeps its size when a later check finds more, and shows the best four on a tap", () => {
    const { rerender } = render(at("bc", false));
    rerender(at("abcde", false));
    expect(cards()).toBe("bc");
    fireEvent.click(screen.getByRole("button", { name: "2 new" }));
    expect(cards()).toBe("abcd");
    expect(screen.queryByTestId("attention-new")).toBeNull();
    expect(screen.getByRole("heading", { name: "Needs your attention" })).toHaveFocus();
  });

  it("never says that nothing was found while some wait", () => {
    const { rerender } = render(at("", false));
    rerender(at("ab", false));
    expect(cards()).toBe("");
    expect(attention()).toHaveTextContent("2 emails need you.");
    expect(attention()).not.toHaveTextContent("No action found.");
    fireEvent.click(screen.getByRole("button", { name: "2 new" }));
    expect(cards()).toBe("ab");
  });

  it("fills the place of a card that left, and puts it back on Undo", () => {
    const { rerender } = render(at("abcde", false));
    rerender(at("acde", false));
    expect(cards()).toBe("acde");
    rerender(at("abcde", false));
    expect(cards()).toBe("abcd");
  });

  it("shows the best four on the way back from another tab", () => {
    const { rerender } = render(at("bc", false));
    rerender(at("abc", false, { view: null }));
    rerender(at("abc", false));
    expect(cards()).toBe("abc");
  });
});
