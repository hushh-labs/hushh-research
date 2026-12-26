/**
 * Follow-ups, as the Overview draws them: what needs the owner, what is in progress, then Done folded away. Each row has at
 * most one button, the next step, and a menu with only what applies to it.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailFollowupsBoard } from "@/components/gmail/mail-followups-board";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import { drawFollowups } from "../utils/followups-page";

const sid = (name: string) => `ms1.${name.padEnd(24, "x")}`;
const box = { account: "acct-a", connection: "conn-a", address: "neha@hushh.ai" };
const base: MailFollowup = {
  account: box.account, connection: box.connection, source_kind: "mail_thread", key: "b".repeat(64),
  thread: sid("lease"), source: sid("lease"), title: "Get the signed lease copy", participant: "Sharukhan",
  debtor: "sharukhan@example.test", waiting_on: "participant", fulfilment: "Signed lease copy",
  quote: "I will email the signed lease copy.", document: "signed lease copy", promised_wording: null, watching: true,
};
const task = (id: string, title: string, over: Partial<MailFollowup> = {}, status = "pending") =>
  ({
    id, title, status, sourceAgent: "gmail", revision: 1,
    mailFollowup: { ...base, title, thread: sid(id), source: sid(id), key: id.padEnd(64, "c"), ...over },
  }) as never;

const tasks = [
  task("a", "Choose the payment term", { waiting_on: "owner", participant: "Morgan Lee" }),
  task("b", "Get the signed lease copy"),
  task("c", "Send the pricing sheet", {}, "done"),
];

const names = ["onTrack", "onEvidence", "onAction", "onDraft", "onMarkDone", "onMove", "onSnooze", "onDismiss"] as const;
function mount(rows: readonly unknown[] = tasks, over: Partial<Parameters<typeof MailFollowupsBoard>[0]> = {}) {
  const handlers = Object.fromEntries(names.map((name) => [name, vi.fn()])) as Record<(typeof names)[number], ReturnType<typeof vi.fn>>;
  render(<MailFollowupsBoard tasks={rows as never} mailboxes={[box]} draw={drawFollowups} {...handlers} {...over} />);
  return handlers;
}

afterEach(cleanup);

const group = (name: string) => screen.getByRole("region", { name });
const openDone = () => fireEvent.click(screen.getByRole("button", { name: /^Done/ }));
function menu(title: string) {
  fireEvent.keyDown(screen.getByRole("button", { name: `Actions for ${title}` }), { key: "Enter" });
  return screen.getAllByRole("menuitem").map((item) => item.textContent);
}
function pick(title: string, name: string) {
  menu(title);
  fireEvent.click(screen.getByRole("menuitem", { name }));
}
const OWED = "Choose the payment term", WAITING = "Get the signed lease copy", DONE = "Send the pricing sheet";

describe("Follow-ups as one list", () => {
  it("marks a row done when it is dragged onto Done, even when nothing was done before", () => {
    const { onMarkDone } = mount(tasks.slice(0, 2));
    expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
    fireEvent.dragStart(screen.getByText(WAITING).closest("article")!, { dataTransfer: { setData: vi.fn() } });
    fireEvent.drop(group("Done"));
    expect(onMarkDone).toHaveBeenCalledExactlyOnceWith(tasks[1]);
    expect(screen.queryByRole("region", { name: "Done" })).toBeNull();
  });

  it("shows what needs the owner, then what is in progress, with Done folded away and counted", () => {
    mount();
    expect(screen.queryByRole("tab")).toBeNull();
    expect(document.querySelector("[data-mail-hero]")).toBeNull();
    expect(screen.getAllByRole("heading", { level: 3 }).map((node) => node.textContent)).toEqual(["Needs you 1", "In progress 1", "Done 1"]);
    expect(within(group("Needs you")).getByText(OWED)).toBeVisible();
    expect(within(group("In progress")).getByText(WAITING)).toBeVisible();
    expect(screen.queryByText(DONE)).toBeNull();
    const done = screen.getByRole("button", { name: /^Done/ });
    expect(done).toHaveAttribute("aria-expanded", "false");
    openDone();
    expect(done).toHaveAttribute("aria-expanded", "true");
    expect(within(group("Done")).getByText(DONE)).toBeVisible();
  });

  it("says who is awaited and since when, and offers one next step", () => {
    const { onAction, onDraft } = mount([tasks[0], { ...(tasks[1] as object), createdAt: "2026-06-18T12:00:00Z" }]);
    const waiting = within(group("In progress")).getByRole("article");
    expect(waiting).toHaveTextContent("Sharukhan");
    expect(waiting).toHaveTextContent("Waiting on them since Jun 18");
    fireEvent.click(within(waiting).getByRole("button", { name: "Plan follow-up" }));
    expect(onAction).toHaveBeenCalledOnce();
    fireEvent.click(within(group("Needs you")).getByRole("button", { name: "Draft reply" }));
    expect(onDraft).toHaveBeenCalledWith(tasks[0]);
    for (const row of screen.getAllByRole("article")) expect(within(row).getAllByRole("button")).toHaveLength(2);
  });

  it("does not say an in-progress item waits on them when the owner still owes the answer", () => {
    mount([task("m", OWED, { waiting_on: "owner", manualColumn: "In Progress" })]);
    const row = within(group("In progress")).getByRole("article");
    expect(row).not.toHaveTextContent("Waiting on them");
    expect(within(row).getByRole("button", { name: "Draft reply" })).toBeVisible();
  });

  it("offers each row only what applies to it", () => {
    mount();
    const open = ["View conversation", "Why am I seeing this?"], change = ["Snooze", "Mark done", "Dismiss"];
    expect(menu(OWED)).toEqual([...open, "Plan follow-up", "Move to in progress", ...change]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    expect(menu(WAITING)).toEqual([...open, "Move to needs you", ...change]);
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    openDone();
    expect(menu(DONE)).toEqual([...open, "Move to needs you", "Dismiss"]);
  });

  it("does what each menu item says", () => {
    const act = mount();
    openDone();
    pick(OWED, "View conversation");
    expect(act.onEvidence).toHaveBeenLastCalledWith(expect.objectContaining({ participant: "Morgan Lee" }));
    pick(OWED, "Why am I seeing this?");
    expect(act.onEvidence).toHaveBeenLastCalledWith(expect.objectContaining({ participant: "Morgan Lee" }), true);
    pick(OWED, "Plan follow-up");
    expect(act.onAction).toHaveBeenCalledWith(tasks[0]);
    pick(OWED, "Move to in progress");
    expect(act.onMove).toHaveBeenLastCalledWith(tasks[0], "In Progress");
    pick(WAITING, "Move to needs you");
    expect(act.onMove).toHaveBeenLastCalledWith(tasks[1], "To Do");
    pick(DONE, "Move to needs you");
    expect(act.onMove).toHaveBeenLastCalledWith(tasks[2], "To Do");
    pick(OWED, "Mark done");
    expect(act.onMarkDone).toHaveBeenCalledWith(tasks[0]);
    pick(DONE, "Dismiss");
    expect(act.onDismiss).toHaveBeenCalledWith(tasks[2]);
  });

  it("asks until when before it snoozes", () => {
    const { onSnooze } = mount();
    pick(OWED, "Snooze");
    expect(onSnooze).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("dialog", { name: "Snooze" })).getByRole("button", { name: /^Tomorrow/ }));
    expect(onSnooze).toHaveBeenCalledWith(tasks[0], expect.any(Date));
    expect(onSnooze.mock.calls[0]![1].getTime()).toBeGreaterThan(Date.now());
  });

  it("tracks a conversation", () => {
    const { onTrack } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Track a conversation" }));
    expect(onTrack).toHaveBeenCalledOnce();
  });

  it("stays short when there is nothing", () => {
    mount([]);
    expect(screen.queryByRole("region", { name: "Needs you" })).toBeNull();
    expect(screen.queryByRole("region", { name: "In progress" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Done/ })).toBeNull();
  });

  it("puts a file that arrived after the follow-up was sent in Needs you, to review", () => {
    const schedule = `schedule_${"a".repeat(32)}`;
    const sent = task("d", "Get the signed vendor agreement", { scheduleId: schedule, arrived: { source: sid("reply"), filename: "vendor-agreement.pdf" } });
    const { onAction } = mount([sent], { sends: new Map([[schedule, { kind: "sent", at: 1_796_294_800 }]]) });
    const row = within(group("Needs you")).getByRole("article");
    expect(row).toHaveTextContent("A file arrived. Check it is the right one.");
    fireEvent.click(within(row).getByRole("button", { name: "Review docs" }));
    expect(onAction).toHaveBeenCalledWith(sent);
    // It stays here until the file is checked, so a move that would do nothing is not offered.
    expect(menu("Get the signed vendor agreement")).not.toContain("Move to in progress");
  });

  it("opens a confirmed sent message from Done, without replacing its original evidence", () => {
    const sent = { source: sid("sent"), at: "2026-11-22T15:00:00.000Z" };
    const { onEvidence } = mount([task("v", "Sent the file", { sent }, "done")]);
    openDone();
    pick("Sent the file", "View sent email");
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ source: sent.source }));
    pick("Sent the file", "Why am I seeing this?");
    expect(onEvidence).toHaveBeenLastCalledWith(expect.objectContaining({ source: sid("v") }), true);
  });

  it("shows a follow-up draft without implying approval", () => {
    const pending = task("v", "Check on my repair", { draft: { subject: "Update", body: "Any news?", to: "repairs@example.test" } });
    const { onDraft } = mount([pending]);
    expect(screen.getByText("Not approved")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Review follow-up" }));
    expect(onDraft).toHaveBeenCalledWith(pending);
  });
});

describe("card wording", () => {
  it("addresses the reader directly and preserves the request", () => {
    mount([task("w", "Send revised accessibility checklist for Willow prototype", { waiting_on: "owner", reason: "Sharukhan asked the owner to send the revised accessibility checklist for the Willow prototype before the review." })]);
    const card = screen.getByRole("article");
    expect(card).toHaveTextContent("Sharukhan asked you to send the revised accessibility checklist");
    expect(card).not.toHaveTextContent(/the owner/i);
    expect(card.querySelector("h4")!.className).toMatch(/cardTitle/);
  });
});

describe("a file is never worded as settled unless the owner confirmed it", () => {
  const unreadable = { arrived: { source: sid("v"), filename: "vendor-agreement.pdf" } };
  const inDone = (over: Partial<MailFollowup>) => {
    mount([task("v", "Get the vendor agreement", over, "done")]);
    openDone();
    return within(group("Done")).getByRole("article");
  };

  it("says the owner confirmed it once they did, with nothing left to do", () => {
    const card = inDone({ ...unreadable, reviewed: true, received: { source: sid("v"), filename: "vendor-agreement.pdf", review: true } });
    expect(card).toHaveTextContent("You confirmed the file is the right one.");
    expect(card).not.toHaveTextContent("Check it is the right one");
    expect(within(card).queryByRole("button", { name: "Review docs" })).toBeNull();
  });

  it("never lets a card that was marked done without the check read as checked", () => {
    const card = inDone(unreadable);
    expect(card).toHaveTextContent("Marked done before the file was checked.");
    expect(within(card).getByRole("button", { name: "Review docs" })).toBeVisible();
  });
});
