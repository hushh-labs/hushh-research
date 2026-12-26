import { beforeEach, describe, expect, it, vi } from "vitest";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  createTodo: vi.fn(),
  setStatus: vi.fn(),
  remove: vi.fn(),
}));

vi.mock("@/lib/services/todo-list-pkm-service", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/services/todo-list-pkm-service")>();
  return {
    ...actual,
    createTodo: mocks.createTodo,
    TodoListPkmService: {
      ...actual.TodoListPkmService,
      load: mocks.load,
      setStatus: mocks.setStatus,
      remove: mocks.remove,
    },
  };
});

import {
  parseChatTaskDue,
  podTaskSourceId,
  removeChatTaskFromTodoList,
  syncChatCompletedTaskToTodoList,
  syncChatCreatedTaskToTodoList,
} from "@/lib/todos/chat-task-sync";

const session = {
  userId: "owner-1",
  vaultKey: "vault-key",
  vaultOwnerToken: "vault-token",
};

function makeTodo(overrides: Partial<TodoItem> = {}): TodoItem {
  return {
    id: "todo_1",
    title: "Buy birthday gift",
    type: "manual",
    date: "2026-12-26",
    time: "09:30",
    status: "pending",
    sourceAgent: "agent",
    sourceId: "pod_task:task_abc",
    link: null,
    notes: null,
    createdAt: "2026-12-20T00:00:00.000Z",
    updatedAt: "2026-12-20T00:00:00.000Z",
    completedAt: null,
    deletedAt: null,
    ...overrides,
  };
}

describe("chat-task-sync", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("parses ISO date-only, local-offset datetime, and invalid due values cleanly", () => {
    expect(parseChatTaskDue("2026-12-26")).toEqual({ date: "2026-12-26", time: null });
    expect(parseChatTaskDue("2026-12-26T09:30:00+05:30")).toEqual({
      date: "2026-12-26",
      time: "09:30",
    });
    expect(parseChatTaskDue("")).toEqual({ date: null, time: null });
    expect(parseChatTaskDue("not-a-date")).toEqual({ date: null, time: null });
  });

  it("persists a chat-created task into TodoListPkmService and stays idempotent on replay", async () => {
    const createdTodo = makeTodo();
    mocks.load.mockResolvedValueOnce({ tasks: [] });
    mocks.createTodo.mockResolvedValueOnce({
      task: createdTodo,
      result: { success: true },
    });

    const first = await syncChatCreatedTaskToTodoList({
      ...session,
      task: {
        task_id: "task_abc",
        title: "Buy birthday gift",
        due_at: "2026-12-26T09:30:00+05:30",
        notes: "Sneakers size 9",
        priority: "high",
      },
    });
    expect(first).toEqual({ synced: true, deduplicated: false, todo: createdTodo });
    expect(mocks.createTodo).toHaveBeenCalledWith(
      expect.objectContaining({
        title: "Buy birthday gift",
        type: "manual",
        date: "2026-12-26",
        time: "09:30",
        source: "agent",
        sourceId: podTaskSourceId("task_abc"),
        notes: "Sneakers size 9",
      }),
      session,
    );

    // Replay with same sourceId deduplicates without duplicating in Tasks.
    mocks.load.mockResolvedValueOnce({ tasks: [createdTodo] });
    const replay = await syncChatCreatedTaskToTodoList({
      ...session,
      task: { task_id: "task_abc", title: "Buy birthday gift", due_at: "2026-12-26" },
    });
    expect(replay).toEqual({ synced: true, deduplicated: true, todo: createdTodo });
    expect(mocks.createTodo).toHaveBeenCalledTimes(1);
  });

  it("syncs task completion and reopen by pod taskId or normalized title", async () => {
    const existing = makeTodo();
    mocks.load.mockResolvedValue({ tasks: [existing] });
    mocks.setStatus.mockResolvedValue({ success: true });

    const done = await syncChatCompletedTaskToTodoList({
      ...session,
      taskId: "task_abc",
      completed: true,
    });
    expect(done).toMatchObject({ synced: true, todo: { id: "todo_1", status: "done" } });
    expect(mocks.setStatus).toHaveBeenCalledWith({
      ...session,
      task: existing,
      status: "done",
    });

    const reopened = await syncChatCompletedTaskToTodoList({
      ...session,
      title: "  buy   birthday gift ",
      completed: false,
    });
    expect(reopened).toMatchObject({ synced: true, todo: { id: "todo_1", status: "pending" } });
  });

  it("removes a matching task cleanly and refuses to claim removal when missing", async () => {
    const existing = makeTodo();
    mocks.load.mockResolvedValueOnce({ tasks: [existing] });
    mocks.remove.mockResolvedValueOnce({ success: true });

    const removed = await removeChatTaskFromTodoList({
      ...session,
      taskId: "task_abc",
      title: "Buy birthday gift",
    });
    expect(removed).toEqual({ removed: true, todo: existing });
    expect(mocks.remove).toHaveBeenCalledWith({
      ...session,
      task: existing,
    });

    // Negative control: when no task exists, return removed: false.
    mocks.load.mockResolvedValueOnce({ tasks: [] });
    const missing = await removeChatTaskFromTodoList({
      ...session,
      taskId: "task_missing",
      title: "Nonexistent",
    });
    expect(missing).toEqual({ removed: false, reason: "not_found" });
    expect(mocks.remove).toHaveBeenCalledTimes(1);
  });
});
