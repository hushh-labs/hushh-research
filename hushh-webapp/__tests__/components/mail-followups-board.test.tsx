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

  it("lets the Done list be swiped: remove takes a conversation out, keep leaves it as it was", async () => {
    const onRemoveDone = vi.fn().mockResolvedValue(undefined);
    const handlers = { onTrack: vi.fn(), onEvidence: vi.fn(), onAction: vi.fn(), onDraft: vi.fn() };
    render(<MailFollowupsBoard tasks={tasks} mailboxes={[box]} {...handlers} onRemoveDone={onRemoveDone} />);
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

  it("swipes only the Done list: the other lists and the all list stay plain rows", () => {
    const onRemoveDone = vi.fn();
    const handlers = { onTrack: vi.fn(), onEvidence: vi.fn(), onAction: vi.fn(), onDraft: vi.fn() };
    render(<MailFollowupsBoard tasks={tasks} mailboxes={[box]} {...handlers} onRemoveDone={onRemoveDone} />);
    fireEvent.click(screen.getByRole("button", { name: "View To Do conversations" }));
    expect(within(screen.getByRole("dialog", { name: "To Do" })).getByRole("button", { name: /Choose the payment term/ })).not.toHaveAttribute("aria-keyshortcuts");
    fireEvent.keyDown(document, { key: "Escape" });
  });

  it("keeps the Done list plain when nothing can remove a conversation", () => {
    mount();
    fireEvent.click(screen.getByRole("button", { name: "View Done conversations" }));
    expect(within(screen.getByRole("dialog", { name: "Done" })).getByRole("button", { name: /Send the pricing sheet/ })).not.toHaveAttribute("aria-keyshortcuts");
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
    fireEvent.click(within(toDo).getByRole("button", { name: "Review docs" }));
    expect(onAction).toHaveBeenCalledWith(sent);
    expect(within(screen.getByRole("region", { name: "In Progress" })).queryByRole("article")).toBeNull();
  });
});

describe("the board and the Overview do not contradict each other", () => {
  it("does not explain how its count differs from the Overview", () => {
    render(<MailFollowupsBoard tasks={[]} mailboxes={[box]} onTrack={vi.fn()} onEvidence={vi.fn()} onAction={vi.fn()} />);
    expect(screen.getByText("0 need you · 0 waiting")).toBeVisible();
    expect(screen.queryByTestId("followups-overview-note")).toBeNull();
    expect(screen.queryByText(/Overview lists/)).toBeNull();
    expect(screen.queryByText(/This board shows only/)).toBeNull();
  });
});

describe("each conversation is its own card", () => {
  it("never shares one container between conversations, so no line runs between them", () => {
    mount();
    const toDo = screen.getByRole("region", { name: "To Do" });
    for (const card of within(toDo).getAllByRole("article")) {
      // Each card is a direct child of the column's list, not a row inside a shared surface.
      expect(card.parentElement?.getAttribute("aria-label")).toBeNull();
    }
    const parents = new Set(
      screen.getAllByRole("article").map((card) => card.parentElement),
    );
    // One list per column, and the cards are siblings in it.
    expect(parents.size).toBeLessThanOrEqual(3);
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
    expect(screen.getByRole("button", { name: "Why this?" })).toBeVisible();
  });
});

describe("card wording", () => {
  it("is addressed to the reader, never to the owner, and keeps title and description to two lines each", () => {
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

    const toDoRegion = screen.getByRole("region", { name: "To Do" });
    const inProgressRegion = screen.getByRole("region", { name: "In Progress" });
    const doneRegion = screen.getByRole("region", { name: "Done" });

    fireEvent.click(within(toDoRegion).getByRole("button", { name: /^Actions for/ }));
    fireEvent.click(within(toDoRegion).getByRole("button", { name: "Mark done" }));
    expect(onMarkDone).toHaveBeenCalledWith(tasks[0]);

    fireEvent.click(within(inProgressRegion).getByRole("button", { name: /^Actions for/ }));
    fireEvent.click(within(inProgressRegion).getByRole("button", { name: "Dismiss" }));
    expect(onDismiss).toHaveBeenCalledWith(tasks[1]);

    // Done cards do not show Mark done / Dismiss.
    expect(within(doneRegion).queryByRole("button", { name: "Mark done" })).toBeNull();
    expect(within(doneRegion).queryByRole("button", { name: "Dismiss" })).toBeNull();

    // Dragging an open card onto Done triggers onMarkDone.
    const inProgressCard = within(inProgressRegion).getByRole("article");
    expect(inProgressCard).toHaveAttribute("draggable", "true");
    const store: Record<string, string> = {};
    const dataTransfer = {
      setData: (type: string, value: string) => { store[type] = value; },
      getData: (type: string) => store[type] ?? "",
      effectAllowed: "move",
    };
    fireEvent.dragStart(inProgressCard, { dataTransfer });
    fireEvent.dragOver(doneRegion, { dataTransfer });
    fireEvent.drop(doneRegion, { dataTransfer });
    expect(onMarkDone).toHaveBeenCalledWith(tasks[1]);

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
  const todo = screen.getByRole("region", { name: "To Do" });
  const waiting = screen.getByRole("region", { name: "In Progress" });
  const done = screen.getByRole("region", { name: "Done" });
  fireEvent.click(within(todo).getByRole("button", { name: /^Actions for/ }));
  fireEvent.change(within(todo).getByRole("combobox"), { target: { value: "In Progress" } });
  expect(onMove).toHaveBeenCalledWith(tasks[0], "In Progress");
  fireEvent.click(within(todo).getByRole("button", { name: "Snooze 1h" }));
  expect(onSnooze).toHaveBeenCalledWith(tasks[0]);
  for (const [index, region] of [waiting, done].entries()) {
    const dataTransfer = { setData: vi.fn(), effectAllowed: "move" };
    fireEvent.dragStart(within(region).getByRole("article"), { dataTransfer });
    fireEvent.dragOver(todo, { dataTransfer });
    fireEvent.drop(todo, { dataTransfer });
    expect(onMove).toHaveBeenCalledWith(tasks[index + 1], "To Do");
  }
});
