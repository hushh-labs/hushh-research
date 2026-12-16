// SPDX-License-Identifier: Apache-2.0
// @vitest-environment jsdom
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
  vi.stubEnv("NEXT_PUBLIC_ONE_CHAT_TASKS_ENABLED", "1");
  current.mockReturnValue(true);
  resolveModel.mockResolvedValue({ mode: "managed" });
});
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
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
  it.each(["create_task", "save_note"] as const)(
    "binds a single approval for %s to the reviewed revision and verifies readback",
    async (scope) => {
      const review = { note: "Prepare notes", proposal_id: "gchat_" + "a".repeat(32) };
      const pending = { ...task, scope, state: "pending_review" as const, pending_review: review };
      call.mockResolvedValueOnce(response(pending)).mockResolvedValueOnce(
        response({
          ...pending,
          state: "completed",
          verified: true,
          result: review.note,
          effect_id: "proof",
          pending_review: null,
          revision: 2,
        })
      );
      render(<ChatTasksDialog {...props} />);
      const button = await screen.findByText(
        scope === "create_task" ? "Create task in One" : "Save this note"
      );
      fireEvent.click(button);
      fireEvent.click(button);
      await screen.findByText("Finished");
      expect(call).toHaveBeenCalledTimes(2);
      expect(JSON.parse(call.mock.calls[1]?.[1].body)).toEqual({
        operation: "approve",
        conversation_id: "parent",
        task_id: task.task_id,
        revision: 1,
        proposal_id: review.proposal_id,
      });
    }
  );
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
