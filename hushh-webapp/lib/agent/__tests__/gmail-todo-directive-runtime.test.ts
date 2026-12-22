import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/pkm-write-coordinator", () => ({
  PkmWriteCoordinator: { saveMergedDomain: vi.fn() },
}));
vi.mock("@/lib/services/pod-goals-plan-sync", () => ({
  syncGoalsPlanToPodCustodyBestEffort: vi.fn(),
}));

import { runGmailTodoDirective } from "@/lib/agent/gmail-todo-directive-runtime";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { syncGoalsPlanToPodCustodyBestEffort } from "@/lib/services/pod-goals-plan-sync";
import { readTodoListState } from "@/lib/services/todo-list-pkm-service";

const directive = {
  kind: "action" as const,
  payload: {
    type: "gmail.create_todos",
    proposalId: "gmail_todo_opaque",
    todos: [{ id: "gmail_todo_opaque:1", title: "Follow up: Project plan" }],
  },
};

const selection = {
  ...directive,
  payload: {
    ...directive.payload,
    todos: [
      ...directive.payload.todos,
      { id: "gmail_todo_opaque:2", title: "Review the draft" },
      { id: "gmail_todo_opaque:3", title: "Schedule review" },
    ],
  },
};
const save = vi.mocked(PkmWriteCoordinator.saveMergedDomain);
const run = (input = selection) =>
  runGmailTodoDirective(input, "owner-1", "vault-key", "HCT:test");

describe("runGmailTodoDirective", () => {
  let domain: Record<string, unknown>;
  let writes: number;

  beforeEach(() => {
    domain = { _private: { other: "preserve" } };
    writes = 0;
    save.mockReset().mockImplementation(async (request) => {
      const plan = await request.build({
        currentManifest: null, currentEncryptedDomain: null,
        currentDomainData: domain, baseFullBlob: {}, attempt: 0, upgradedInSession: false,
      });
      if (!plan.unchanged) {
        domain = plan.domainData;
        writes++;
      }
      return { success: true, saveState: "saved", fullBlob: {}, idempotentReplay: !!plan.unchanged };
    });
  });

  it("writes only the confirmed opaque Gmail follow-up to the private list", async () => {
    await expect(run(directive)).resolves.toMatchObject({
      delegate_agent_id: "agent_email",
      status: "completed",
      detail: "Added the email follow-up to your To-do list.",
    });
    expect(save).toHaveBeenCalledWith(expect.objectContaining({
      userId: "owner-1", vaultKey: "vault-key", vaultOwnerToken: "HCT:test",
      idempotencyScope: "one_todo_list:gmail:gmail_todo_opaque",
      confirmation: expect.objectContaining({ confirmedByUser: true }),
    }));
    expect(domain).toMatchObject({ _private: { other: "preserve" } });
    expect(readTodoListState(domain).tasks).toMatchObject([{
      sourceAgent: "gmail", sourceId: "gmail_todo_opaque:1", title: "Follow up: Project plan",
    }]);
  });

  it("commits all three tasks together and makes a repeated confirmation a no-op", async () => {
    await run();
    expect(save).toHaveBeenCalledTimes(1);
    const snapshot = domain;
    expect(readTodoListState(domain).tasks.map((task) => task.sourceId).sort())
      .toEqual(selection.payload.todos.map((item) => item.id));
    await expect(run()).resolves.toMatchObject({ status: "completed" });
    expect(writes).toBe(1);
    expect(domain).toBe(snapshot);
  });

  it("does not publish an abandoned snapshot if another device committed the selection", async () => {
    await vi.dynamicImportSettled();
    vi.mocked(syncGoalsPlanToPodCustodyBestEffort).mockClear();
    save.mockImplementationOnce(async (request) => {
      const base = {
        currentManifest: null, currentEncryptedDomain: null,
        baseFullBlob: {}, attempt: 0, upgradedInSession: false,
      };
      const first = await request.build({ ...base, currentDomainData: domain });
      const newer = { ...first.domainData, newer: true };
      const retry = await request.build({ ...base, attempt: 1, currentDomainData: newer });
      expect(retry.unchanged).toBe(true);
      return { success: true, saveState: "saved", fullBlob: {}, idempotentReplay: true };
    });
    await run();
    await vi.dynamicImportSettled();
    expect(syncGoalsPlanToPodCustodyBestEffort).not.toHaveBeenCalled();
  });

  it("fills only the gap after an older partial save without reviving deleted tasks", async () => {
    await run();
    const [first, second] = readTodoListState(domain).tasks;
    domain = { _private: { tasks: [
      { ...first, status: "done", title: "My edit" },
      { ...second, status: "deleted" },
    ] } };
    await run();
    const tasks = readTodoListState(domain).tasks;
    expect(tasks).toHaveLength(3);
    expect(tasks.find((item) => item.id === first!.id)).toMatchObject({ title: "My edit", status: "done" });
    expect(tasks.find((item) => item.id === second!.id)?.status).toBe("deleted");
    expect(tasks.filter((item) => item.status === "pending")).toHaveLength(1);
  });

  it("does not claim completion when the coordinator refuses the write", async () => {
    save.mockResolvedValueOnce({ success: false, saveState: "blocked_pending_unlock", fullBlob: {} });
    await expect(run()).rejects.toThrow("couldn’t be saved");
    expect(readTodoListState(domain).tasks).toHaveLength(0);
  });

  it("rejects a later item that would be truncated before saving the first", async () => {
    const input = structuredClone(selection);
    input.payload.todos[1]!.id = "gmail_todo_opaque:" + "1".repeat(220);
    await expect(run(input)).rejects.toThrow("Gmail follow-up is no longer available");
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects a directive without the server-issued todo shape", async () => {
    await expect(
      runGmailTodoDirective(
        {
          kind: "action",
          payload: {
            type: "gmail.create_todos",
            proposalId: "gmail_todo_opaque",
            todos: [
              { id: "gmail_todo_opaque:1", title: "one" },
              { id: "gmail_todo_opaque:1", title: "two" },
            ],
          },
        },
        "owner-1",
        "vault-key",
        "HCT:test",
      ),
    ).rejects.toThrow("Gmail follow-up is no longer available");
    expect(save).not.toHaveBeenCalled();
  });

  it("rejects a proposal item that does not belong to its server proposal", async () => {
    await expect(
      runGmailTodoDirective(
        {
          kind: "action",
          payload: {
            type: "gmail.create_todos",
            proposalId: "gmail_todo_current",
            todos: [
              {
                id: "gmail_todo_other:1",
                title: "Follow up: Project plan",
              },
            ],
          },
        },
        "owner-1",
        "vault-key",
        "HCT:test",
      ),
    ).rejects.toThrow("Gmail follow-up is no longer available");
    expect(save).not.toHaveBeenCalled();
  });
});
