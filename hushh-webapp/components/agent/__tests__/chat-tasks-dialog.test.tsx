// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
import { webcrypto } from "node:crypto";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import ChatTasksDialog from "../chat-tasks-dialog";
import { readChatTasks, sendTaskCommand, type ChatTask } from "@/lib/services/pod-chat-tasks";

const { call, resolveModel, current } = vi.hoisted(() => ({
  call: vi.fn(),
  resolveModel: vi.fn(),
  current: vi.fn(),
}));
vi.mock("@/lib/services/api-service", () => ({ ApiService: { ownerPodRequest: call } }));
vi.mock("@/lib/auth/session-owner", () => ({
  snapshotValidatedAuthSessionOwner: () => ({ userId: "mine", generation: 1 }),
  isValidatedAuthSessionOwnerCurrent: current,
}));
vi.mock("@/lib/vault/session-epoch", () => ({ isVaultSessionEpochCurrent: current }));
vi.mock("@/lib/vault/one-chat-key", () => ({
  oneChatKeyHeaders: async () => ({ "X-Hussh-Chat-Key": "derived-only" }),
}));
vi.mock("@/lib/connections/gemini-runtime-configuration", () => ({
  resolveGeminiRuntimeConnection: resolveModel,
}));
vi.mock("@/lib/app-env", () => ({ resolveAppEnvironment: () => "development" }));
const session = {
  conversationId: "parent",
  ownerId: "mine",
  vaultKey: "fixture",
  vaultOwnerToken: "test-token",
  epoch: 4,
};
const task: ChatTask = {
  task_id: "31a8236c-5386-418a-9fa3-3750f49dd411",
  conversation_id: "parent",
  child_conversation_id: "child",
  new_chat: false,
  request: "Review the plan",
  revision: 1,
  attempt: 0,
  expires_at_ms: Date.now() + 600000,
  scope: "read_chat",
  state: "proposed",
  verified: false,
  source_message_ids: [],
  result: null,
  pending_review: null,
};
const props = {
  session,
  conversations: [
    { id: "child", title: "Research", status: "active", message_count: 2, is_main_chat: false },
  ],
  open: true,
  close: vi.fn(),
  refreshHistory: vi.fn(),
};
const response = (t: ChatTask) => Response.json({ tasks: [t] });
beforeEach(() => {
  vi.stubGlobal("crypto", webcrypto);
  vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "1");
  current.mockReturnValue(true);
  resolveModel.mockResolvedValue({ mode: "managed" });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

describe("Owner chat tasks", () => {
  it.each([
    ["create_task", 200],
    ["save_note", 2000],
  ] as const)("uses Pod code-point limits for %s", (scope, limit) => {
    const pending = (length: number) => ({
      ...task,
      task_id: crypto.randomUUID(),
      scope,
      child_title: "📓".repeat(160),
      new_chat: true,
      state: "pending_review",
      pending_review: { note: "📝".repeat(length), proposal_id: "gchat_" + "b".repeat(32) },
    });
    const status = (length: number) =>
      readChatTasks({ tasks: [task, pending(length)] }, "parent", { operation: "status" });
    expect(status(limit)).toHaveLength(2);
    expect(() => status(limit + 1)).toThrow();
  });
  it("validates receipt identity and completion", () => {
    for (const bad of [
      { conversation_id: "other" },
      { child_conversation_id: "parent" },
      { state: "completed" },
      { state: "pending_review" },
      { scope: "other" },
    ]) {
      expect(() =>
        readChatTasks({ tasks: [{ ...task, ...bad }] }, "parent", { operation: "status" })
      ).toThrow();
    }
    expect(() =>
      readChatTasks({ tasks: [task, task] }, "parent", { operation: "status" })
    ).toThrow();
    expect(() =>
      readChatTasks({ tasks: [task] }, "parent", {
        operation: "propose",
        task_id: task.task_id,
        child_conversation_id: "different",
        request: task.request,
        scope: task.scope,
      })
    ).toThrow();
  });
  it("uses the owner Pod and never transmits vault material or starts work during review", async () => {
    call.mockResolvedValueOnce(response(task));
    render(<ChatTasksDialog {...props} />);
    expect(await screen.findByText("Start task")).toBeTruthy();
    expect(call).toHaveBeenCalledTimes(1);
    expect(call.mock.calls[0]?.[0]).toBe("chat-tasks");
    expect(JSON.parse(call.mock.calls[0]?.[1].body)).toEqual({
      operation: "status",
      conversation_id: "parent",
    });
    expect(call.mock.calls[0]?.[1].headers["X-Hussh-Chat-Key"]).toBe("derived-only");
    expect(resolveModel).not.toHaveBeenCalled();
  });
  it("does not run an unverified target or follow a stale owner", async () => {
    call.mockResolvedValueOnce(response(task));
    render(<ChatTasksDialog {...props} conversations={[]} />);
    expect((await screen.findByText("Start task")).closest("button")?.disabled).toBe(true);
    current.mockReturnValue(false);
    await expect(
      sendTaskCommand(session, { operation: "status" }, new AbortController().signal)
    ).rejects.toThrow();
    expect(call).toHaveBeenCalledTimes(1);
  });
  const review = { note: "Prepare notes", proposal_id: "gchat_" + "a".repeat(32) };
  const pending: ChatTask = {
    ...task, scope: "create_task", state: "pending_review", pending_review: review, revision: 3, attempt: 1,
    source_message_ids: ["first-user"],
  };
  const completed: ChatTask = {
    ...pending, state: "completed", verified: true, result: review.note,
    effect_id: "task_fbcb25469c7ddacb67f2", pending_review: null, revision: 5,
  };
  const approval = {
    operation: "approve" as const, task_id: task.task_id, revision: 3, proposal_id: review.proposal_id,
  };
  const send = (command = approval, displayed = pending) => sendTaskCommand(session, command, new AbortController().signal, displayed);
  const commands = () => call.mock.calls.map(([, init]) => JSON.parse(init.body).operation);

  it.each(["create_task", "save_note"] as const)(
    "binds a single approval for %s to the reviewed revision and verifies readback",
    async (scope) => {
      const before = { ...pending, scope };
      const after = { ...completed, scope, effect_id: scope === "save_note" ? review.proposal_id : completed.effect_id };
      call.mockResolvedValueOnce(response(before)).mockResolvedValueOnce(response(before))
        .mockResolvedValueOnce(response(after)).mockResolvedValueOnce(response(after));
      render(<ChatTasksDialog {...props} />);
      const button = await screen.findByText(
        scope === "create_task" ? "Create task in One" : "Save this note"
      );
      fireEvent.click(screen.getByText("Source messages (1)"));
      expect(screen.getByText("first-user")).toBeVisible();
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByText("Finished");
      expect(screen.getByText("first-user")).toBeVisible();
      expect(commands()).toEqual(["status", "status", "approve", "status"]);
      expect(JSON.parse(call.mock.calls[2]?.[1].body)).toEqual({ ...approval, conversation_id: "parent" });
    }
  );

  it.each([
    { task_id: crypto.randomUUID() }, { child_conversation_id: "other" }, { attempt: 2 },
    { effect_id: "task_" + "b".repeat(20) }, { result: "Changed title" },
    { scope: "save_note", effect_id: review.proposal_id }, { revision: 4 }, { revision: 6 },
    { verified: false }, { pending_review: review }, { source_message_ids: ["other"] },
  ] as const)("rejects a mismatched completion %o without replay", async bad => {
    call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response({ ...completed, ...bad }));
    await expect(send()).rejects.toThrow();
    expect(commands()).toEqual(["status", "approve"]);
  });

  it.each([
    { source_message_ids: ["unreviewed"] }, { child_conversation_id: "other" },
    { scope: "save_note" as const }, { pending_review: { ...review, note: "Changed title" } },
  ])("refuses substituted review content at the same revision %o", async (change) => {
    call.mockResolvedValueOnce(response({ ...pending, ...change }));
    await expect(send()).rejects.toThrow("CHAT_TASK_UNCONFIRMED");
    expect(commands()).toEqual(["status"]);
    expect(JSON.parse(call.mock.calls[0][1].body)).toEqual({
      operation: "status", conversation_id: "parent", task_id: pending.task_id,
    });
  });

  it("refuses a stale approval before dispatch", async () => {
    call.mockResolvedValueOnce(response({ ...pending, revision: 4 }));
    await expect(send()).rejects.toThrow();
    expect(commands()).toEqual(["status"]);
  });

  it("does not retry a lost approval or accept stale durable readback", async () => {
    call.mockResolvedValueOnce(response(pending)).mockRejectedValueOnce(new Error("lost"));
    await expect(send()).rejects.toThrow();
    expect(commands()).toEqual(["status", "approve"]);
    call.mockClear();
    call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response(completed))
      .mockResolvedValueOnce(response(pending));
    await expect(send()).rejects.toThrow();
    expect(commands()).toEqual(["status", "approve", "status"]);
  });

  it("preserves unknown and reconciles by readback without re-approving", async () => {
    const unknown: ChatTask = { ...pending, state: "unknown", revision: 5 };
    const reconcile = { operation: "reconcile" as const, task_id: task.task_id, revision: 5 };
    const verified = { ...completed, revision: 6 };
    call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response(unknown));
    expect(await send()).toEqual([unknown]);
    for (const row of [unknown, unknown, unknown, verified, verified]) call.mockResolvedValueOnce(response(row));
    const signal = new AbortController().signal;
    expect(await sendTaskCommand(session, reconcile, signal)).toEqual([unknown]);
    expect(await sendTaskCommand(session, reconcile, signal)).toEqual([verified]);
    expect(commands()).toEqual(["status", "approve", "status", "reconcile", "status", "reconcile", "status"]);
  });
  it("never repeats an approval after an unknown outcome", async () => {
    const unknown: ChatTask = { ...pending, state: "unknown", revision: 5 };
    call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(response(unknown))
      .mockResolvedValueOnce(response(unknown));
    expect(await send()).toEqual([unknown]);
    await expect(send()).rejects.toThrow("CHAT_TASK_UNCONFIRMED");
    expect(commands()).toEqual(["status", "approve", "status"]);
  });

  it("restores an existing receipt only at the exact terminal revision", async () => {
    const command = { operation: "reconcile" as const, task_id: task.task_id, revision: 5 };
    const check = () => sendTaskCommand(session, command, new AbortController().signal);
    call.mockResolvedValueOnce(response(completed)).mockResolvedValueOnce(response(completed));
    expect(await check()).toEqual([completed]);
    call.mockResolvedValueOnce(response(completed))
      .mockResolvedValueOnce(response({ ...completed, result: "Changed" }));
    await expect(check()).rejects.toThrow("CHAT_TASK_UNCONFIRMED");
    expect(commands()).toEqual(["status", "reconcile", "status", "reconcile"]);
  });

  it("rejects a different note proposal even if the note text matches", async () => {
    call.mockResolvedValueOnce(response({ ...pending, scope: "save_note" }))
      .mockResolvedValueOnce(response({ ...completed, scope: "save_note", effect_id: "gchat_" + "b".repeat(32) }));
    await expect(send(approval, { ...pending, scope: "save_note" })).rejects.toThrow("CHAT_TASK_UNCONFIRMED");
    expect(commands()).toEqual(["status", "approve"]);
  });

  it("withholds an uncited review and its approval", async () => {
    call.mockResolvedValueOnce(
      response({
        ...task,
        scope: "save_note",
        state: "pending_review",
        pending_review: { note: "Unverified draft", proposal_id: "gchat_" + "a".repeat(32) },
      })
    );
    render(<ChatTasksDialog {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/source messages/);
    expect(screen.queryByText("Unverified draft")).toBeNull();
    expect(screen.queryByText("Save this note")).toBeNull();
    expect(screen.getByText("Stop")).toBeVisible();
  });
  it.each([
    { new_chat: true, source_message_ids: ["foreign"] },
    { new_chat: false, source_message_ids: ["same", "same"] },
    { new_chat: false, source_message_ids: [] },
  ])("withholds inconsistent answer sources %o", async (fields) => {
    call.mockResolvedValueOnce(
      response({ ...task, ...fields, revision: 3, attempt: 1, state: "completed", verified: true, result: "Unverified" })
    );
    render(<ChatTasksDialog {...props} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/source messages/);
    expect(screen.queryByText("Unverified")).toBeNull();
  });
  it("keeps controls available while another chat occupies the last slot", async () => {
    call.mockImplementation(async (_path, init) =>
      JSON.parse(init.body).operation === "confirm"
        ? Response.json({ detail: { code: "CHAT_TASK_BUSY" } }, { status: 429 })
        : response(task)
    );
    render(<ChatTasksDialog {...props} />);
    fireEvent.click(await screen.findByText("Start task"));
    expect(await screen.findByText(/All chat slots/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(screen.queryByText("Finished")).toBeNull();
  });
  it("distinguishes a missing Pod route and offers a status retry", async () => {
    call
      .mockResolvedValueOnce(new Response("", { status: 404 }))
      .mockResolvedValueOnce(response(task));
    render(<ChatTasksDialog {...props} />);
    expect(await screen.findByText(/aren’t available/)).toBeTruthy();
    fireEvent.click(screen.getByText("Check again"));
    await waitFor(() => expect(screen.getByText("Start task")).toBeTruthy());
  });
});
