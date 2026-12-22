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

function tab(name: string) {
  fireEvent.click(screen.getByRole("tab", { name }));
}
function menu() {
  fireEvent.keyDown(screen.getByRole("button", { name: /^Actions for/ }), { key: "Enter" });
}
function pick(name: string) {
  menu();
  fireEvent.click(screen.getByRole("menuitem", { name }));
}

describe("Follow-ups board", () => {
  it("shows a single list, with banner shortcuts and keyboard navigation between statuses", () => {
    mount();
    expect(screen.getByRole("tab", { name: "To Do" })).toHaveAttribute("aria-selected", "true");
    expect(screen.getAllByRole("article")).toHaveLength(1);
    expect(screen.getByText("Choose the payment term")).toBeVisible();
    expect(screen.queryByText("Get the signed lease copy")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "You’re waiting for 1 reply" }));
    expect(screen.getByText("Get the signed lease copy")).toBeVisible();
    expect(screen.queryByText("Choose the payment term")).toBeNull();
    fireEvent.keyDown(screen.getByRole("tab", { name: "In Progress" }), { key: "ArrowRight" });
    expect(screen.getByRole("button", { name: "View Done conversations" })).toHaveTextContent("1 completed");
    expect(screen.queryByRole("button", { name: "Plan a follow-up" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "1 email needs your attention" }));
    expect(screen.getByRole("tab", { name: "To Do" })).toHaveAttribute("aria-selected", "true");
  });

  it("tracks and plans conversations from the appropriate lists", () => {
    const { onTrack, onAction } = mount();
    fireEvent.click(screen.getByRole("button", { name: "Track a conversation" }));
    expect(onTrack).toHaveBeenCalledOnce();
    tab("In Progress");
    fireEvent.click(screen.getByRole("button", { name: "Plan follow-up" }));
    expect(onAction).toHaveBeenCalledWith(tasks[1]);
    fireEvent.click(screen.getByRole("button", { name: "Plan a follow-up" }));
    const dialog = screen.getByRole("dialog", { name: "Plan a follow-up" });
    expect(within(dialog).queryByText("Send the pricing sheet")).toBeNull();
    fireEvent.click(within(dialog).getByRole("button", { name: /Choose the payment term/ }));
    expect(onAction).toHaveBeenLastCalledWith(tasks[0]);
  });

  it("keeps conversation evidence, explanations and the complete list accessible", () => {
    const { onEvidence } = mount();
    pick("View conversation");
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ participant: "Morgan Lee" }));
    pick("Why this?");
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ participant: "Morgan Lee" }), true);
    pick("All conversations");
    const dialog = screen.getByRole("dialog", { name: "Tracked conversations" });
    expect(within(dialog).getAllByRole("listitem")).toHaveLength(3);
    const row = within(dialog).getByRole("button", { name: /Send the pricing sheet/ });
    expect(row).not.toHaveAttribute("aria-keyshortcuts");
    fireEvent.click(row);
    expect(onEvidence).toHaveBeenCalledTimes(3);
  });

  it("keeps the Done list plain without a remove action", () => {
    mount();
    tab("Done");
    fireEvent.click(screen.getByRole("button", { name: "View Done conversations" }));
    expect(within(screen.getByRole("dialog", { name: "Done" })).getByRole("button", { name: /Send the pricing sheet/ })).not.toHaveAttribute("aria-keyshortcuts");
  });

  it("lets the Done list be swiped: remove takes a conversation out, keep leaves it as it was", async () => {
    const onRemoveDone = vi.fn().mockResolvedValue(undefined);
    const handlers = { onTrack: vi.fn(), onEvidence: vi.fn(), onAction: vi.fn(), onDraft: vi.fn() };
    render(<MailFollowupsBoard tasks={tasks} mailboxes={[box]} {...handlers} onRemoveDone={onRemoveDone} />);
    tab("Done");
    fireEvent.click(screen.getByRole("button", { name: "View Done conversations" }));
    const dialog = screen.getByRole("dialog", { name: "Done" });
    const row = within(dialog).getByRole("button", { name: "Send the pricing sheet" });
    const swipe = (from: number, to: number, id: number) => {
      const fire = (type: string, x: number) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: 60 });
        Object.defineProperties(event, { pointerId: { value: id }, pointerType: { value: "touch" }, isPrimary: { value: true } });
        fireEvent(row, event);
      };
      fire("pointerdown", from);
      fire("pointermove", to);
      fire("pointerup", to);
    };
    // Keep: nothing is removed, and the row is still in the list.
    swipe(100, 200, 1);
    expect(onRemoveDone).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("button", { name: "Send the pricing sheet" })).toBeVisible();
    // Remove: the board hands the task to its owner and does not open it.
    swipe(200, 100, 2);
    await vi.waitFor(() => expect(onRemoveDone).toHaveBeenCalledOnce());
    expect(onRemoveDone).toHaveBeenCalledWith(tasks[2]);
    expect(handlers.onEvidence).not.toHaveBeenCalled();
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
    fireEvent.click(within(toDo).getByRole("button", { name: "Review docs" }));
    expect(onAction).toHaveBeenCalledWith(sent);
    tab("In Progress");
    expect(within(screen.getByRole("region", { name: "In Progress" })).queryByRole("article")).toBeNull();
  });
});

describe("the board and the Overview do not contradict each other", () => {
  it("does not explain how its count differs from the Overview", () => {
    render(<MailFollowupsBoard tasks={[]} mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} />);
    expect(screen.getByText("0 emails need your attention")).toBeVisible();
    expect(screen.queryByTestId("followups-overview-note")).toBeNull();
    expect(screen.queryByText(/Overview lists/)).toBeNull();
    expect(screen.queryByText(/This board shows only/)).toBeNull();
  });
});

describe("one list for the active status", () => {
  it("keeps completed counts and the empty state together", () => {
    render(<MailFollowupsBoard tasks={[]} mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} />);
    tab("Done");
    expect(screen.getByText("0 completed")).toBeVisible();
    expect(screen.getByText("Nothing completed yet.")).toBeVisible();
  });

  it("opens a confirmed sent message from Done, without replacing its original evidence", () => {
    const sent = { source: sid("sent"), at: "2026-11-22T15:00:00.000Z" };
    const onEvidence = vi.fn();
    render(<MailFollowupsBoard tasks={[task("v", "Sent the file", { sent }, "done")]} mailboxes={[box]}
      onTrack={vi.fn()} onEvidence={onEvidence} onAction={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: "View sent email" }));
    expect(onEvidence).toHaveBeenCalledWith(expect.objectContaining({ source: sent.source }));
    pick("Why this?");
    expect(onEvidence).toHaveBeenLastCalledWith(expect.objectContaining({ source: sid("v") }), true);
  });

  it("shows a follow-up draft without implying approval", () => {
    const onDraft = vi.fn();
    const pending = task("v", "Check on my repair", {
      draft: { subject: "Update", body: "Any news?", to: "repairs@example.test" },
    });
    render(<MailFollowupsBoard tasks={[pending]} mailboxes={[box]} onTrack={vi.fn()}
      onEvidence={vi.fn()} onAction={vi.fn()} onDraft={onDraft} />);
    expect(screen.getByText("Not approved")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Review follow-up" }));
    expect(onDraft).toHaveBeenCalledWith(pending);
  });

  it("puts the action on one short line: Review docs", () => {
    render(
      <MailFollowupsBoard
        tasks={[task("d", "Get the signed vendor agreement", { arrived: { source: sid("d"), filename: "agreement.pdf" } })]}
        mailboxes={[box]}
        onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} onDraft={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Review docs" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Review document" })).toBeNull();
    menu();
    expect(screen.getByRole("menuitem", { name: "Why this?" })).toBeVisible();
  });
});

describe("card wording", () => {
  it("addresses the reader directly and preserves the request", () => {
    render(
      <MailFollowupsBoard
        tasks={[task("w", "Send revised accessibility checklist for Willow prototype", { waiting_on: "owner", reason: "Sharukhan asked the owner to send the revised accessibility checklist for the Willow prototype before the review." })]}
        mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} onDraft={vi.fn()}
      />,
    );
    const card = screen.getByRole("article");
    expect(card).toHaveTextContent("Sharukhan asked you to send the revised accessibility checklist");
    expect(card).not.toHaveTextContent(/the owner/i);
    expect(card.querySelector("h4")!.className).toMatch(/cardTitle/);
  });
});

describe("a file is never worded as settled unless the owner confirmed it", () => {
  const unreadable = { arrived: { source: sid("v"), filename: "vendor-agreement.pdf" } };
  const wording = (card: ReturnType<typeof task>) => {
    cleanup();
    render(<MailFollowupsBoard tasks={[card]} mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} onDraft={vi.fn()} />);
    return screen.getByRole("article");
  };

  it("keeps an unread file open in To Do and asks the owner to check it", () => {
    const card = wording(task("v", "Get the vendor agreement", unreadable));
    expect(within(screen.getByRole("region", { name: "To Do" })).getByRole("article")).toBe(card);
    expect(card).toHaveTextContent("A file arrived. Check it is the right one.");
  });

  it("says the owner confirmed it once they did, in Done", () => {
    const card = wording(task("v", "Get the vendor agreement", { ...unreadable, reviewed: true,
      received: { source: sid("v"), filename: "vendor-agreement.pdf", review: true } }, "done"));
    expect(within(screen.getByRole("region", { name: "Done" })).getByRole("article")).toBe(card);
    expect(card).toHaveTextContent("You confirmed the file is the right one.");
    expect(card).not.toHaveTextContent("Check it is the right one");
  });

  it("never lets a card that was marked done without the check read as checked", () => {
    const card = wording(task("v", "Get the vendor agreement", unreadable, "done"));
    expect(card).toHaveTextContent("Marked done before the file was checked.");
    expect(within(card).getByRole("button", { name: "Review docs" })).toBeVisible();
  });
});

describe("Mark done, Dismiss, drag-to-Done, and Overview bridge", () => {
  it("shows Mark done and Dismiss on open cards only, supports drag-to-Done, and bridges to Overview when empty", () => {
    const onMarkDone = vi.fn();
    const onDismiss = vi.fn();
    const onOpenOverview = vi.fn();
    const { rerender } = render(
      <MailFollowupsBoard
        tasks={tasks}
        mailboxes={[box]}
        onTrack={vi.fn()}
        onEvidence={vi.fn()}
        onAction={vi.fn()}
        onDraft={vi.fn()}
        onMarkDone={onMarkDone}
        onDismiss={onDismiss}
      />,
    );

    pick("Mark done");
    expect(onMarkDone).toHaveBeenCalledWith(tasks[0]);
    tab("In Progress");
    pick("Dismiss");
    expect(onDismiss).toHaveBeenCalledWith(tasks[1]);
    const dataTransfer = { setData: vi.fn(), effectAllowed: "move" };
    const done = screen.getByRole("tab", { name: "Done" });
    fireEvent.drop(done, { dataTransfer });
    expect(onMarkDone).toHaveBeenCalledOnce();
    fireEvent.dragStart(screen.getByRole("article"), { dataTransfer });
    fireEvent.dragOver(done, { dataTransfer });
    fireEvent.drop(done, { dataTransfer });
    expect(onMarkDone).toHaveBeenLastCalledWith(tasks[1]);
    tab("Done");
    menu();
    expect(screen.queryByRole("menuitem", { name: "Mark done" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Dismiss" })).toBeNull();
    tab("To Do");
    // When Follow-ups has 0 tracked conversations while Overview has open attention items, show a clear bridge.
    rerender(
      <MailFollowupsBoard
        tasks={[]}
        mailboxes={[box]}
        onTrack={vi.fn()}
        onEvidence={vi.fn()}
        onAction={vi.fn()}
        overviewAttentionCount={3}
        onOpenOverview={onOpenOverview}
      />,
    );
    const bridge = screen.getByTestId("followups-overview-bridge");
    expect(bridge).toHaveTextContent("3 emails need your attention in Overview");
    fireEvent.click(within(bridge).getByRole("button", { name: "Review in Overview" }));
    expect(onOpenOverview).toHaveBeenCalledOnce();
  });
});

it("moves cards between open columns, reopens Done and provides keyboard and snooze actions", () => {
  const onMove = vi.fn();
  const onSnooze = vi.fn();
  render(<MailFollowupsBoard tasks={tasks} mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()}
    onAction={vi.fn()} onDraft={vi.fn()} onMove={onMove} onSnooze={onSnooze} />);
  const todo = screen.getByRole("tab", { name: "To Do" });
  pick("Move to In Progress");
  expect(onMove).toHaveBeenCalledWith(tasks[0], "In Progress");
  pick("Snooze 1h");
  expect(onSnooze).toHaveBeenCalledWith(tasks[0]);
  for (const [index, status] of ["In Progress", "Done"].entries()) {
    tab(status);
    const dataTransfer = { setData: vi.fn(), effectAllowed: "move" };
    fireEvent.dragStart(screen.getByRole("article"), { dataTransfer });
    fireEvent.dragOver(todo, { dataTransfer });
    fireEvent.drop(todo, { dataTransfer });
    expect(onMove).toHaveBeenLastCalledWith(tasks[index + 1], "To Do");
  }
});
