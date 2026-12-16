// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { sendTaskCommand, type ChatTask } from "@/lib/services/pod-chat-tasks";
import ChatTasksDialog from "../chat-tasks-dialog";

vi.mock("@/lib/services/pod-chat-tasks", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/services/pod-chat-tasks")>(),
  ChatTaskBusy: class extends Error {},
  ChatTasksUnavailable: class extends Error {},
  sendTaskCommand: vi.fn(),
}));

const session = {
  conversationId: "parent",
  ownerId: "fixture-owner",
  vaultKey: "fixture",
  vaultOwnerToken: "fixture",
  epoch: 1,
};
const send = vi.mocked(sendTaskCommand);
const instructions = "Compare the two plans";

function proposal(): ChatTask {
  return {
    task_id: crypto.randomUUID(),
    conversation_id: session.conversationId,
    child_conversation_id: "child",
    new_chat: true,
    revision: 1,
    attempt: 0,
    expires_at_ms: Date.now() + 600_000,
    request: instructions,
    scope: "read_chat",
    state: "proposed",
    verified: false,
    result: null,
    source_message_ids: [],
    pending_review: null,
  };
}

function deferred() {
  let resolve!: (rows: ChatTask[]) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<ChatTask[]>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return {
    promise,
    reply: (...rows: ChatTask[]) => act(async () => resolve(rows)),
    lose: () => act(async () => reject(new Error("Response lost"))),
  };
}

function mount() {
  const refreshHistory = vi.fn();
  render(
    <ChatTasksDialog
      session={session}
      conversations={[]}
      open
      close={vi.fn()}
      refreshHistory={refreshHistory}
    />
  );
  return refreshHistory;
}

function click(name: string) {
  fireEvent.click(screen.getByRole("button", { name }));
}

function commands() {
  return send.mock.calls.map(([, command]) => command);
}

afterEach(() => {
  cleanup();
  send.mockReset();
  vi.useRealTimers();
});

describe("Chat task lifecycle", () => {
  it("proposes a new chat without starting it, then shows confirmed progress and verified results", async () => {
    const reviewing = deferred();
    const confirm = deferred();
    const progress = deferred();
    send
      .mockResolvedValueOnce([])
      .mockReturnValueOnce(reviewing.promise)
      .mockReturnValueOnce(confirm.promise)
      .mockReturnValueOnce(progress.promise);
    const refreshHistory = mount();
    fireEvent.click(await screen.findByRole("combobox", { name: "Chat to ask" }));
    fireEvent.click(await screen.findByRole("option", { name: "New chat" }));
    fireEvent.change(screen.getByLabelText("New chat name"), {
      target: { value: "  Cost report  " },
    });
    fireEvent.change(screen.getByLabelText("Task instructions"), {
      target: { value: "  " + instructions + "  " },
    });
    click("Review request");
    const request = commands()[1];
    expect(request).toEqual({
      operation: "propose",
      task_id: expect.any(String),
      child_conversation_id: null,
      scope: "read_chat",
      request: instructions,
      child_title: "Cost report",
    });
    if (request?.operation !== "propose") throw new Error("Expected proposal");
    const task = { ...proposal(), task_id: request.task_id, child_title: "Cost report" };
    await reviewing.reply(task);
    expect(screen.getByText("Cost report")).toBeVisible();
    expect(send).toHaveBeenCalledTimes(2);
    expect(refreshHistory).not.toHaveBeenCalled();
    click("Start task");
    expect(commands().slice(2)).toEqual([
      { operation: "confirm", task_id: task.task_id, revision: 1 },
      { operation: "status" },
    ]);
    expect(screen.queryByText("Working")).toBeNull();
    const running = { ...task, state: "running", attempt: 1, revision: 2 } as const;
    await progress.reply(running);
    expect(screen.getByText("Working")).toBeVisible();
    const done = {
      ...running,
      state: "completed",
      verified: true,
      result: "Plan two",
      revision: 3,
    } as const;
    send.mockResolvedValue([done]);
    await confirm.reply(done);
    expect(screen.getByText("Plan two")).toBeVisible();
    expect(screen.queryByText("Stop")).toBeNull();
    expect(refreshHistory).toHaveBeenCalled();
  });

  it.each(["steer", "cancel"] as const)(
    "keeps the newer %s revision when confirmation returns late",
    async (operation) => {
      const task = proposal();
      const running = { ...task, state: "running", attempt: 1, revision: 2 } as const;
      const confirm = deferred();
      const change = deferred();
      send
        .mockResolvedValueOnce([task])
        .mockReturnValueOnce(confirm.promise)
        .mockResolvedValueOnce([running])
        .mockReturnValueOnce(change.promise);
      mount();
      fireEvent.click(await screen.findByText("Start task"));
      await screen.findByText("Working");
      const revised = "Compare the costs only";
      if (operation === "steer") {
        click("Change instructions");
        fireEvent.change(screen.getByLabelText("Updated instructions"), {
          target: { value: revised },
        });
        click("Review changes");
      } else {
        click("Stop");
      }
      expect(commands()[3]).toEqual({
        operation,
        task_id: task.task_id,
        revision: 2,
        ...(operation === "steer" ? { request: revised } : {}),
      });
      const newest = {
        ...running,
        revision: 3,
        ...(operation === "steer"
          ? { state: "proposed" as const, request: revised }
          : { state: "cancelled" as const }),
      };
      send.mockResolvedValue([newest]);
      await change.reply(newest);
      await confirm.reply(running);
      expect(screen.queryByText("Working")).toBeNull();
      expect(screen.getByText(operation === "steer" ? revised : "Stopped")).toBeVisible();
      expect(screen.queryByText("Start task") !== null).toBe(operation === "steer");
    }
  );

  it("keeps independent edits and stops bound to their own task during a stale poll", async () => {
    const first = { ...proposal(), state: "running", attempt: 1, revision: 2 } as const;
    const second = {
      ...first,
      task_id: crypto.randomUUID(),
      child_conversation_id: "other",
      request: "Research alternatives",
    };
    const poll = deferred();
    const steer = deferred();
    const cancel = deferred();
    send.mockResolvedValueOnce([first, second]).mockImplementation((_, command) => {
      if (command.operation === "steer") return steer.promise;
      if (command.operation === "cancel") return cancel.promise;
      return poll.promise;
    });
    mount();
    const card = (request: string) => within(screen.getByText(request).closest("section")!);
    await screen.findByText(first.request);
    fireEvent.click(card(first.request).getByText("Change instructions"));
    fireEvent.change(screen.getByLabelText("Updated instructions"), {
      target: { value: "Compare costs" },
    });
    fireEvent.click(card(first.request).getByText("Review changes"));
    fireEvent.click(card(second.request).getByText("Stop"));
    expect(commands().filter((c) => c.operation !== "status")).toEqual([
      { operation: "steer", task_id: first.task_id, revision: 2, request: "Compare costs" },
      { operation: "cancel", task_id: second.task_id, revision: 2 },
    ]);
    await cancel.reply({ ...second, state: "cancelled", revision: 3 });
    await steer.reply({ ...first, state: "proposed", revision: 3, request: "Compare costs" });
    await poll.reply(first, second);
    expect(card(second.request).getByText("Stopped")).toBeVisible();
    expect(card("Compare costs").getByText("Start task")).toBeEnabled();
    expect(screen.queryByText("Working")).toBeNull();
  });

  it("removes confirmation and editing controls for an expired review", async () => {
    send.mockResolvedValue([{ ...proposal(), expires_at_ms: Date.now() - 1, state: "expired" }]);
    mount();
    expect(await screen.findByText("Review expired")).toBeVisible();
    for (const label of ["Start task", "Change instructions", "Stop"]) {
      expect(screen.queryByText(label)).toBeNull();
    }
    expect(commands()).toEqual([{ operation: "status" }]);
  });

  it("checks status after losing a cancellation response without sending a second cancellation", async () => {
    const task = proposal();
    const cancel = deferred();
    const status = deferred();
    send
      .mockResolvedValueOnce([task])
      .mockReturnValueOnce(cancel.promise)
      .mockReturnValueOnce(status.promise);
    mount();
    fireEvent.click(await screen.findByText("Stop"));
    await cancel.lose();
    expect(screen.getByRole("alert")).toHaveTextContent("Check again");
    expect(screen.getByRole("button", { name: "Stop" })).toBeDisabled();
    click("Check again");
    await status.reply({ ...task, state: "cancelled", revision: 2 });
    expect(screen.getByText("Stopped")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(commands()).toEqual([
      { operation: "status" },
      { operation: "cancel", task_id: task.task_id, revision: 1 },
      { operation: "status" },
    ]);
  });
});

describe("Task reconciliation", () => {
  it.each(["completed", "failed", "cancelled"] as const)(
    "repairs a recovered %s receipt at its exact revision without replaying the task",
    async (state) => {
      const task: ChatTask = {
        ...proposal(),
        state,
        attempt: 1,
        revision: 5,
        scope: "create_task",
        verified: state === "completed",
        result: state === "completed" ? "Call the office" : null,
        effect_id: state === "completed" ? "personal-task" : null,
      };
      const repair = deferred();
      send.mockResolvedValueOnce([task]).mockReturnValueOnce(repair.promise);
      const refreshHistory = mount();
      const button = await screen.findByRole("button", { name: "Restore chat receipts" });
      refreshHistory.mockClear();
      fireEvent.click(button);
      expect(button).toBeDisabled();
      expect(screen.queryByText("Receipts checked")).toBeNull();
      await repair.reply(task);
      expect(screen.getByText("Receipts checked")).toBeVisible();
      expect(refreshHistory).toHaveBeenCalledOnce();
      expect(commands()).toEqual([
        { operation: "status" },
        { operation: "reconcile", task_id: task.task_id, revision: 5 },
      ]);
    }
  );

  it("allows a lost receipt repair to be retried after checking status", async () => {
    const task = { ...proposal(), state: "failed", attempt: 1, revision: 3 } as const;
    const repair = deferred();
    send
      .mockResolvedValueOnce([task])
      .mockReturnValueOnce(repair.promise)
      .mockResolvedValue([task]);
    mount();
    fireEvent.click(await screen.findByText("Restore chat receipts"));
    await repair.lose();
    expect(screen.queryByText("Receipts checked")).toBeNull();
    expect(screen.getByRole("button", { name: "Restore chat receipts" })).toBeDisabled();
    await act(async () => click("Check again"));
    click("Restore chat receipts");
    expect(await screen.findByText("Receipts checked")).toBeVisible();
    const reconcile = { operation: "reconcile", task_id: task.task_id, revision: 3 };
    expect(commands()).toEqual([
      { operation: "status" },
      reconcile,
      { operation: "status" },
      reconcile,
    ]);
  });

  it("reserves receipt repair for attempted terminal tasks and keeps unknown checks separate", async () => {
    send.mockResolvedValue([
      { ...proposal(), state: "cancelled", revision: 2 },
      { ...proposal(), state: "expired", attempt: 1 },
      { ...proposal(), state: "unknown", attempt: 1 },
      { ...proposal(), attempt: 1 },
    ]);
    mount();
    expect(await screen.findByText("Check result")).toBeVisible();
    expect(screen.queryByText("Restore chat receipts")).toBeNull();
  });

  it("drops the draft when the owner stops a task while editing it", async () => {
    const task = proposal();
    send
      .mockResolvedValueOnce([task])
      .mockResolvedValueOnce([{ ...task, state: "cancelled", revision: 2 }]);
    mount();
    fireEvent.click(await screen.findByText("Change instructions"));
    fireEvent.change(screen.getByLabelText("Updated instructions"), {
      target: { value: "Do not retain this draft" },
    });
    click("Stop");
    await screen.findByText("Stopped");
    expect(screen.queryByLabelText("Updated instructions")).toBeNull();
  });

  it("refreshes history after recovering a completed new chat through status alone", async () => {
    const task = proposal();
    const confirm = deferred();
    const recovered: ChatTask = {
      ...task,
      state: "completed",
      attempt: 1,
      revision: 3,
      result: "Recovered result",
      verified: true,
    };
    send
      .mockResolvedValueOnce([task])
      .mockReturnValueOnce(confirm.promise)
      .mockResolvedValueOnce([task])
      .mockResolvedValue([recovered]);
    const refreshHistory = mount();
    fireEvent.click(await screen.findByText("Start task"));
    await confirm.lose();
    if (screen.queryByText("Check again")) click("Check again");
    await screen.findByText("Recovered result");
    expect(commands().filter((c) => c.operation === "confirm")).toHaveLength(1);
    expect(refreshHistory).toHaveBeenCalled();
  });

  it("disallows starting an expired request while the dialog stays open", async () => {
    vi.useFakeTimers();
    const task = { ...proposal(), expires_at_ms: Date.now() + 1_000 };
    send.mockResolvedValueOnce([task]).mockResolvedValue([{ ...task, state: "expired" }]);
    await act(async () => {
      mount();
    });
    expect(screen.getByText("Ready for review")).toBeVisible();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(3_000);
    });
    expect(screen.queryByText("Start task")).toBeNull();
    expect(screen.getByText("Review expired")).toBeVisible();
  });
});
