import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/services/personal-knowledge-model-service", () => ({
  PersonalKnowledgeModelService: { loadDomainData: vi.fn(), loadDomainSnapshot: vi.fn() },
}));

vi.mock("@/lib/services/pkm-write-coordinator", async (loadActual) => ({
  ...await loadActual<typeof import("@/lib/services/pkm-write-coordinator")>(),
  PkmWriteCoordinator: { saveMergedDomain: vi.fn() },
}));

import {
  TODO_LIST_PKM_DOMAIN,
  TodoListPkmService,
  TODO_SOURCE_LABELS,
  agentTodoInput,
  buildTodo,
  calendarTodoInput,
  createTodo,
  gmailTodoInput,
  openTodoItems,
  readTodoListState,
  type TodoItem,
} from "@/lib/services/todo-list-pkm-service";
import { PkmWriteCoordinator } from "@/lib/services/pkm-write-coordinator";
import { PersonalKnowledgeModelService } from "@/lib/services/personal-knowledge-model-service";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import { readGoals, type Goal } from "@/lib/goals/goal-model";

const persistence = {
  userId: "owner-1",
  vaultKey: "vault-key",
  vaultOwnerToken: "owner-token",
};

const task: TodoItem = {
  id: "todo_1",
  title: "Walk after lunch",
  type: "manual",
  date: "2026-10-07",
  time: "13:00",
  status: "pending",
  sourceAgent: null,
  sourceId: null,
  link: null,
  notes: "A short walk",
  completedAt: null,
  deletedAt: null,
  createdAt: "2026-10-07T08:00:00.000Z",
  updatedAt: "2026-10-07T08:00:00.000Z",
};

const coordinatorContext = {
  currentManifest: null,
  currentEncryptedDomain: null,
  baseFullBlob: {},
  attempt: 0,
  upgradedInSession: false,
};

const goal: Goal = {
  id: "goal_1", title: "Stay active", outcome: "Walk on three days this week",
  category: "Wellbeing", status: "active", taskIds: [], revision: 1,
  createdAt: task.createdAt, updatedAt: task.updatedAt, completedAt: null, deletedAt: null,
};
const goalPersistence = { ...persistence, confirmedByUser: true as const };
const goalEdit = { ...goalPersistence, goalId: goal.id, expectedRevision: 1 };
const goalDomain = (items: Goal[] = [goal], tasks: TodoItem[] = [task]) => ({
  public_note: "preserve",
  _private: { tasks, goals: { schemaVersion: 1, items }, other: { keep: true } },
});

describe("Goals sharing the encrypted task domain", () => {
  beforeEach(() => { vi.clearAllMocks(); });

  it("refuses a stale rename or delayed commit after its owner review is no longer current", async () => {
    let current = true;
    await TodoListPkmService.update({ ...persistence, taskId: task.id, update: { title: "Reviewed name" },
      expectedRevision: 0, isCurrent: () => current });
    const write = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.lastCall![0];
    const saved = await write.build({ ...coordinatorContext, currentDomainData: goalDomain() });
    expect(readTodoListState(saved.domainData).tasks[0].title).toBe("Reviewed name");
    for (const tasks of [[], [{ ...task, revision: 1 }], [{ ...task, status: "deleted" as const }]]) {
      expect(() => write.build({ ...coordinatorContext, currentDomainData: goalDomain([goal], tasks) })).toThrow("This task changed");
    }
    expect(write.beforeEffect).toBeTypeOf("function");
    current = false;
    await expect(write.beforeEffect!()).rejects.toThrow("Session changed");
    expect(write.mayPublish!()).toBe(false);
  });

  it("fences reviewed task completion on each merge attempt", async () => {
    const automatic = { ...task, type: "automatic" as const };
    await TodoListPkmService.setStatus({ ...persistence, task: automatic, status: "done", expectedRevision: 0 });
    const { build } = vi.mocked(PkmWriteCoordinator.saveMergedDomain).mock.lastCall![0];
    const result = await build({ ...coordinatorContext, currentDomainData: goalDomain() });
    expect(readTodoListState(result.domainData).tasks[0]).toMatchObject({ id: task.id, status: "done", revision: 1 });
    for (const rows of [[], [{ ...task, revision: 1 }], [{ ...task, status: "deleted" as const }]]) {
      expect(() => build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain([goal], rows) }))
        .toThrow("This task changed");
    }
  });

  it("matches a restored draft to a live goal of the same name, never to one finished long ago", async () => {
    const read = vi.mocked(PersonalKnowledgeModelService.loadDomainData);
    const find = (item: Goal) => {
      read.mockResolvedValueOnce(goalDomain([item]));
      return GoalsPkmService.findSavedDraft({ ...persistence, draftId: "0d5c2c4e-8f1b-5a57-9f0d-000000000001", title: "stay  active" });
    };
    await expect(find(goal)).resolves.toEqual(goal);
    await expect(find({ ...goal, status: "completed", completedAt: goal.updatedAt })).resolves.toBeNull();
    await expect(find({ ...goal, status: "deleted", deletedAt: goal.updatedAt })).resolves.toBeNull();
  });

  it("loads private goals without interpreting a failed read as empty", async () => {
    const read = vi.mocked(PersonalKnowledgeModelService.loadDomainData);
    read.mockResolvedValueOnce(null).mockResolvedValueOnce(goalDomain());
    await expect(GoalsPkmService.load(persistence)).resolves.toEqual({ goals: [] });
    await expect(GoalsPkmService.load(persistence)).resolves.toEqual({ goals: [goal] });
    expect(readGoals({ goals: [goal] })).toEqual([]);
    read.mockRejectedValueOnce(new Error("unavailable"));
    await expect(GoalsPkmService.load(persistence)).rejects.toThrow("unavailable");
  });

  it("roundtrips goal links through existing task writes and preserves raw task records", async () => {
    const save = mockSuccessfulWrite();
    const rawTask = { ...task, futureField: { keep: "verbatim" } };
    const targetDate = "2028-02-29";
    const domain = goalDomain([{ ...goal, targetDate }], [rawTask]);
    await GoalsPkmService.setTaskLinks({ ...goalEdit, taskIds: [task.id] });
    const goalWrite = save.mock.calls[0]![0];
    const first = await goalWrite.build({ ...coordinatorContext, currentDomainData: domain });
    expect(first.domainData).toMatchObject({ public_note: "preserve", _private: { tasks: [rawTask], other: { keep: true } } });
    expect(readGoals(first.domainData)[0]).toMatchObject({ taskIds: [task.id], revision: 2 });
    expect(first.summary).toEqual({ item_count: 1, open_item_count: 1, completed_item_count: 0, last_updated: expect.any(String) });
    expect(goalWrite).toMatchObject({ domain: TODO_LIST_PKM_DOMAIN, userId: persistence.userId, vaultKey: persistence.vaultKey, vaultOwnerToken: persistence.vaultOwnerToken, confirmation: { confirmedByUser: true } });

    await TodoListPkmService.setStatus({ ...persistence, task, status: "done" });
    const second = await save.mock.calls[1]![0].build({ ...coordinatorContext, currentDomainData: first.domainData });
    expect(readGoals(second.domainData)).toEqual(readGoals(first.domainData));
    expect(readTodoListState(second.domainData).tasks[0]).toMatchObject({ status: "done" });
    // Completion belongs to the task; it cannot silently complete the goal.
    expect(readGoals(second.domainData)[0]?.status).toBe("active");
    await GoalsPkmService.update({ ...goalEdit, expectedRevision: 2, update: { title: "Updated goal", outcome: goal.outcome } });
    const third = await save.mock.calls[2]![0].build({ ...coordinatorContext, currentDomainData: second.domainData });
    expect((third.domainData._private as Record<string, unknown>).tasks).toEqual((second.domainData._private as Record<string, unknown>).tasks);
    expect(readGoals(third.domainData)[0]).toMatchObject({ category: goal.category, targetDate });

    await GoalsPkmService.savePlan({
      ...goalEdit, expectedRevision: 3,
      plan: { title: goal.title, outcome: goal.outcome, targetDate: null, taskIds: [task.id] },
    });
    const cleared = await save.mock.calls[3]![0].build({ ...coordinatorContext, currentDomainData: third.domainData });
    expect(readGoals(cleared.domainData)[0]).toMatchObject({ targetDate: null, taskIds: [task.id] });
  });

  it("checks the durable draft against a fresh owner snapshot after an uncertain save", async () => {
    const draftId = "12345678-1234-4123-8123-123456789abc";
    const savedGoal = { ...goal, id: "goal_" + draftId };
    vi.mocked(PersonalKnowledgeModelService.loadDomainSnapshot).mockResolvedValueOnce({
      snapshot: null, data: goalDomain([savedGoal]),
    });
    await expect(GoalsPkmService.findByDraft({ ...persistence, draftId })).resolves.toEqual(savedGoal);
    expect(PersonalKnowledgeModelService.loadDomainSnapshot).toHaveBeenCalledWith({
      ...persistence, domain: TODO_LIST_PKM_DOMAIN, force: true,
    });
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
  });

  it("identifies a missing task before the first save can write a goal", async () => {
    vi.mocked(PkmWriteCoordinator.saveMergedDomain).mockImplementationOnce(async ({ build }) => {
      expect(() => build({ ...coordinatorContext, currentDomainData: goalDomain([], []) })).toThrow("task_unavailable");
      return { success: false, saveState: "failed", fullBlob: {} };
    });
    await expect(GoalsPkmService.create({ title: goal.title, outcome: goal.outcome, taskIds: [task.id] }, goalPersistence))
      .resolves.toMatchObject({ result: { success: false }, rejection: "task_unavailable" });
  });

  it("verifies a lost goal acknowledgement and only undoes untouched steps", async () => {
    const params = { ...goalPersistence, draftId: "12345678-1234-5123-8123-123456789abc", isCurrent: () => true };
    const plan = { title: "Prepare", outcome: "Ready", steps: ["Review"], taskIds: [] };
    let domain = goalDomain();
    const write = vi.mocked(PkmWriteCoordinator.saveMergedDomain);
    const snapshot = vi.mocked(PersonalKnowledgeModelService.loadDomainSnapshot);
    const commit: Parameters<typeof write.mockImplementation>[0] = async ({ build }) => {
      const next = await build({ ...coordinatorContext, currentDomainData: domain });
      domain = next.domainData as typeof domain;
      return { success: true, saveState: "saved", fullBlob: {} };
    };
    const read = async () => ({ snapshot: null, data: domain });
    write.mockImplementationOnce(async input => { await commit(input); throw new Error("lost response"); });
    snapshot.mockImplementationOnce(read);
    const saved = await GoalsPkmService.saveChatGoal(plan, params);
    expect(saved.id).toBe("goal_" + params.draftId);
    expect(write).toHaveBeenCalledTimes(1);
    expect(snapshot).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
    const first = domain;
    write.mockImplementationOnce(commit);
    snapshot.mockImplementationOnce(read);
    await expect(GoalsPkmService.saveChatGoal(plan, params)).resolves.toEqual(saved);
    expect(domain).toEqual(first);
    const step = domain._private.tasks[0]!;
    step.revision = 2;
    write.mockImplementationOnce(commit);
    await expect(GoalsPkmService.undoChatGoal(params)).rejects.toThrow("goal_conflict");
    step.revision = 1;
    write.mockImplementationOnce(commit);
    snapshot.mockImplementationOnce(read);
    await GoalsPkmService.undoChatGoal(params);
    expect(domain._private.goals.items).toEqual([goal, expect.objectContaining({ status: "deleted" })]);
    expect(domain._private.tasks).toEqual([expect.objectContaining({ status: "deleted" }), task]);
  });

  it("never confirms a missing goal or writes after an owner switch", async () => {
    const params = { ...goalPersistence, draftId: "12345678-1234-5123-8123-123456789abc", isCurrent: () => false };
    const plan = { title: "Prepare", outcome: "Ready", steps: [], taskIds: [] };
    await expect(GoalsPkmService.saveChatGoal(plan, params)).rejects.toThrow();
    expect(PkmWriteCoordinator.saveMergedDomain).not.toHaveBeenCalled();
    mockSuccessfulWrite();
    vi.mocked(PersonalKnowledgeModelService.loadDomainSnapshot).mockResolvedValueOnce({ snapshot: null, data: goalDomain() });
    await expect(GoalsPkmService.saveChatGoal(plan, { ...params, isCurrent: () => true })).rejects.toThrow("goal_conflict");
  });

  it("creates one unscheduled goal identity across retries without overwriting other goals", async () => {
    const save = mockSuccessfulWrite();
    const { goalId } = await GoalsPkmService.create({ title: "New outcome", outcome: "Reviewed criteria" }, goalPersistence);
    const build = save.mock.calls[0]![0].build;
    const first = await build({ ...coordinatorContext, currentDomainData: goalDomain() });
    const newer = { ...goal, title: "Concurrent owner edit", revision: 2 };
    const retried = await build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain([newer]) });
    expect(readGoals(retried.domainData)).toEqual([newer, expect.objectContaining({ id: goalId, revision: 1, taskIds: [], status: "active" })]);
    expect(readGoals(first.domainData)[1]).toEqual(readGoals(retried.domainData)[1]);
    const replay = await build({ ...coordinatorContext, currentDomainData: retried.domainData });
    expect(replay.unchanged).toBe(true);
  });

  it("commits reviewed steps and their goal links together and does not recreate steps on replay", async () => {
    const save = mockSuccessfulWrite();
    const { goalId } = await GoalsPkmService.create({
      title: goal.title, outcome: goal.outcome, targetDate: "2028-02-29",
      taskIds: [task.id], steps: ["Organize the approved file"],
    }, goalPersistence);
    const build = save.mock.calls[0]![0].build;
    const rawTask = { ...task, futureField: "preserve" };
    const first = await build({ ...coordinatorContext, currentDomainData: goalDomain([goal], [rawTask]) });
    const step = readTodoListState(first.domainData).tasks.find(item => item.title === "Organize the approved file");
    expect(step).toMatchObject({ type: "manual", status: "pending", revision: 1, date: null, time: null });
    expect(readGoals(first.domainData).find(item => item.id === goalId))
      .toMatchObject({ targetDate: "2028-02-29", taskIds: [task.id, step?.id] });
    expect(first.domainData).toMatchObject({ _private: { tasks: [expect.any(Object), rawTask] } });
    expect(await build({ ...coordinatorContext, attempt: 1, currentDomainData: first.domainData }))
      .toMatchObject({ unchanged: true, domainData: first.domainData });
  });

  it("rejects stale edits and cannot revive deleted goals", async () => {
    const save = mockSuccessfulWrite();
    await GoalsPkmService.update({ ...goalEdit, update: { title: "Late edit", outcome: goal.outcome } });
    const build = save.mock.calls[0]![0].build;
    await build({ ...coordinatorContext, currentDomainData: goalDomain() });
    expect(() => build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain([{ ...goal, revision: 2 }]) })).toThrow("goal_conflict");
    expect(() => build({ ...coordinatorContext, currentDomainData: goalDomain([{ ...goal, status: "deleted", deletedAt: goal.updatedAt }]) })).toThrow("goal_conflict");
    expect(() => build({ ...coordinatorContext, currentDomainData: goalDomain([]) })).toThrow("goal_conflict");
  });

  it("checks new plan links on the same revision as the rest of the edit", async () => {
    const save = mockSuccessfulWrite();
    const plan = { title: "Updated outcome", outcome: goal.outcome, taskIds: [task.id] };
    const steps = ["Collect", "Submit", "Verify"];
    await GoalsPkmService.savePlan({ ...goalEdit, plan: { ...plan, steps } });
    const build = save.mock.calls[0]![0].build;
    const updated = await build({ ...coordinatorContext, currentDomainData: goalDomain() });
    const rows = readTodoListState(updated.domainData).tasks.slice(0, 3);
    expect(rows.map(row => row.title)).toEqual(steps);
    const expected = { ...plan, revision: 2, taskIds: [task.id, ...rows.map(row => row.id)] };
    expect(readGoals(updated.domainData)[0]).toMatchObject(expected);
    const retry = await build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain() });
    expect(readGoals(retry.domainData)[0]).toMatchObject(expected);
    expect(() => build({ ...coordinatorContext, attempt: 2, currentDomainData: updated.domainData }))
      .toThrow("goal_conflict");
    expect(() => build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain([goal], []) }))
      .toThrow("task_unavailable");
  });

  it("allows a saved task to support multiple goals but refuses missing/deleted task links on retry", async () => {
    const save = mockSuccessfulWrite();
    const other = { ...goal, id: "goal_2", taskIds: [task.id] };
    await GoalsPkmService.setTaskLinks({ ...goalEdit, taskIds: [task.id] });
    const build = save.mock.calls[0]![0].build;
    const linked = await build({ ...coordinatorContext, currentDomainData: goalDomain([goal, other]) });
    expect(readGoals(linked.domainData).map((row) => row.taskIds)).toEqual([[task.id], [task.id]]);
    for (const tasks of [[], [{ ...task, status: "deleted" as const, deletedAt: task.updatedAt }]]) {
      expect(() => build({ ...coordinatorContext, attempt: 1, currentDomainData: goalDomain([goal, other], tasks) })).toThrow("task_unavailable");
    }
    expect(() => GoalsPkmService.setTaskLinks({ ...goalEdit, taskIds: [task.id, task.id] })).toThrow("invalid_goal");
  });

  it("retains deletion receipts and removes links without mutating task state", async () => {
    const save = mockSuccessfulWrite();
    await GoalsPkmService.setTaskLinks({ ...goalEdit, taskIds: [] });
    const unlinked = await save.mock.calls[0]![0].build({ ...coordinatorContext, currentDomainData: goalDomain([{ ...goal, taskIds: [task.id] }], []) });
    expect(readGoals(unlinked.domainData)[0]).toMatchObject({ taskIds: [], revision: 2 });
    await GoalsPkmService.setStatus({ ...goalEdit, status: "completed" });
    const completed = await save.mock.calls[1]![0].build({ ...coordinatorContext, currentDomainData: goalDomain() });
    expect(readGoals(completed.domainData)[0]).toMatchObject({ status: "completed", completedAt: expect.any(String), revision: 2 });
    await GoalsPkmService.setStatus({ ...goalEdit, expectedRevision: 2, status: "deleted" });
    const deleted = await save.mock.calls[2]![0].build({ ...coordinatorContext, currentDomainData: completed.domainData });
    expect(readGoals(deleted.domainData)[0]).toMatchObject({ status: "deleted", deletedAt: expect.any(String), revision: 3 });
    expect((deleted.domainData._private as Record<string, unknown>).tasks).toEqual([task]);
  });

  it("blocks unsupported or malformed saved goals rather than erasing them", async () => {
    const save = mockSuccessfulWrite();
    await GoalsPkmService.create({ title: goal.title, outcome: goal.outcome }, goalPersistence);
    const build = save.mock.calls[0]![0].build;
    for (const envelope of [{ schemaVersion: 2, items: [goal] }, { schemaVersion: 1, items: [goal, goal] }, { schemaVersion: 1, items: [{ ...goal, revision: -1 }] }, { schemaVersion: 1, items: [{ ...goal, status: ["active"] }] }]) {
      expect(() => build({ ...coordinatorContext, currentDomainData: { _private: { goals: envelope } } })).toThrow();
    }
    const extended = { ...goal, futureField: "retain" };
    const saved = await build({ ...coordinatorContext, currentDomainData: { _private: { goals: { schemaVersion: 1, futureEnvelope: "retain", items: [extended] } } } });
    expect(saved.domainData).toMatchObject({ _private: { goals: { futureEnvelope: "retain", items: [extended, expect.any(Object)] } } });
  });

  it("requires explicit confirmation before entering the protected write coordinator", async () => {
    const save = mockSuccessfulWrite();
    const unconfirmed = { ...goalEdit, confirmedByUser: false as unknown as true };
    expect(() => GoalsPkmService.setStatus({ ...unconfirmed, status: "completed" })).toThrow("confirmation_required");
    expect(save).not.toHaveBeenCalled();
  });
});

function mockSuccessfulWrite() {
  const save = vi.mocked(PkmWriteCoordinator.saveMergedDomain);
  save.mockImplementation(async () => ({
    success: true,
    saveState: "saved",
    fullBlob: {},
  }));
  return save;
}

describe("TodoListPkmService", () => {
  it.each([
    ["2024-02-29", "2024-02-29"], ["2099-01-01", "2099-01-01"],
    [" 2026-11-20 ", "2026-11-20"], ["2026-02-31", null],
    ["2025-02-29", null], ["2026-04-31", null], ["2026-13-01", null],
    ["2026-01-00", null], ["0000-01-01", null], ["2026-11-20junk", null],
  ])("normalizes the saved calendar date %s without dropping its task", (date, expected) => {
    const state = readTodoListState({ _private: { tasks: [{ ...task, date, time: "99:99" }] } });
    expect(state.tasks).toHaveLength(1);
    expect(state.tasks[0]).toMatchObject({ id: task.id, title: task.title, date: expected, time: null });
  });

  it("changes only the selected task and preserves unknown saved fields and opaque records", async () => {
    const save = mockSuccessfulWrite();
    const changed = { ...task, futureField: { keep: "selected" } };
    const retained = { ...task, id: "todo_other", futureField: { keep: "unrelated" } };
    const opaque = { id: "future_record", schemaVersion: 8, payload: { keep: true } };
    await TodoListPkmService.setStatus({ ...persistence, task, status: "done" });
    const plan = await save.mock.calls[0]![0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: [changed, retained, opaque], selectedCapabilities: ["calendar"] } },
    });
    const records = (plan.domainData._private as Record<string, unknown>).tasks;
    expect(records).toContainEqual(retained);
    expect(records).toContainEqual(opaque);
    expect(records).toContainEqual(expect.objectContaining({ id: task.id, status: "done", futureField: changed.futureField }));
    expect(readTodoListState(plan.domainData).selectedCapabilities).toEqual(["calendar"]);
    expect(plan.summary.item_count).toBe(2);
    expect(() => save.mock.calls[0]![0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: { futureSchema: 8 } } },
    })).toThrow("unsupported_task_records");
    const duplicates = [
      { ...task, title: "Older", updatedAt: "2026-10-06T08:00:00.000Z", extension: "older" },
      { ...task, title: "Newer", updatedAt: "2026-10-08T08:00:00.000Z", extension: "newer" },
    ];
    expect(() => save.mock.calls[0]![0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: duplicates } },
    })).toThrow("ambiguous_task_identity");
    await TodoListPkmService.saveSourceChoices({ ...persistence, selectedCapabilities: [] });
    const choices = await save.mock.calls[1]![0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: duplicates } },
    });
    expect((choices.domainData._private as Record<string, unknown>).tasks).toEqual(duplicates);
    await createTodo({ id: opaque.id, title: "A new task" }, persistence);
    expect(() => save.mock.calls[2]![0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: [opaque] } },
    })).toThrow("unsupported_task_identity");
  });
  it("preserves source choices and goal links across shared encrypted task writes", async () => {
    const save = mockSuccessfulWrite();
    const retained = { ...task, id: "todo_unrelated", futureField: { keep: true } };
    await TodoListPkmService.saveSourceChoices({ ...persistence, selectedCapabilities: ["calendar"] });
    const choices = await save.mock.calls[0]![0].build({
      ...coordinatorContext, currentDomainData: goalDomain([goal], [task, retained]),
    });
    await GoalsPkmService.setTaskLinks({ ...goalEdit, taskIds: [task.id] });
    const linked = await save.mock.calls[1]![0].build({
      ...coordinatorContext, currentDomainData: choices.domainData,
    });
    await TodoListPkmService.setStatus({ ...persistence, task, status: "done" });
    const completed = await save.mock.calls[2]![0].build({
      ...coordinatorContext, currentDomainData: linked.domainData,
    });
    expect(readTodoListState(completed.domainData)).toMatchObject({ selectedCapabilities: ["calendar"] });
    expect(readGoals(completed.domainData)).toEqual(readGoals(linked.domainData));
    expect(readGoals(completed.domainData)[0]?.taskIds).toEqual([task.id]);
    expect((completed.domainData._private as Record<string, unknown>).tasks).toContainEqual(retained);
  });
  it("saves source choices only in encrypted private memory, preserves tasks and reloads all-off", async () => {
    const save = mockSuccessfulWrite();
    const retained = { ...task, ownerExtension: "preserve" };
    await TodoListPkmService.saveSourceChoices({ ...persistence, selectedCapabilities: [] });
    const plan = await save.mock.calls[0][0].build({ ...coordinatorContext,
      currentDomainData: { _private: { tasks: [retained], unrelated: "preserved" } },
    });
    expect(plan.domainData).toMatchObject({ _private: { selectedCapabilities: [], tasks: [task], unrelated: "preserved" } });
    expect(((plan.domainData as Record<string, unknown>)._private as Record<string, unknown>).tasks).toEqual([retained]);
    expect(plan.summary).not.toHaveProperty("selectedCapabilities");
    expect(readTodoListState(plan.domainData as Record<string, unknown>)).toMatchObject({ selectedCapabilities: [], tasks: [task] });
    expect(readTodoListState({ selectedCapabilities: ["gmail"], _private: { tasks: [task] } })).not.toHaveProperty("selectedCapabilities");
  });
  it("saves a mailbox name only in encrypted private memory, and later task writes keep it", async () => {
    const save = mockSuccessfulWrite();
    await TodoListPkmService.saveMailboxName(persistence, "Alex@example.com", "Studio");
    const request = save.mock.calls[0]![0];
    const plan = await request.build({ ...coordinatorContext, currentDomainData: { _private: { tasks: [task], unrelated: "preserved" } } });
    const { _private: sealed, ...open } = plan.domainData as Record<string, unknown>;
    expect(sealed).toMatchObject({ mailboxNames: [{ address: "alex@example.com", name: "Studio" }], tasks: [task], unrelated: "preserved" });
    // What travels beside the sealed part says nothing about it.
    expect(JSON.stringify([open, plan.summary, request.idempotencyScope, request.confirmation])).not.toMatch(/studio|alex/i);
    await TodoListPkmService.setStatus({ ...persistence, task, status: "done" });
    const later = await save.mock.calls[1]![0].build({ ...coordinatorContext, currentDomainData: plan.domainData });
    expect(readTodoListState(later.domainData)).toMatchObject({ mailboxNames: [{ address: "alex@example.com", name: "Studio" }] });
    await TodoListPkmService.saveMailboxName(persistence, "alex@example.com", "");
    const emptied = await save.mock.calls[2]![0].build({ ...coordinatorContext, currentDomainData: later.domainData });
    expect(readTodoListState(emptied.domainData).mailboxNames).toEqual([]);
  });
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("treats an absent domain as empty but preserves a failed read as an error", async () => {
    const read = vi.mocked(PersonalKnowledgeModelService.loadDomainData);
    read.mockResolvedValueOnce(null);
    await expect(TodoListPkmService.load(persistence)).resolves.toEqual({ tasks: [] });
    read.mockRejectedValueOnce(new Error("unavailable"));
    await expect(TodoListPkmService.load(persistence)).rejects.toThrow("unavailable");
  });

  it.each(Object.keys(TODO_SOURCE_LABELS))("retains %s attribution through encrypted-record normalization", (source) => {
    const input = agentTodoInput("review:fixture", { source: source as keyof typeof TODO_SOURCE_LABELS, title: "Review — مرحباً 📁", href: "/one/feed" });
    expect(input).not.toBeNull();
    const value = buildTodo(input!);
    expect(readTodoListState({ _private: { tasks: [value] } }).tasks[0]).toMatchObject({ sourceAgent: source, link: "/one/feed", date: null });
  });

  it("rejects malformed task metadata and unsafe navigation instead of inventing a task", () => {
    for (const href of ["//evil.example/one", "/\\evil.example", "javascript:alert(1)", "https://outside.example", "/one/../login"]) {
      expect(agentTodoInput("fixture", { source: "drive", title: "Review", href })).toBeNull();
    }
    expect(agentTodoInput("", { source: "drive", title: "Review", href: "/one/feed" })).toBeNull();
    expect(agentTodoInput("fixture", { source: "drive", title: " ", href: "/one/feed" })).toBeNull();
    expect(agentTodoInput("fixture", { source: "__proto__" as "drive", title: "Review", href: "/one/feed" })).toBeNull();
    expect(buildTodo({ title: "Calendar item", type: "automatic", source: "calendar", sourceId: "event-1", link: "/logout" }).link).toBeNull();
    const unknown = { ...task, type: "automatic", sourceAgent: "future-agent" };
    expect(readTodoListState({ _private: { tasks: [unknown] } }).tasks[0]?.sourceAgent).toBe("agent");
  });

  it("reads task details only from the private encrypted branch", () => {
    expect(
      readTodoListState({
        tasks: [{ ...task, title: "Wrong branch" }],
        _private: {
          tasks: [
            task,
            { id: "broken", title: "", createdAt: "now", updatedAt: "now" },
          ],
        },
      }),
    ).toEqual({ tasks: [{ ...task, revision: 0 }] });
  });

  it("creates a safe automatic input from a confirmed Calendar event", () => {
    expect(
      calendarTodoInput({
        id: "calendar-event-1",
        title: "Meet with Sarukhan",
        start: { date: "2026-10-08" },
        conference_url: "https://meet.google.com/abc-defg-hij",
      }),
    ).toMatchObject({
      id: "calendar_calendar-event-1",
      title: "Meet with Sarukhan",
      type: "automatic",
      date: "2026-10-08",
      time: null,
      source: "calendar",
      sourceId: "calendar-event-1",
      link: "https://meet.google.com/abc-defg-hij",
    });
  });

  it("creates an opaque Gmail follow-up without a provider message id", () => {
    expect(
      gmailTodoInput({
        id: "gmail_todo_opaque:1",
        title: "Follow up: Project plan",
      }),
    ).toEqual({
      id: "gmail_gmail_todo_opaque:1",
      title: "Follow up: Project plan",
      type: "automatic",
      source: "gmail",
      sourceId: "gmail_todo_opaque:1",
    });
  });

  it("writes owner-created task details under the encrypted private domain", async () => {
    const save = mockSuccessfulWrite();

    await createTodo({ ...task, type: "manual", source: null }, persistence);

    const captured = save.mock.calls[0]?.[0];
    expect(captured?.domain).toBe(TODO_LIST_PKM_DOMAIN);
    expect(captured?.confirmation).toMatchObject({
      confirmedByUser: true,
      source: "one_todo_list_owner_confirmed_add",
    });
    const plan = await captured!.build({
      currentDomainData: { public_note: "leave untouched" },
      ...coordinatorContext,
    });
    expect(plan.domainData).toMatchObject({
      public_note: "leave untouched",
      _private: {
        tasks: [expect.objectContaining({ id: task.id, title: task.title })],
      },
    });
    expect(plan.summary).toMatchObject({
      item_count: 1,
      open_item_count: 1,
      completed_item_count: 0,
    });
  });

  it("preserves reviewed suggestion links, deduplicates retries and does not claim a booking", async () => {
    const save = mockSuccessfulWrite();
    const input = { id: `suggested_${"a".repeat(64)}`, title: "Prepare meeting notes", type: "manual" as const, source: "calendar" as const, sourceId: "calendar-opaque", link: "/one/calendar" };
    const existing = buildTodo(input);
    expect(existing.link).toBe("/one/calendar");
    expect(readTodoListState({ _private: { tasks: [existing] } }).tasks[0]?.link).toBe("/one/calendar");
    await createTodo(input, persistence);
    const captured = save.mock.calls[0]![0];
    expect(captured.confirmation.source).toBe("one_todo_list_owner_confirmed_add");
    const plan = await captured.build({ ...coordinatorContext, currentDomainData: { _private: { tasks: [{ ...existing, status: "done", completedAt: "2026-10-22T00:00:00Z" }] } } });
    const stored = readTodoListState(plan.domainData).tasks;
    expect(stored).toHaveLength(1);
    expect(stored[0]).toMatchObject({ id: existing.id, status: "done", link: "/one/calendar" });
  });

  it("persists completion before an item leaves the active list", async () => {
    const save = mockSuccessfulWrite();

    await TodoListPkmService.setStatus({
      ...persistence,
      task,
      status: "done",
    });

    const captured = save.mock.calls[0]?.[0];
    expect(captured?.confirmation).toMatchObject({
      confirmedByUser: true,
      source: "one_todo_list_owner_confirmed_status",
    });
    const plan = await captured!.build({
      currentDomainData: { _private: { tasks: [task] } },
      ...coordinatorContext,
    });
    const stored = readTodoListState(plan.domainData).tasks;
    expect(stored[0]).toMatchObject({ id: task.id, status: "done" });
    expect(stored[0]?.completedAt).toEqual(expect.any(String));
    expect(openTodoItems(stored)).toEqual([]);
  });

  it("keeps an encrypted tombstone when an automatic Calendar row is dismissed", async () => {
    const save = mockSuccessfulWrite();
    const automatic = buildTodo(
      {
        id: "calendar_event-1",
        title: "Meet with Sarukhan",
        type: "automatic",
        source: "calendar",
        sourceId: "event-1",
        date: "2026-10-08",
        time: "20:30",
      },
      "2026-10-07T08:00:00.000Z",
    );

    await TodoListPkmService.remove({ ...persistence, task: automatic });

    const captured = save.mock.calls[0]?.[0];
    const plan = await captured!.build({
      currentDomainData: { _private: { tasks: [] } },
      ...coordinatorContext,
    });
    expect(readTodoListState(plan.domainData).tasks).toEqual([
      expect.objectContaining({ id: automatic.id, status: "deleted" }),
    ]);
  });
  it("persists completion for a provider projection not yet in encrypted tasks", async () => {
    const save = mockSuccessfulWrite();
    const automatic = buildTodo(
      {
        id: "calendar_existing-event",
        title: "Existing calendar event",
        type: "automatic",
        source: "calendar",
        sourceId: "existing-event",
      },
      task.createdAt,
    );
    await TodoListPkmService.setStatus({
      ...persistence,
      task: automatic,
      status: "done",
    });
    const plan = await save.mock.calls[0]![0].build({
      ...coordinatorContext,
      currentDomainData: { _private: { tasks: [] } },
    });
    const restored = readTodoListState(
      JSON.parse(JSON.stringify(plan.domainData)),
    ).tasks;
    expect(restored).toHaveLength(1);
    expect(restored[0]).toMatchObject({
      id: automatic.id,
      sourceId: "existing-event",
      status: "done",
      createdAt: task.createdAt,
      revision: 1,
    });
    expect(restored[0]!.completedAt).toEqual(expect.any(String));
    expect(openTodoItems(restored)).toEqual([]);
  });
  it("stale completion cannot resurrect a deleted row", async () => {
    const save = mockSuccessfulWrite();
    const deleted = {
      ...task,
      status: "deleted" as const,
      deletedAt: "2026-10-08T00:00:00.000Z",
      updatedAt: "2026-10-08T00:00:00.000Z",
      revision: 4,
    };
    await TodoListPkmService.setStatus({
      ...persistence,
      task,
      status: "done",
    });
    const plan = await save.mock.calls[0]![0].build({
      ...coordinatorContext,
      currentDomainData: { _private: { tasks: [deleted] } },
    });
    expect(readTodoListState(plan.domainData).tasks).toEqual([deleted]);
    expect(plan.summary).toMatchObject({
      completed_item_count: 0,
      open_item_count: 0,
    });
  });
  it("completion uses the latest edited record after a write retry", async () => {
    const save = mockSuccessfulWrite();
    await TodoListPkmService.setStatus({
      ...persistence,
      task,
      status: "done",
    });
    const build = save.mock.calls[0]![0].build;
    await build({
      ...coordinatorContext,
      currentDomainData: { _private: { tasks: [task] } },
    });
    const latest = {
      ...task,
      title: "Owner correction",
      notes: "Keep the newer notes",
      revision: 7,
    };
    const retried = await build({
      ...coordinatorContext,
      attempt: 1,
      currentDomainData: { _private: { tasks: [latest] } },
    });
    expect(readTodoListState(retried.domainData).tasks[0]).toMatchObject({
      title: latest.title,
      notes: latest.notes,
      revision: 8,
      status: "done",
      createdAt: task.createdAt,
    });
  });
  it("changing one task preserves all large legacy records beyond the former display cap", async () => {
    const save = mockSuccessfulWrite();
    const rows = Array.from({ length: 401 }, (_, i) => ({
      ...task,
      id: `legacy-${i}`,
      title: `title-${i}:` + "T".repeat(1000),
      notes: "N".repeat(5000),
      revision: 9,
    }));
    await TodoListPkmService.setStatus({
      ...persistence,
      task: rows[0]!,
      status: "done",
    });
    const plan = await save.mock.calls[0]![0].build({
      ...coordinatorContext,
      currentDomainData: { _private: { tasks: rows } },
    });
    const restored = readTodoListState(
      JSON.parse(JSON.stringify(plan.domainData)),
    ).tasks;
    expect(restored).toHaveLength(401);
    expect(restored.find((row) => row.id === "legacy-400")).toEqual(rows[400]);
    expect(restored.find((row) => row.id === "legacy-0")).toMatchObject({
      status: "done",
      revision: 10,
    });
  });
});

it("reuses each mail obligation and stops only the fulfilled document watch", async () => {
  vi.clearAllMocks();
  const save = mockSuccessfulWrite();
  const source = "ms1."+"x".repeat(32);
  const first = {key:"a".repeat(64), source_kind:"mail_thread" as const, account:"mail-c", connection:"slot-c", thread:source, source,
    title:"Get signed copy",participant:"Professor", debtor:"professor@example.test", waiting_on:"participant" as const,
    fulfilment:"Signed agreement", quote:"I will send the signed agreement on the 29th.",document:"Signed agreement",promised_wording:"on the 29th",due_date:"2026-11-29"};
  const second = {...first, key:"b".repeat(64),title:"Get pricing",quote:"I will send pricing."};
  let domain: Record<string,unknown> = {};
  async function apply(write: Promise<unknown>) {
    await write;
    const plan = await save.mock.calls.at(-1)![0].build({...coordinatorContext,currentDomainData:domain});
    domain = plan.domainData;
    return readTodoListState(domain).tasks;
  }
  await apply(TodoListPkmService.trackMail(persistence,first));
  await apply(TodoListPkmService.trackMail(persistence,second));
  let rows=await apply(TodoListPkmService.trackMail(persistence,first));
  expect(rows).toHaveLength(2);
  expect(rows.find(row => row.mailFollowup?.key === first.key)).toMatchObject({date:"2026-11-29", time:null, mailFollowup:{debtor:"professor@example.test",source,fulfilment:"Signed agreement",promised_wording:"on the 29th"}});
  rows=await apply(TodoListPkmService.updateMail(persistence,rows.find(r=>r.mailFollowup?.key===first.key)!,{watching:true}));
  rows=await apply(TodoListPkmService.updateMail(persistence,rows.find(r=>r.mailFollowup?.key===first.key)!,{received:{source,filename:"signed.pdf"}}));
  expect(rows.find(r=>r.mailFollowup?.key===first.key)).toMatchObject({status:"done",mailFollowup:{watching:false}});
  expect(rows.find(r=>r.mailFollowup?.key===second.key)?.status).toBe("pending");
});

it("tracking an email that is already tracked writes nothing, so the second save is never refused", async () => {
  vi.clearAllMocks();
  const save = mockSuccessfulWrite();
  const source = "ms1." + "y".repeat(32);
  const finding = { key: "c".repeat(64), source_kind: "mail_thread" as const, account: "mail-d", connection: "slot-d", thread: source, source,
    title: "Get the signed NDA", participant: "Sharukhan", debtor: "sharukhan@example.test", waiting_on: "participant" as const,
    fulfilment: "Signed NDA", quote: "I will email the signed NDA as a PDF attachment by December 5.", document: "Signed NDA",
    promised_wording: "by December 5", due_date: "2026-12-05" };
  await TodoListPkmService.trackMail(persistence, finding);
  const created = await save.mock.calls.at(-1)![0].build({ ...coordinatorContext, currentDomainData: {} });
  expect(created.unchanged).toBeUndefined();
  expect(readTodoListState(created.domainData).tasks).toHaveLength(1);

  // The same email again, with a draft this time: the stored Task is the answer, nothing is committed.
  await TodoListPkmService.trackMail(persistence, { ...finding, draft: { to: "sharukhan@example.test", subject: "Re: NDA", body: "Could you send it?" } });
  const again = await save.mock.calls.at(-1)![0].build({ ...coordinatorContext, currentDomainData: created.domainData });
  expect(again.unchanged).toBe(true);
  expect(again.domainData).toBe(created.domainData);

  // One the owner took off and tracks again is open again.
  const [kept] = readTodoListState(created.domainData).tasks;
  const removed = { _private: { tasks: [{ ...kept!, status: "deleted", deletedAt: new Date().toISOString() }] } };
  const reopened = await save.mock.calls.at(-1)![0].build({ ...coordinatorContext, currentDomainData: removed });
  expect(readTodoListState(reopened.domainData).tasks).toEqual([expect.objectContaining({ id: kept!.id, status: "pending", deletedAt: null, revision: kept!.revision! + 1 })]);
});

describe("personal Task reminders", () => {
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  function store(initial: TodoItem[]) {
    let domain: Record<string, unknown> = { _private: { tasks: initial } };
    const save = vi.mocked(PkmWriteCoordinator.saveMergedDomain);
    save.mockImplementation(async write => {
      const plan = await write.build({ ...coordinatorContext, currentDomainData: domain });
      await write.beforeEffect?.();
      if (!plan.unchanged) domain = plan.domainData;
      return { success: true, saveState: "saved", fullBlob: {}, idempotentReplay: !!plan.unchanged };
    });
    return (id: string) => readTodoListState(domain).tasks.find(row => row.id === id)!;
  }
  const original = { ...task, revision: 1 };
  const makeMail = (key: string): TodoItem => {
    const source = "ms1." + key.repeat(32);
    return { ...original, id: source, sourceAgent: "gmail", mailFollowup: {
      key: key.repeat(64), account: "account", connection: "grant", source_kind: "mail_thread",
      source, thread: source, title: "Get signed report", participant: "Professor",
      debtor: "professor@example.test", waiting_on: "participant", fulfilment: "Signed project report",
      quote: "I will send the signed report", document: "Signed report", promised_wording: null,
    } };
  };

  it("atomically completes only the matched watched Task and cancels its pending reminder", async () => {
    const first = makeMail("a"), other = makeMail("b");
    const row = store([first, other]);
    const dueAt = at(60_000);
    await TodoListPkmService.setPersonalReminder(persistence, first, dueAt);
    await TodoListPkmService.setPersonalReminder(persistence, other, dueAt);
    const watched = row(first.id), unaffected = row(other.id);
    expect(watched).toMatchObject({ mailFollowup: { watching: true }, personalReminder: { dueAt, state: "pending" } });
    const source = "ms1." + "z".repeat(32);
    await TodoListPkmService.updateMail(persistence, watched, { received: { source, filename: "signed.pdf" } }, () => true, async () => {});
    expect(row(first.id)).toMatchObject({ status: "done", revision: 3,
      personalReminder: { ...watched.personalReminder, state: "cancelled" },
      mailFollowup: { watching: false, received: { source, filename: "signed.pdf" } } });
    expect(row(other.id)).toEqual(unaffected);
    await TodoListPkmService.setStatus({ ...persistence, task: row(first.id), status: "pending" });
    expect(row(first.id).personalReminder?.state).toBe("cancelled");
  });

  it("claims a due Mail reminder only for the persisted watched source and its current grant", async () => {
    const original = makeMail("a");
    const pending = {
      ...original,
      mailFollowup: { ...original.mailFollowup!, watching: true },
      personalReminder: { id: crypto.randomUUID(), dueAt: at(-60_000), state: "pending" as const },
    };
    const row = store([pending]);
    const now = at(0);
    const current = () => true;
    const verify = vi.fn(async () => {});
    expect(await TodoListPkmService.claimReminder(persistence, pending, now, current)).toBe(false);
    for (const change of [{ connection: "other" }, { thread: "wrong" }, { source: "wrong" }, { account: "other" }]) {
      const stale = { ...pending, mailFollowup: { ...pending.mailFollowup, ...change } };
      expect(await TodoListPkmService.claimReminder(persistence, stale, now, current, verify)).toBe(false);
    }
    await expect(TodoListPkmService.claimReminder(persistence, pending, now, current, async () => {
      throw new Error("Grant revoked");
    })).rejects.toThrow("Grant revoked");
    expect(row(pending.id).personalReminder).toEqual(pending.personalReminder);
    expect(await TodoListPkmService.claimReminder(persistence, pending, now, current, verify)).toBe(true);
    expect(row(pending.id).personalReminder?.state).toBe("delivered");
    expect(await TodoListPkmService.claimReminder(persistence, pending, now, current, verify)).toBe(false);
  });

  it("preserves legacy rows, and a deleted Task cannot deliver a stale pending reminder", async () => {
    const legacy = { ...original, id: "legacy" };
    const row = store([original, legacy]);
    expect(row(legacy.id).personalReminder).toBeUndefined();
    await TodoListPkmService.setPersonalReminder(persistence, original, at(300_000));
    const scheduled = row(original.id);
    await TodoListPkmService.remove({ ...persistence, task: scheduled });
    expect(row(original.id)).toMatchObject({ status: "deleted", personalReminder: { state: "cancelled" } });
    expect(row(legacy.id)).toEqual(legacy);
    expect(await TodoListPkmService.claimReminder(persistence, scheduled, at(0), () => false)).toBe(false);
  });
});

describe("Schedule's durable task links", () => {
  const block = { eventRef: "ref-1", account: "work", start: "2026-12-03T09:00:00.000Z", end: "2026-12-03T09:30:00.000Z", status: "confirmed" as const, bookedAt: "2026-12-03T08:00:00.000Z" };
  const followup = { series: "series", occurrenceRef: "occ", artifactRef: "art", revision: "7:2026", passageId: "art.2", start: 10, end: 60, date: "2026-12-02", quote: "Owner will send invites.", ownerQuote: "Owner", dueWording: "by Friday" };
  const run = async (action: () => Promise<unknown>, tasks: unknown[]) => {
    const save = mockSuccessfulWrite();
    save.mockClear();
    await action();
    return save.mock.calls[0]![0].build({ ...coordinatorContext, currentDomainData: { _private: { tasks } } });
  };
  const saved = (plan: { domainData: Record<string, unknown> }) => (plan.domainData._private as { tasks: Record<string, unknown>[] }).tasks;

  it("keeps a Focus block and a follow-up's evidence on their task through a read and a write, and drops a malformed one", () => {
    const state = readTodoListState({ _private: { tasks: [{ ...task, focusBlock: block }, { ...task, id: "bad", focusBlock: { ...block, end: block.start } },
      { ...task, id: "ok", meetingFollowup: followup }, { ...task, id: "nameless", meetingFollowup: { ...followup, ownerQuote: "" } }] } });
    expect(state.tasks.find(item => item.id === task.id)?.focusBlock).toEqual(block);
    expect(state.tasks.find(item => item.id === "bad")?.focusBlock).toBeUndefined();
    expect(state.tasks.find(item => item.id === "ok")?.meetingFollowup).toEqual(followup);
    expect(state.tasks.find(item => item.id === "nameless")?.meetingFollowup).toBeUndefined();
  });

  it("links a pending task to its booked block once, and never touches a finished or removed task", async () => {
    const plan = await run(() => TodoListPkmService.recordFocusBlock(persistence, task.id, block), [task, { ...task, id: "done", status: "done" }]);
    expect(saved(plan).find(item => item.id === task.id)).toMatchObject({ focusBlock: block });
    expect(saved(plan).find(item => item.id === "done")).not.toHaveProperty("focusBlock");
    const again = await run(() => TodoListPkmService.recordFocusBlock(persistence, task.id, block), [{ ...task, focusBlock: block }]);
    expect(again).toMatchObject({ unchanged: true });
    const finished = await run(() => TodoListPkmService.recordFocusBlock(persistence, "done", block), [{ ...task, id: "done", status: "done" }]);
    expect(finished).toMatchObject({ unchanged: true });
    expect(() => TodoListPkmService.recordFocusBlock(persistence, task.id, { ...block, end: block.start })).toThrow("Focus block is invalid.");
  });

  it("keeps a meeting follow-up as one task whose identity is the obligation's own, and never reopens or recreates a finished one", async () => {
    const input = { id: "calendar_followup_abc", title: "Send customer invites by Friday", followup };
    const created = await run(() => TodoListPkmService.trackMeetingFollowup(persistence, input), [task]);
    expect(saved(created)[0]).toMatchObject({ id: input.id, status: "pending", sourceAgent: "calendar", type: "automatic", meetingFollowup: followup });
    const finished = { ...task, id: input.id, status: "done" as const, completedAt: "2026-12-03T08:00:00.000Z" };
    const repeated = await run(() => TodoListPkmService.trackMeetingFollowup(persistence, input), [finished]);
    expect(repeated).toMatchObject({ unchanged: true });
    expect(() => TodoListPkmService.trackMeetingFollowup(persistence, { ...input, followup: { ...followup, quote: "" } })).toThrow("Follow-up evidence is invalid.");
  });
});

describe("a reply Gmail confirmed", () => {
  async function sentFrom(waitingOn: "owner" | "participant", change: { keepOpen?: true } | { draft: undefined } = {}) {
    vi.clearAllMocks();
    const save = mockSuccessfulWrite();
    const source = "ms1." + "s".repeat(32);
    const finding = { key: "d".repeat(64), source_kind: "mail_thread" as const, account: "mail-e", connection: "slot-e", thread: source, source,
      title: "Choose the term", participant: "Morgan", debtor: "morgan@example.test", waiting_on: waitingOn,
      fulfilment: "A payment term", quote: "Please choose a payment term.", document: null, promised_wording: null,
      draft: { to: "morgan@example.test", subject: "Re: Terms", body: "Thirty days." } };
    let domain: Record<string, unknown> = {};
    async function apply(write: Promise<unknown>) {
      await write;
      const plan = await save.mock.calls.at(-1)![0].build({ ...coordinatorContext, currentDomainData: domain });
      domain = plan.domainData;
      return readTodoListState(domain).tasks;
    }
    let rows = await apply(TodoListPkmService.trackMail(persistence, finding));
    const sent = { source: "ms1." + "z".repeat(32), at: "2026-12-04T10:00:00.000Z" };
    rows = await apply(TodoListPkmService.updateMail(persistence, rows[0]!, "draft" in change ? change : { sent, ...change }));
    return { rows, sent, again: async () => apply(TodoListPkmService.updateMail(persistence, rows[0]!, { sent: { at: "2026-12-04T11:00:00.000Z" } })) };
  }

  it("settles what the owner owed: the card goes straight to Done, the draft is gone, and the sent email is recorded", async () => {
    const { rows, sent } = await sentFrom("owner");
    expect(rows[0]).toMatchObject({ status: "done", mailFollowup: { sent, watching: false } });
    expect(rows[0]!.mailFollowup!.draft).toBeUndefined();
    expect(rows[0]!.completedAt).toBeTruthy();
  });

  it("forgets a draft the owner deleted, and stays open", async () => {
    const { rows } = await sentFrom("owner", { draft: undefined });
    expect(rows[0]).toMatchObject({ status: "pending" });
    expect(rows[0]!.mailFollowup!.draft).toBeUndefined();
  });

  it("keeps waiting when the owner chose to wait for the answer", async () => {
    const { rows, sent } = await sentFrom("owner", { keepOpen: true });
    expect(rows[0]).toMatchObject({ status: "pending", mailFollowup: { sent, watching: true } });
  });

  it("keeps a follow-up that asked someone for something waiting for them", async () => {
    const { rows, sent } = await sentFrom("participant");
    expect(rows[0]).toMatchObject({ status: "pending", mailFollowup: { sent, watching: true } });
  });

  it("is recorded once: a second confirmation changes nothing", async () => {
    const { rows, sent, again } = await sentFrom("participant");
    const after = await again();
    expect(after[0]!.mailFollowup!.sent).toEqual(sent);
    expect(after[0]!.revision).toBe(rows[0]!.revision);
  });
});

describe("the owner's decisions about Mail Overview items", () => {
  const at = (offset: number) => new Date(Date.now() + offset).toISOString();
  const meta = (over: Record<string, unknown> = {}) => ({
    account: "account", connection: "grant", subject: "attention" as const, item: "att_1", state: "snoozed" as const,
    stamp: "ms1." + "a".repeat(24), source: "ms1." + "a".repeat(24), ...over,
  });
  function store(initial: unknown[] = []) {
    let domain: Record<string, unknown> = { _private: { tasks: initial } };
    const save = vi.mocked(PkmWriteCoordinator.saveMergedDomain);
    save.mockReset();
    save.mockImplementation(async write => {
      const plan = await write.build({ ...coordinatorContext, currentDomainData: domain });
      await write.beforeEffect?.();
      if (!plan.unchanged) domain = plan.domainData;
      return { success: true, saveState: "saved", fullBlob: {}, idempotentReplay: !!plan.unchanged };
    });
    return { tasks: () => readTodoListState(domain).tasks, save };
  }

  it("keeps one Task per item: a snooze, with a reminder at its end, and no email touched", async () => {
    const saved = store([task]);
    const when = at(3_600_000);
    await TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "Reply to Maya", remindAt: when, status: "pending" });
    const rows = saved.tasks();
    expect(rows).toHaveLength(2);
    const row = rows.find(item => item.mailReminder)!;
    expect(row).toMatchObject({
      title: "Reply to Maya", status: "pending", sourceAgent: "gmail",
      mailReminder: { subject: "attention", item: "att_1", state: "snoozed" },
      personalReminder: { dueAt: when, state: "pending" },
    });
    expect(row.mailFollowup).toBeUndefined();
    // Every other task is exactly as it was.
    expect(rows.find(item => item.id === task.id)).toMatchObject({ title: task.title, status: "pending", date: task.date, time: task.time });
    expect(rows.find(item => item.id === task.id)?.mailReminder).toBeUndefined();
  });

  it("replaces an earlier decision about the same item rather than adding another", async () => {
    const saved = store();
    await TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "Reply to Maya", remindAt: at(3_600_000), status: "pending" });
    const [first] = saved.tasks();
    await TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "Reply to Maya", remindAt: at(86_400_000), status: "pending" });
    const rows = saved.tasks();
    expect(rows).toHaveLength(1);
    expect(rows[0]!.id).toBe(first!.id);
    expect(rows[0]!.createdAt).toBe(first!.createdAt);
    expect(rows[0]!.personalReminder?.dueAt).toBe(at(86_400_000).slice(0, 16) + rows[0]!.personalReminder!.dueAt.slice(16));
  });

  it("dismissing keeps a private marker and cancels the reminder, and is not completing", async () => {
    const saved = store();
    await TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "Reply to Maya", remindAt: at(3_600_000), status: "pending" });
    await TodoListPkmService.decideMailItem(persistence, { meta: meta({ state: "dismissed" }), title: "Reply to Maya", status: "deleted" });
    const [row] = saved.tasks();
    expect(row).toMatchObject({ status: "deleted", mailReminder: { state: "dismissed" } });
    expect(row!.completedAt).toBeNull();
    expect(row!.deletedAt).not.toBeNull();
    // The reminder that would have brought it back is cancelled, so it never fires.
    expect(row!.personalReminder?.state).toBe("cancelled");
  });

  it("records several decisions in one save, and replaces them in one save", async () => {
    const saved = store([task]);
    const items = ["u1", "u2", "u3"];
    const mark = (state: "dismissed" | "set") => TodoListPkmService.decideMailItems(persistence,
      items.map(item => ({ meta: meta({ subject: "update", item, state }), title: item, status: "deleted" as const })));
    await mark("dismissed");
    expect(saved.save).toHaveBeenCalledOnce();
    expect(saved.tasks().filter(row => row.mailReminder?.state === "dismissed")).toHaveLength(3);
    await mark("set");
    expect(saved.save).toHaveBeenCalledTimes(2);
    expect(saved.tasks().filter(row => row.mailReminder?.state === "set" && row.status === "deleted")).toHaveLength(3);
    expect(saved.tasks()).toHaveLength(4);
  });

  it("holds a reminder the owner wrote with its own date and time", async () => {
    const saved = store();
    await TodoListPkmService.decideMailItem(persistence, {
      meta: meta({ subject: "reminder", item: "own_1", state: "set", stamp: "2099-03-04", source: null, manual: true }),
      title: "Call the bank", date: "2099-03-04", time: "10:30", remindAt: at(86_400_000), status: "pending",
    });
    expect(saved.tasks()[0]).toMatchObject({
      type: "manual", title: "Call the bank", date: "2099-03-04", time: "10:30",
      mailReminder: { subject: "reminder", item: "own_1", manual: true },
    });
  });

  it("refuses a reminder time that has passed, a time not written as an instant, a blank title and a malformed decision", () => {
    const saved = store();
    expect(() => TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "x", remindAt: at(-60_000), status: "pending" })).toThrow("Choose a future reminder time.");
    expect(() => TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "x", remindAt: "tomorrow", status: "pending" })).toThrow("Choose a future reminder time.");
    expect(() => TodoListPkmService.decideMailItem(persistence, { meta: meta(), title: "   ", status: "pending" })).toThrow("Give the reminder a title.");
    expect(() => TodoListPkmService.decideMailItem(persistence, { meta: meta({ source: "not-a-source" }), title: "x", status: "pending" })).toThrow();
    expect(() => TodoListPkmService.decideMailItem(persistence, { meta: meta({ state: "done" }), title: "x", status: "pending" })).toThrow();
    expect(saved.save).not.toHaveBeenCalled();
  });

  it("reads a decision back, and drops one that is malformed without losing its task", () => {
    const good = { ...task, id: "mail_item:x", sourceAgent: "gmail", mailReminder: meta() };
    const bad = { ...task, id: "mail_item:y", sourceAgent: "gmail", mailReminder: { ...meta(), state: "finished" } };
    const state = readTodoListState({ _private: { tasks: [good, bad] } });
    expect(state.tasks.find(row => row.id === "mail_item:x")?.mailReminder).toMatchObject({ item: "att_1", state: "snoozed" });
    const other = state.tasks.find(row => row.id === "mail_item:y");
    expect(other).toBeDefined();
    expect(other?.mailReminder).toBeUndefined();
  });
});

it("persists Mail promotion, handoffs, snooze, moves, splits and dismissals through encrypted task snapshots", async () => {
  const { mailboxTasks } = await import("@/lib/mail/mail-followup-model");
  const save = mockSuccessfulWrite();
  const box = { account: "mail-x", connection: "slot-x", address: "owner@example.test" };
  const source = (id: string) => "ms1." + id.repeat(32);
  const first = {
    key: "a".repeat(64), source_kind: "mail_thread" as const, account: box.account,
    connection: box.connection, thread: source("t"), source: source("x"),
    title: "Get the reference", participant: "Vendor", debtor: "vendor@example.test",
    waiting_on: "participant" as const, fulfilment: "Reference", quote: "I'll send the reference.",
    document: null, promised_wording: null,
  };
  let domain: Record<string, unknown> = {};
  async function reload(write: Promise<unknown>) {
    await write;
    const plan = await save.mock.calls.at(-1)![0].build({ ...coordinatorContext, currentDomainData: domain });
    domain = JSON.parse(JSON.stringify(plan.domainData));
    return readTodoListState(domain).tasks;
  }
  const guards = [() => true, async () => {}] as const;
  const promote = () => reload(TodoListPkmService.promoteMail(persistence, box, [first, first], ...guards));
  // A decision made while the pod was reopening the exact source wins at merge time.
  domain = { _private: { tasks: [{ ...task, sourceAgent: "gmail", status: "deleted", mailReminder: {
    account: box.account, connection: box.connection, subject: "attention", item: "first",
    state: "dismissed", source: first.source, stamp: first.source,
  } }] } };
  const origin = new Map([[first.key, { id: "first", stamp: first.source }]]);
  const held = await reload(TodoListPkmService.promoteMail(persistence, box, [first], ...guards, origin));
  expect(held).toHaveLength(1);
  expect(held[0].mailFollowup).toBeUndefined();
  domain = {};
  const [initial] = await promote();
  expect(initial.mailFollowup).toMatchObject({ automatic: true, watching: true });
  expect(await promote()).toEqual([initial]);
  const next = { waiting_on: "owner" as const, title: "Provide PO", quote: "Please send your PO first.", source: source("y") };
  const [needed] = await reload(TodoListPkmService.applyMailReply(persistence, initial, { next, asks: [] }, ...guards));
  expect(mailboxTasks([needed], [box])[0]).toMatchObject({ column: "To Do", item: { source: next.source } });
  await expect(reload(TodoListPkmService.moveMail(persistence, initial, "In Progress", guards[0]))).rejects.toThrow("changed");
  const [moved] = await reload(TodoListPkmService.moveMail(persistence, needed, "In Progress", guards[0]));
  expect(mailboxTasks([moved], [box])[0].column).toBe("In Progress");
  const due = new Date(Date.now() + 3600000).toISOString();
  const [snoozed] = await reload(TodoListPkmService.setPersonalReminder(persistence, moved, due, guards[0], true));
  expect(mailboxTasks([snoozed], [box])).toEqual([]);
  const renewed = { waiting_on: "participant" as const, source: source("z"), title: "Get reference", quote: "I will send it on Friday." };
  const [waiting] = await reload(TodoListPkmService.applyMailReply(persistence, snoozed, { next: renewed, asks: [] }, ...guards));
  expect(mailboxTasks([waiting], [box])[0]).toMatchObject({ column: "In Progress", item: { quote: renewed.quote } });
  const received = { source: source("r"), filename: null };
  const ask = { ...first, source: received.source, key: "b".repeat(64), waiting_on: "owner" as const,
    title: "Confirm the address", quote: "Can you confirm the address?" };
  await expect(reload(TodoListPkmService.applyMailReply(persistence, waiting,
    { received, asks: [{ ...ask, connection: "wrong" }] }, ...guards))).rejects.toThrow("not current");
  const split = await reload(TodoListPkmService.applyMailReply(persistence, waiting, { received, asks: [ask, ask] }, ...guards));
  expect(split).toHaveLength(2);
  const closed = split.find(row => row.id === initial.id)!;
  expect(closed).toMatchObject({ status: "done", mailFollowup: { received }, personalReminder: { state: "cancelled" } });
  const open = split.find(row => row.id !== initial.id)!;
  expect(mailboxTasks([open], [box])[0]).toMatchObject({ column: "To Do", item: { source: received.source } });
  await reload(TodoListPkmService.remove({ ...persistence, task: open }));
  const again = await reload(TodoListPkmService.promoteMail(persistence, box, [first, ask], ...guards));
  expect(mailboxTasks(again, [box])).toMatchObject([{ column: "Done" }]);
  const reopened = await reload(TodoListPkmService.moveMail(persistence, closed, "To Do", guards[0]));
  expect(mailboxTasks(reopened, [box])).toMatchObject([{ column: "To Do" }]);

  // Undo puts back exactly what the change took away, and only while nothing else changed it since.
  const before = reopened.find(row => row.id === initial.id)!;
  const same = (row: typeof before) => ({ ...row, revision: 0, updatedAt: "" });
  const changes = [
    () => TodoListPkmService.remove({ ...persistence, task: before }),
    () => TodoListPkmService.setStatus({ ...persistence, task: before, status: "done" }),
    () => TodoListPkmService.moveMail(persistence, before, "In Progress", guards[0]),
    () => TodoListPkmService.setPersonalReminder(persistence, before, due, guards[0], true),
  ];
  const saved = domain;
  for (const change of changes) {
    domain = saved;
    const changed = (await reload(change())).find(row => row.id === before.id)!;
    expect(same(changed)).not.toEqual(same(before));
    const back = (await reload(TodoListPkmService.restoreMail(persistence, before, guards[0]))).find(row => row.id === before.id)!;
    expect(same(back)).toEqual(same(before));
    await expect(reload(TodoListPkmService.restoreMail(persistence, before, guards[0]))).rejects.toThrow("changed");
  }
});
