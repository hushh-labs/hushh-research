import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { groupByDate, groupTasksForWorkspace, TodoRow, TodoRows } from "@/components/todos/todo-list-presentation";
import { TodoCompactRow } from "@/components/todos/todo-compact-row";
import { TodoTaskDetail } from "@/components/todos/todo-task-detail";
import { todoDueDateError } from "@/lib/todos/todo-due-date";
import type { TodoItem } from "@/lib/services/todo-list-pkm-service";

describe("TodoRows presentation", () => {
  it("keeps overdue and undated tasks visible Today, future tasks Upcoming and completed tasks Done", () => {
    const row = { id: "base", title: "Task", type: "manual", status: "pending", date: null } as TodoItem;
    const groups = groupTasksForWorkspace([row, { ...row, id: "late", date: "2000-01-01" },
      { ...row, id: "future", date: "2099-01-01" }, { ...row, id: "done", status: "done" }]);
    expect(groups.map(group => ({ label: group.label, ids: group.tasks.map(task => task.id).sort() }))).toEqual([
      { label: "Today", ids: ["base", "late"] }, { label: "Upcoming", ids: ["future"] }, { label: "Done", ids: ["done"] },
    ]);
  });

  it("refuses past or invalid manual deadlines while allowing future and date-only tasks", () => {
    const now = new Date("2026-12-15T12:00:00");
    expect(todoDueDateError("2026-12-15", "11:00", now)).toContain("already passed");
    expect(todoDueDateError("2026-12-14", null, now)).toContain("already passed");
    expect(todoDueDateError("2026-12-15", "13:00", now)).toBeNull();
    expect(todoDueDateError("2026-12-15", null, now)).toBeNull();
    expect(todoDueDateError(null, "13:00", now)).toContain("Choose a date");
    expect(todoDueDateError("2027-02-30", "13:00", now)).toContain("valid date");
  });

  it("keeps malformed calendar dates undated without hiding valid rows or throwing in detail", () => {
    const task = { id: "malformed-date", title: "Malformed date task", type: "manual", status: "pending", date: "2026-13-01", time: "99:99" } as TodoItem;
    const valid = { ...task, id: "valid-date", title: "Valid task", date: "2099-01-01", time: "09:30" };
    expect(groupByDate([task, valid]).map(group => ({ id: group.id, count: group.tasks.length }))).toEqual([
      { id: "anytime", count: 1 }, { id: "2099-01-01", count: 1 },
    ]);
    const compact = render(<TodoCompactRow task={task} saving={false} onToggle={vi.fn()} onOpen={vi.fn()} />);
    expect(screen.getByRole("button", { name: task.title })).toBeVisible();
    expect(screen.getByText("Added by you")).toBeVisible();
    compact.unmount();
    const detail = render(<TodoTaskDetail task={task} busy={false} onBack={vi.fn()} onToggle={vi.fn()} onRemove={vi.fn()} />);
    expect(screen.getByRole("heading", { name: task.title })).toBeVisible();
    detail.unmount();
    render(<TodoRows tasks={[task, valid]} savingTaskIds={new Set()} onToggle={vi.fn()} onDelete={vi.fn()} />);
    expect(screen.getByText(task.title)).toBeVisible();
    expect(screen.getByText(valid.title)).toBeVisible();
    expect(screen.queryByText("Invalid Date")).not.toBeInTheDocument();
  });

  it("orders Any time tasks first, due receipts in the middle, and dated tasks below", () => {
    const tasks: TodoItem[] = [
      {
        id: "dated-1",
        title: "Tomorrow task",
        date: "2099-01-01",
        status: "pending",
        type: "manual",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
      {
        id: "anytime-1",
        title: "Anytime task",
        date: null,
        status: "pending",
        type: "manual",
        createdAt: "2026-01-01T00:00:00Z",
        updatedAt: "2026-01-01T00:00:00Z",
      },
    ];

    const { container } = render(
      <TodoRows
        tasks={tasks}
        savingTaskIds={new Set()}
        onToggle={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    const sections = container.querySelectorAll("section");
    expect(sections).toHaveLength(2);

    expect(sections[0]).toHaveTextContent("Any time");
    expect(sections[0]).toHaveTextContent("Anytime task");

    expect(sections[1]).toHaveTextContent("Tomorrow task");
  });

  it("places a tick button beside delete for pending tasks, a restore circle for done tasks, and renders a lightweight Join link", () => {
    const onToggle = vi.fn();
    const pendingTask = {
      id: "cal-1",
      title: "Team standup",
      type: "automatic",
      status: "pending",
      date: "2099-01-01",
      time: "10:00",
      sourceAgent: "calendar",
      sourceId: "evt-1",
      link: "https://meet.google.com/abc-defg-hij",
      notes: null,
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
      completedAt: null,
      deletedAt: null,
    } as TodoItem;

    const { rerender } = render(
      <TodoRow
        task={pendingTask}
        saving={false}
        onToggle={onToggle}
        onDelete={vi.fn()}
      />,
    );

    const completeButton = screen.getByRole("checkbox", { name: "Mark Team standup as completed" });
    const deleteButton = screen.getByRole("button", { name: "Delete Team standup" });
    const titleHeading = screen.getByRole("heading", { name: "Team standup" });
    expect(completeButton).toHaveAttribute("data-todo-action", "complete");
    expect(titleHeading.compareDocumentPosition(completeButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(completeButton.compareDocumentPosition(deleteButton) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

    const joinLink = screen.getByRole("link", { name: "Join Team standup" });
    expect(joinLink).toHaveAttribute("data-todo-link-action", "inline");
    expect(joinLink).toHaveAttribute("href", pendingTask.link);

    fireEvent.click(completeButton);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(pendingTask, true);

    onToggle.mockClear();
    const doneTask: TodoItem = {
      ...pendingTask,
      status: "done",
      completedAt: "2026-01-01T10:30:00Z",
    };
    rerender(
      <TodoRow
        task={doneTask}
        saving={false}
        onToggle={onToggle}
        onDelete={vi.fn()}
      />,
    );

    const restoreButton = screen.getByRole("checkbox", { name: "Mark Team standup as not completed" });
    expect(restoreButton).toHaveAttribute("data-todo-action", "restore");
    expect(restoreButton).toHaveAttribute("aria-checked", "true");
    fireEvent.click(restoreButton);
    expect(onToggle).toHaveBeenCalledExactlyOnceWith(doneTask, false);
  });

  it("renders 20 tasks initially, preserves group counts, and opens the next page via LongListEnd", () => {
    const tasks: TodoItem[] = Array.from({ length: 35 }, (_, index) => ({
      id: `task-${index + 1}`,
      title: `Task ${String(index + 1).padStart(2, "0")}`,
      date: index < 25 ? null : "2099-01-01",
      status: "pending",
      type: "manual",
      createdAt: "2026-01-01T00:00:00Z",
      updatedAt: "2026-01-01T00:00:00Z",
    }));

    const { container, rerender } = render(
      <TodoRows
        tasks={tasks}
        savingTaskIds={new Set()}
        onToggle={vi.fn()}
        onDelete={vi.fn()}
      />,
    );

    expect(container.querySelectorAll("[data-todo-item]")).toHaveLength(20);
    expect(screen.getByTestId("long-list-end")).toBeVisible();
    // Group header reports full count even while paginated.
    expect(screen.getByText("25")).toBeVisible();

    fireEvent.click(screen.getByRole("button", { name: "Show more" }));
    expect(container.querySelectorAll("[data-todo-item]")).toHaveLength(35);
    expect(screen.queryByTestId("long-list-end")).toBeNull();

    // Refreshing with one more task keeps opened pages.
    rerender(
      <TodoRows
        tasks={[...tasks, { ...tasks[0]!, id: "task-36", title: "Task 36" }]}
        savingTaskIds={new Set()}
        onToggle={vi.fn()}
        onDelete={vi.fn()}
      />,
    );
    expect(container.querySelectorAll("[data-todo-item]")).toHaveLength(36);
  });
});
