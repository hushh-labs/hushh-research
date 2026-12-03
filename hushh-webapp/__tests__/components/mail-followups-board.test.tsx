/**
 * The Follow-ups board: a coloured count and two round buttons on each column, and the two lists
 * those buttons open. The counts in the heading stay.
 */

import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MailFollowupsBoard } from "@/components/gmail/mail-followups-board";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";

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

function mount() {
  const handlers = { onTrack: vi.fn(), onEvidence: vi.fn(), onAction: vi.fn(), onDraft: vi.fn() };
  render(<MailFollowupsBoard tasks={tasks} mailboxes={[box]} {...handlers} />);
  return handlers;
}

afterEach(cleanup);

describe("Follow-ups board", () => {
  it("keeps the counts in the heading", () => {
    mount();
    expect(screen.getByRole("button", { name: "View all 3 tracked conversations" })).toHaveTextContent("3 conversations");
    expect(screen.getByText("1 need you · 1 waiting")).toBeVisible();
    expect(screen.getByRole("button", { name: "Track a conversation", exact: true })).toBeVisible();
  });

  it("shows a count and a menu on every column, and a plus on To Do and In Progress only", () => {
    mount();
    for (const column of ["To Do", "In Progress", "Done"]) {
      const region = screen.getByRole("region", { name: column });
      expect(within(region).getByRole("button", { name: `View ${column} conversations` })).toBeVisible();
      expect(within(region).getByRole("heading", { level: 3 })).toHaveTextContent(`${column} 1`);
    }
    expect(within(screen.getByRole("region", { name: "To Do" })).getByRole("button", { name: "Track a conversation in To Do" })).toBeVisible();
    expect(within(screen.getByRole("region", { name: "In Progress" })).getByRole("button", { name: "Plan a follow-up" })).toBeVisible();
    expect(within(screen.getByRole("region", { name: "Done" })).queryByRole("button", { name: /Track a conversation|Plan a follow-up/ })).toBeNull();
  });

  it("tracks a conversation from the plus on To Do", () => {
    const { onTrack } = mount();
    fireEvent.click(within(screen.getByRole("region", { name: "To Do" })).getByRole("button", { name: "Track a conversation in To Do" }));
    expect(onTrack).toHaveBeenCalledOnce();
  });

  it("plans a follow-up for an open conversation from the plus on In Progress", () => {
    const { onAction } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Plan a follow-up" }));
    const dialog = screen.getByRole("dialog", { name: "Plan a follow-up" });
    // Only conversations that are still open can have a follow-up planned.
    expect(within(dialog).queryByText("Send the pricing sheet")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Get the signed lease copy/ }));
    expect(onAction).toHaveBeenCalledWith(tasks[1]);
  });

  it("lists the conversations in one column and opens the one that is chosen", () => {
    const { onEvidence } = mount();
    fireEvent.click(screen.getByRole("button", { name: "View Done conversations" }));
    const dialog = screen.getByRole("dialog", { name: "Done" });
    expect(within(dialog).queryByText("Choose the payment term")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Send the pricing sheet/ }));
    expect(onEvidence).toHaveBeenCalledOnce();
  });

  it("lists every tracked conversation from the heading", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "View all 3 tracked conversations" }));
    const dialog = screen.getByRole("dialog", { name: "Tracked conversations" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);
  });

  it("puts a file that arrived after the follow-up was sent in To Do, to review", () => {
    const schedule = `schedule_${"a".repeat(32)}`;
    const arrived = { source: sid("reply"), filename: "vendor-agreement.pdf" };
    const sent = task("d", "Get the signed vendor agreement", { scheduleId: schedule, arrived });
    const sends = new Map([[schedule, { kind: "sent", at: 1_796_294_800 } as const]]);
    const { onAction } = { onAction: vi.fn() };
    render(<MailFollowupsBoard tasks={[sent]} mailboxes={[box]} sends={sends} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={onAction} />);
    const toDo = screen.getByRole("region", { name: "To Do" });
    expect(within(toDo).getByText("A file arrived. Check it is the right one.")).toBeVisible();
    fireEvent.click(within(toDo).getByRole("button", { name: "Review document" }));
    expect(onAction).toHaveBeenCalledWith(sent);
    expect(within(screen.getByRole("region", { name: "In Progress" })).queryByRole("article")).toBeNull();
  });
});
