import { useState, type ComponentProps } from "react";
import type { NativeWorkspaceRoute } from "@/lib/capacitor/native-workspace-surface";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ChatPlanningReceipt } from "@/components/agent/chat-planning-preview";
import GoalsPage from "@/app/one/goals/page";
import { GoalsWorkspace } from "@/components/goals/goals-workspace";
import { ChatGoalDraft, ChatGoalPlanCard } from "@/components/goals/chat-goal-plan-card";
import { ChatSavedGoalsCard } from "@/components/goals/chat-saved-goals-card";
import { readActionCards, savedGoalsOffer } from "@/lib/agent/chat-action-cards";
import { isChatCardAnswered } from "@/lib/agent/chat-card-ledger";
import { updateVoicePreferences } from "@/lib/agent/voice-preferences";
import { publishValidatedAuthSessionOwner, publishValidatedAuthSessionPrincipal } from "@/lib/auth/session-owner";
import { goalInput } from "@/lib/goals/goal-model";
import { readGoalChatProposal, readGoalPlanProposal, type GoalWorkspaceOffer } from "@/lib/goals/goal-plan-proposal";
import { dismissTopmostOverlay, unwindBackLayer } from "@/lib/navigation/back-layers";
import { calendarRefreshKey } from "@/lib/calendar/calendar-refresh";
import { CacheService } from "@/lib/services/cache-service";
import { ApiService } from "@/lib/services/api-service";
import * as goalProjection from "@/lib/services/pod-goals-plan-sync";
import { AuthService } from "@/lib/services/auth-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { advanceVaultSessionEpoch } from "@/lib/vault/session-epoch";

const mocks = vi.hoisted(() => ({
  native: false,
  push: vi.fn(),
  replace: vi.fn(),
  search: "",
  projection: vi.fn<(props: ComponentProps<typeof NativeWorkspaceRoute>) => void>(),
  owner: "owner-a",
  unlocked: true,
  loadWorkspace: vi.fn(),
  create: vi.fn(),
  findByDraft: vi.fn(),
  findSavedDraft: vi.fn(),
  savePlan: vi.fn(),
  setStatus: vi.fn(),
  setTaskStatus: vi.fn(),
  updateTask: vi.fn(),
  findRelevantGoalTasks: vi.fn(),
  readRange: vi.fn(),
  trackEvent: vi.fn(),
}));

vi.mock("@/lib/calendar/calendar-schedule-reads", async (original) => ({
  ...await original<typeof import("@/lib/calendar/calendar-schedule-reads")>(),
  readScheduleRange: mocks.readRange,
}));
vi.mock("@/lib/observability/client", async (original) => ({
  ...await original<typeof import("@/lib/observability/client")>(),
  trackEvent: mocks.trackEvent,
}));

vi.mock("next/navigation", async (original) => ({
  ...await original<typeof import("next/navigation")>(),
  useRouter: () => ({ push: mocks.push, replace: mocks.replace }),
  useSearchParams: () => new URLSearchParams(mocks.search),
}));
vi.mock("@/lib/capacitor/native-presentation-policy", async (original) => ({
  ...await original<typeof import("@/lib/capacitor/native-presentation-policy")>(),
  customNativePresentationEnabled: () => mocks.native,
}));
vi.mock("@/lib/capacitor/native-workspace-surface", () => ({
  NativeWorkspaceRoute: (props: ComponentProps<typeof NativeWorkspaceRoute>) => {
    mocks.projection(props);
    return props.children;
  },
}));
vi.mock("@/hooks/use-auth", () => ({ useAuth: () => ({ userId: mocks.owner, user: { uid: mocks.owner, getIdToken: async () => "test-token" } }) }));
vi.mock("@/lib/vault/vault-context", () => ({ useVault: () => ({
  isVaultUnlocked: mocks.unlocked, vaultKey: "test-key", vaultOwnerToken: "test-token",
}) }));
vi.mock("@/components/vault/vault-unlock-dialog", () => ({
  VaultUnlockDialog: ({ onOpenChange }: { onOpenChange: (open: boolean) => void }) =>
    <div role="dialog" aria-label="Unlock vault"><button onClick={() => onOpenChange(false)}>Cancel unlock</button></div>,
}));
vi.mock("@/lib/pkm/use-pkm-domain-change-revision", () => ({ usePkmDomainChangeRevision: () => 0 }));
vi.mock("@/lib/services/goals-pkm-service", () => ({ GoalsPkmService: mocks }));
vi.mock("@/lib/services/todo-suggestion-service", () => ({
  findRelevantGoalTasks: mocks.findRelevantGoalTasks,
  MAX_GOAL_TASK_CANDIDATES: 100,
}));
vi.mock("@/lib/services/todo-list-pkm-service", async (original) => {
  const actual = await original<typeof import("@/lib/services/todo-list-pkm-service")>();
  return {
    ...actual,
    TODO_LIST_PKM_DOMAIN: "one_todos",
    TodoListPkmService: {
      ...actual.TodoListPkmService,
      setStatus: mocks.setTaskStatus,
      update: mocks.updateTask,
    },
  };
});

const task: TodoItem = {
  id: "task-a", title: "Draft agenda", type: "manual", date: null, time: null,
  status: "done", sourceAgent: null, sourceId: null, link: null, notes: null,
  createdAt: "2026-11-18T00:00:00.000Z", updatedAt: "2026-11-18T00:00:00.000Z",
  completedAt: "2026-11-18T00:00:00.000Z", deletedAt: null, revision: 1,
};
const goal = {
  id: "goal-a", title: "Plan launch", outcome: "The agenda is approved", category: null,
  status: "active", taskIds: [task.id], revision: 1, createdAt: task.createdAt,
  updatedAt: task.updatedAt, completedAt: null, deletedAt: null,
};

it("rejects direct Goals links on Production while admitting UAT", () => {
  vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
  try {
    expect(() => GoalsPage()).toThrow("NEXT_HTTP_ERROR_FALLBACK;404");
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "uat");
    expect(() => GoalsPage()).not.toThrow();
  } finally {
    vi.unstubAllEnvs();
  }
});

/** The card id the server gives a draft. Saving under it can only ever make one goal. */
const DRAFT_ID = "0d5c2c4e-8f1b-5a57-9f0d-4a6d8a3f1c22";

describe("Goals workspace", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    Object.defineProperty(window, "matchMedia", {
      configurable: true,
      writable: true,
      value: (query: string) => ({
        matches: false,
        media: query,
        onchange: null,
        addListener: () => {},
        removeListener: () => {},
        addEventListener: () => {},
        removeEventListener: () => {},
        dispatchEvent: () => false,
      }),
    });
    advanceVaultSessionEpoch();
    mocks.owner = "owner-a";
    publishValidatedAuthSessionOwner(mocks.owner);
    mocks.unlocked = true;
    mocks.findRelevantGoalTasks.mockResolvedValue([]);
    mocks.native = false;
    mocks.search = "";
    mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [task] });
  });

  it("paints a prior unlocked goal while the live read is pending and drops it on access loss", async () => {
    mocks.loadWorkspace.mockResolvedValueOnce({ goals: [goal], tasks: [task] });
    const first = render(<GoalsWorkspace />);
    await screen.findByText(goal.title);
    first.unmount();
    let fail!: (cause: unknown) => void;
    mocks.loadWorkspace.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
    const revisit = render(<GoalsWorkspace />);
    expect(screen.getByText(goal.title)).toBeVisible();
    expect(screen.queryByText("Loading your goals…")).toBeNull();
    expect(screen.getByRole("button", { name: "New goal" })).toBeDisabled();
    await act(async () => fail({ status: 403 }));
    expect(screen.queryByText(goal.title)).toBeNull();
    revisit.unmount();
    mocks.loadWorkspace.mockReturnValueOnce(new Promise(() => {}));
    render(<GoalsWorkspace />);
    expect(screen.queryByText(goal.title)).toBeNull();
  });

  it.each(["create", "add", "delete"] as const)("recovers %s readback without repeating the committed write", async kind => {
    const nextStep = { ...task, id: "new-step", title: "Submit verification", status: "pending" as const, completedAt: null };
    const nextGoal = kind === "delete" ? { ...goal, status: "deleted" as const, revision: 2 }
      : kind === "add" ? { ...goal, taskIds: [task.id, nextStep.id], revision: 2 } : goal;
    const afterWrite = () => {
      mocks.loadWorkspace.mockRejectedValueOnce(new Error("Readback offline"))
        .mockResolvedValue({ goals: [nextGoal], tasks: [task, nextStep] });
      return { success: true };
    };
    mocks.loadWorkspace.mockResolvedValue({ goals: kind === "create" ? [] : [goal], tasks: [task] });
    mocks.create.mockImplementation(async () => ({ goalId: goal.id, result: afterWrite() }));
    mocks.savePlan.mockImplementation(async () => afterWrite());
    mocks.setStatus.mockImplementation(async () => afterWrite());
    render(<GoalsWorkspace />);
    if (kind === "create") {
      const create = await screen.findByRole("button", { name: "New goal" });
      await waitFor(() => expect(create).toBeEnabled());
      fireEvent.click(create);
      fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: goal.title } });
      fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    } else {
      fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
      if (kind === "add") {
        fireEvent.click(screen.getByRole("button", { name: "Add step" }));
        fireEvent.change(screen.getByRole("textbox", { name: "Write the step" }), { target: { value: nextStep.title } });
        fireEvent.click(screen.getByRole("button", { name: "Add", exact: true }));
      } else {
        fireEvent.click(screen.getByRole("button", { name: "Delete goal", exact: true }));
        fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete goal" }));
      }
    }
    await screen.findByRole("alert");
    const mutation = kind === "create" ? mocks.create : kind === "add" ? mocks.savePlan : mocks.setStatus;
    expect(mutation).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole("button", { name: kind === "delete" ? "Retry refresh" : "Retry" }));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    expect(mutation).toHaveBeenCalledOnce();
    expect(screen.queryByText("This goal is unavailable.")).toBeNull();
    if (kind === "delete") expect(screen.queryByText(goal.title)).toBeNull();
    else expect(screen.getByRole("button", { name: "Edit goal", exact: true })).toBeVisible();
    if (kind === "add") expect(screen.getByRole("button", { name: `Rename ${nextStep.title}` })).toBeVisible();
  });

  describe("a step whose booked calendar time ended", () => {
    const at = (minutes: number) => new Date(Date.now() + minutes * 60_000).toISOString();
    const block = () => ({ eventRef: "evt-1", account: "work", start: at(-60), end: at(-30), status: "confirmed" as const, bookedAt: at(-600) });
    const open = (focusBlock = block()): TodoItem => ({ ...task, status: "pending", completedAt: null, focusBlock });
    const range = (events: object[], complete = true) => ({
      complete, accounts: [{ account_id: "work", status: complete ? "complete" : "unavailable", events }],
    });
    const show = async (step: TodoItem, read: object) => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [step] });
      mocks.readRange.mockResolvedValue(read);
      render(<GoalsWorkspace />);
      fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
    };
    const event = (step: TodoItem, extra: object = {}) => ({ id: "evt-1", account_id: "work", title: "Focus",
      start: { dateTime: step.focusBlock!.start }, end: { dateTime: step.focusBlock!.end }, ...extra });

    it("observes the end and expiry of a booking while the goal stays open", async () => {
      const step = open({ ...block(), end: at(1) });
      mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [step] });
      mocks.readRange.mockResolvedValue(range([event(step)]));
      render(<GoalsWorkspace />);
      const select = await screen.findByRole("button", { name: /Plan launch/ });
      vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
      try {
        fireEvent.click(select);
        expect(mocks.readRange).not.toHaveBeenCalled();
        await act(async () => { await vi.advanceTimersByTimeAsync(60_001); });
        expect(mocks.readRange).toHaveBeenCalledOnce();
        expect(screen.getByRole("button", { name: "Mark Draft agenda done" })).toBeVisible();
        await act(async () => { await vi.advanceTimersByTimeAsync(86_400_000); });
        expect(screen.queryByRole("button", { name: "Mark Draft agenda done" })).toBeNull();
        expect(mocks.readRange).toHaveBeenCalledOnce();
        expect(mocks.setTaskStatus).not.toHaveBeenCalled();
      } finally {
        vi.useRealTimers();
      }
    });

    it("withdraws the prompt on a confirmed calendar change for this owner only", async () => {
      const step = open();
      await show(step, range([event(step)]));
      await screen.findByRole("button", { name: "Mark Draft agenda done" });
      const signal = (owner: string) => CacheService.getInstance().set(calendarRefreshKey(owner), Date.now(), 60_000);
      act(() => { signal("other-owner"); });
      expect(mocks.readRange).toHaveBeenCalledOnce();
      mocks.readRange.mockResolvedValue(range([]));
      await act(async () => { signal(mocks.owner); });
      expect(mocks.readRange).toHaveBeenCalledTimes(2);
      expect(screen.queryByRole("button", { name: "Mark Draft agenda done" })).toBeNull();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("asks, changes nothing by itself, and completes on the owner's tap", async () => {
      const step = open();
      mocks.setTaskStatus.mockImplementation(async () => {
        mocks.loadWorkspace.mockResolvedValue({ goals: [{ ...goal, taskIds: [step.id] }], tasks: [{ ...step, status: "done" }] });
        return { success: true };
      });
      await show(step, range([event(step)]));
      const done = await screen.findByRole("button", { name: "Mark Draft agenda done" });
      expect(screen.getByRole("checkbox", { name: "Complete Draft agenda" })).not.toBeChecked();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
      await waitFor(() => expect(mocks.trackEvent.mock.calls.filter(call => call[1].action === "focus_step_prompted")).toHaveLength(1));
      fireEvent.click(done);
      await waitFor(() => expect(mocks.trackEvent).toHaveBeenCalledWith("one_calendar_action",
        { route_id: "one_goals", action: "focus_step_completed", result: "success" }));
      expect(mocks.setTaskStatus).toHaveBeenCalledWith(expect.objectContaining({ task: step, status: "done" }));
    });

    it.each([
      ["was cancelled", (step: TodoItem) => range([event(step, { status: "cancelled" })])],
      ["is missing", () => range([])],
      ["was moved", (step: TodoItem) => range([event(step, { end: { dateTime: at(30) } })])],
      ["belongs to another account", (step: TodoItem) => range([event(step, { account_id: "other" })])],
      ["could not be read", () => range([], false)],
    ])("stays quiet when the event %s", async (_label, read) => {
      const step = open();
      await show(step, read(step));
      await waitFor(() => expect(mocks.readRange).toHaveBeenCalledOnce());
      await act(async () => {});
      expect(screen.queryByRole("button", { name: "Mark Draft agenda done" })).toBeNull();
    });

    it.each([
      ["has not ended", () => open({ ...block(), end: at(30) })],
      ["ended days ago", () => open({ ...block(), start: at(-4000), end: at(-3970) })],
      ["is already done", () => ({ ...open(), status: "done" as const })],
      ["was never booked", () => ({ ...open(), focusBlock: undefined })],
    ])("never reads the calendar for a step whose time %s", async (_label, step) => {
      await show(step(), range([]));
      await act(async () => {});
      expect(mocks.readRange).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "Mark Draft agenda done" })).toBeNull();
    });
  });

  it("shows a refused deletion inside its confirmation and keeps the goal", async () => {
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [task] });
    mocks.setStatus.mockResolvedValue({ success: false });
    render(<GoalsWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete goal", exact: true }));
    const dialog = screen.getByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete goal" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(/save this goal/);
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(screen.getByRole("heading", { name: goal.title })).toBeVisible();
  });

  it("keeps the unlock dialog open when the cold goal projection arrives", async () => {
    mocks.unlocked = false;
    const projection = Promise.withResolvers<Awaited<ReturnType<typeof goalProjection.readGoalsPlanFromPodCustody>>>();
    const read = vi.spyOn(goalProjection, "readGoalsPlanFromPodCustody").mockReturnValue(projection.promise);
    try {
      render(<GoalsWorkspace />);
      fireEvent.click(screen.getByRole("button", { name: "Unlock vault" }));
      await screen.findByRole("dialog", { name: "Unlock vault" });
      await act(async () => { projection.resolve({ available: true, isPrivatePod: true, goals: [goal], tasks: [task] } as Awaited<ReturnType<typeof goalProjection.readGoalsPlanFromPodCustody>>); });
      expect(await screen.findByRole("button", { name: /Plan launch/ })).toBeVisible();
      expect(screen.getByRole("dialog", { name: "Unlock vault" })).toBeVisible();
    } finally { read.mockRestore(); }
  });

  it("offers the existing vault unlock flow on a locked Goals screen", async () => {
    mocks.unlocked = false;
    render(<GoalsWorkspace />);
    fireEvent.click(screen.getByRole("button", { name: "Unlock vault" }));
    expect(await screen.findByRole("dialog", { name: "Unlock vault" })).toBeVisible();
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Cancel unlock" }));
    expect(screen.getByRole("button", { name: "Unlock vault" })).toBeVisible();
  });

  it("keeps a saved goal pending until its readback arrives instead of showing unavailable", async () => {
    const readback = Promise.withResolvers<{ goals: typeof goal[]; tasks: TodoItem[] }>();
    mocks.create.mockImplementation(async () => {
      mocks.loadWorkspace.mockReturnValue(readback.promise);
      return { goalId: goal.id, result: { success: true } };
    });
    render(<GoalsWorkspace />);
    await screen.findByText("Set your first goal");
    fireEvent.click(screen.getByRole("button", { name: "New goal" }));
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: goal.title } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    await waitFor(() => expect(mocks.create).toHaveBeenCalledOnce());
    expect(screen.queryByText("This goal is unavailable.")).toBeNull();
    expect(screen.getByLabelText("Goal name")).toHaveValue(goal.title);
    await act(async () => { readback.resolve({ goals: [goal], tasks: [task] }); });
    expect(await screen.findByRole("button", { name: "Edit goal", exact: true })).toBeVisible();
    expect(screen.queryByText("This goal is unavailable.")).toBeNull();
  });

  it("requires confirmation to delete a goal and invalidates retained writes on lock", async () => {
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [task] });
    const write = Promise.withResolvers<{ success: boolean }>();
    mocks.setStatus.mockReturnValue(write.promise);
    const view = render(<GoalsWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
    fireEvent.click(screen.getByRole("button", { name: "Delete goal", exact: true }));
    expect(mocks.setStatus).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Delete goal" }));
    await waitFor(() => expect(mocks.setStatus).toHaveBeenCalledOnce());
    const retained = mocks.setStatus.mock.calls[0][0];
    expect(retained.isCurrent()).toBe(true);
    mocks.unlocked = false;
    advanceVaultSessionEpoch();
    view.rerender(<GoalsWorkspace />);
    expect(retained.isCurrent()).toBe(false);
    await act(async () => { write.resolve({ success: true }); });
    expect(screen.queryByText(goal.title)).toBeNull();
    expect(mocks.setTaskStatus).not.toHaveBeenCalled();
  });

  it("updates checklist progress through the existing task write without completing the goal", async () => {
    const pendingTask = { ...task, status: "pending" as const, completedAt: null };
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [pendingTask] });
    mocks.setTaskStatus.mockImplementation(async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [task] });
      return { success: true };
    });
    render(<GoalsWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
    expect(screen.getByText("0 of 1 steps done")).toBeVisible();
    fireEvent.click(screen.getByRole("checkbox", { name: "Complete Draft agenda" }));
    expect(await screen.findByText("1 of 1 steps done")).toBeVisible();
    expect(mocks.setTaskStatus).toHaveBeenCalledWith(expect.objectContaining({ status: "done", expectedRevision: 1, isCurrent: expect.any(Function) }));
    expect(mocks.setStatus).not.toHaveBeenCalled();
  });

  it("opens only the receipt goal in production Chat and keeps adding steps review-only", async () => {
    vi.stubEnv("NEXT_PUBLIC_APP_ENV", "production");
    try {
      const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
      const fresh = { ...goal, id: "fresh", taskIds: [], outcome: "Check the launch plan" };
      const open = vi.fn();
      const receipt = { kind: "goal", state: "saved", goalId: fresh.id } as const;
      const view = render(<ChatPlanningReceipt outcome={receipt} />);
      expect(screen.queryByRole("link")).toBeNull();
      view.rerender(<ChatPlanningReceipt outcome={receipt} onOpenGoal={open} />);
      fireEvent.click(screen.getByRole("button", { name: "View goal" }));
      expect(open).toHaveBeenCalledExactlyOnceWith(fresh.id);
      const card = (id: string) => <ChatSavedGoalsCard key={id} receiptGoalId={id} active busy={false}
        offer={{ target: "goal", intent: "view", query: "" }} credentials={credentials} onEditorOpenChange={vi.fn()} />;
      mocks.loadWorkspace.mockResolvedValue({ goals: [goal, fresh], tasks: [task] });
      view.rerender(card(fresh.id));
      expect(await screen.findByText(fresh.outcome)).toBeVisible();
      expect(screen.queryByText(goal.outcome)).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Add steps" }));
      expect(screen.getByLabelText("Task 1")).toHaveValue("");
      expect(screen.getByRole("button", { name: "Save changes" })).toBeEnabled();
      expect(mocks.savePlan).not.toHaveBeenCalled();
      view.rerender(card("gone"));
      expect(await screen.findByText("This goal is no longer available.")).toBeVisible();
      expect(screen.queryByText(goal.title)).toBeNull();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("edits a selected goal and completes saved goals and tasks only after confirmation", async () => {
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const secondGoal = { ...goal, id: "goal-b", targetDate: "2028-06-01", revision: 4 };
    const readyTask = { ...task, status: "pending" as const, revision: 3, completedAt: null };
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal, secondGoal], tasks: [readyTask] });
    mocks.savePlan.mockResolvedValue({ success: true });
    mocks.setStatus.mockResolvedValue({ success: true });
    mocks.setTaskStatus.mockResolvedValue({ success: true });
    const onEditorOpenChange = vi.fn();
    const card = (offer: GoalWorkspaceOffer["workspace"]) => (
      <ChatSavedGoalsCard key={offer.target + offer.intent} active busy={false}
        offer={offer} credentials={credentials} onEditorOpenChange={onEditorOpenChange} />
    );
    const request = readGoalChatProposal("review_saved_goal_workspace", {
      status: "workspace_requested", type: "goals.workspace",
      workspace: { target: "goal", intent: "edit", query: goal.title, updates: { title: "Launch checklist reviewed", steps: ["Collect", "Submit", "Verify"] } },
    });
    if (!request || !("workspace" in request)) throw new Error("Expected a saved-goal edit offer");
    const view = render(card(request.workspace));
    const match = await screen.findByRole("button", { name: /Plan launch.*Jun 1, 2028/ });
    expect(mocks.savePlan).not.toHaveBeenCalled();
    fireEvent.click(match);
    expect(screen.getByText(/0 of 1 steps complete/)).toBeVisible();
    expect(screen.getByRole("list", { name: "Linked tasks" })).toHaveTextContent(/Next.*Draft agenda/);
    fireEvent.click(screen.getByRole("button", { name: "Edit goal", exact: true }));
    expect(screen.getByLabelText("Task 3")).toHaveValue("Verify");
    expect(screen.getByLabelText("Goal name")).toHaveValue("Launch checklist reviewed");
    expect(mocks.savePlan).not.toHaveBeenCalled();
    const form = screen.getByRole("form", { name: "Edit goal" });
    const revised = { ...secondGoal, title: "Launch checklist confirmed", revision: 5 };
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: revised.title } });
    mocks.loadWorkspace.mockResolvedValueOnce({ goals: [goal, revised], tasks: [readyTask] });
    fireEvent.submit(form);
    await screen.findByText("Goal updated.");
    expect(mocks.savePlan).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      goalId: secondGoal.id, expectedRevision: 4, confirmedByUser: true,
      plan: expect.objectContaining({ title: revised.title, steps: ["Collect", "Submit", "Verify"] }),
    }));
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByRole("button", { name: "Edit goal" }));
    expect(screen.getByLabelText("Goal name")).toHaveValue(revised.title);

    view.rerender(card({ target: "goal", intent: "complete", query: goal.title }));
    fireEvent.click(await screen.findByRole("button", { name: /Plan launch.*Jun 1, 2028/ }));
    const completeGoal = screen.getByRole("button", { name: "Mark goal complete" });
    expect(mocks.setStatus).not.toHaveBeenCalled();
    fireEvent.click(completeGoal);
    const confirmation = await screen.findByRole("alertdialog");
    expect(mocks.setStatus).not.toHaveBeenCalled();
    fireEvent.click(within(confirmation).getByRole("button", { name: "Mark complete", exact: true }));
    await screen.findByText("Goal marked complete.");
    expect(mocks.setStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      goalId: secondGoal.id, expectedRevision: 4, confirmedByUser: true, status: "completed",
    }));

    view.rerender(card({ target: "task", intent: "complete", query: readyTask.title }));
    const complete = await screen.findByRole("button", { name: "Mark task complete" });
    expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    const next = { ...readyTask, id: "step-b", title: "Confirm agenda" };
    mocks.loadWorkspace.mockResolvedValueOnce({
      goals: [{ ...goal, taskIds: [task.id, next.id], targetDate: "2000-01-01" }], tasks: [next, task],
    });
    fireEvent.click(complete);
    await screen.findByText("Task marked complete.");
    expect(await screen.findByText(/1 of 2 steps complete/)).toHaveTextContent(/Behind.*overdue/);
    expect(screen.getByRole("list", { name: "Linked tasks" })).toHaveTextContent(/Draft agenda.*Done.*Next.*Confirm agenda/);
    expect(mocks.setTaskStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      task: readyTask, expectedRevision: 3, status: "done",
    }));
  });

  it("releases the active editor when its Chat review is no longer current", async () => {
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const offer = { target: "goal", intent: "edit", query: goal.title } as const;
    const onEditorOpenChange = vi.fn();
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [] });
    const renderCard = (active: boolean) => <ChatSavedGoalsCard active={active} busy={false}
      offer={offer} credentials={credentials} onEditorOpenChange={onEditorOpenChange} />;
    const view = render(renderCard(true));
    fireEvent.click(await screen.findByRole("button", { name: "Edit goal" }));
    expect(onEditorOpenChange).toHaveBeenLastCalledWith(true);
    view.rerender(renderCard(false));
    expect(onEditorOpenChange).toHaveBeenLastCalledWith(false);
    expect(screen.queryByRole("form", { name: "Edit goal" })).not.toBeInTheDocument();
    expect(mocks.savePlan).not.toHaveBeenCalled();
  });

  it("never offers Save again for an answered draft when the goals cannot be read", async () => {
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const proposal = { title: "Read more", outcome: "One book a month", steps: ["Pick a book"] };
    const draft = (answered: boolean) => <ChatGoalPlanCard draftId={DRAFT_ID} key={String(answered)} conversational restored
      answered={answered} proposal={proposal} credentials={credentials} />;
    mocks.findSavedDraft.mockRejectedValue(new Error("offline"));
    const view = render(draft(true));
    expect(await screen.findByRole("region", { name: "Earlier goal draft" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeDisabled();
    // A draft nobody answered stays usable.
    view.rerender(draft(false));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save goal" })).toBeEnabled());
  });

  describe("a task the owner asked to finish in their own words", () => {
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const open = { ...task, status: "pending" as const, revision: 3, completedAt: null };
    const wire = (query: string, extra: Record<string, unknown> = { runs_now: true }) => ({
      status: "workspace_requested", type: "goals.workspace",
      workspace: { target: "task", intent: "complete", query, ...extra },
    });
    const live = (query: string, extra?: Record<string, unknown>) => {
      const request = readGoalChatProposal("review_saved_goal_workspace", wire(query, extra));
      if (!request || !("workspace" in request)) throw new Error("Expected a saved-task offer");
      return request.workspace;
    };
    /** The chat around the card: it grants the finish once, and takes it back when asked. */
    function Reply({ workspace, cardId, as = credentials, busy = false }: {
      workspace: GoalWorkspaceOffer["workspace"]; cardId: string; as?: typeof credentials; busy?: boolean;
    }) {
      const [finishes, setFinishes] = useState(Boolean(workspace.runsNow));
      return <ChatSavedGoalsCard cardId={cardId} active busy={busy} offer={savedGoalsOffer(workspace)} credentials={as}
        finishesAlone={finishes} onFinishDecided={() => setFinishes(false)} onEditorOpenChange={vi.fn()} />;
    }
    const card = (offer: GoalWorkspaceOffer["workspace"], cardId: string, extra?: { as?: typeof credentials; busy?: boolean }) =>
      <Reply workspace={offer} cardId={cardId} {...extra} />;
    beforeEach(() => {
      window.localStorage.clear();
      mocks.setTaskStatus.mockReset().mockResolvedValue({ success: true });
      mocks.loadWorkspace.mockReset().mockResolvedValue({ goals: [], tasks: [open] });
    });

    it("finishes the one that matches without a tap, once, and can undo it", async () => {
      mocks.loadWorkspace.mockResolvedValueOnce({ goals: [], tasks: [open] })
        .mockResolvedValue({ goals: [], tasks: [{ ...open, status: "done", revision: 4 }] });
      const view = render(card(live(task.title), "card-1"));
      expect(await screen.findByText("Task marked complete.")).toBeVisible();
      expect(mocks.setTaskStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        task: open, expectedRevision: 3, status: "done",
      }));
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [{ ...open, revision: 5 }] });
      fireEvent.click(screen.getByRole("button", { name: "Undo" }));
      expect(await screen.findByText("Task reopened.")).toBeVisible();
      expect(mocks.setTaskStatus).toHaveBeenLastCalledWith(expect.objectContaining({ status: "pending" }));

      // Opening the same reply again never finishes it a second time.
      view.unmount();
      render(card(live(task.title), "card-1"));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeVisible();
      expect(mocks.setTaskStatus).toHaveBeenCalledTimes(2);
    });

    it("is answered only when the save went through, and tries once", async () => {
      mocks.setTaskStatus.mockResolvedValue({ success: false });
      const view = render(card(live(task.title), "card-5"));
      expect(await screen.findByText(/couldn’t be confirmed/)).toBeVisible();
      expect(isChatCardAnswered(mocks.owner, "card-5")).toBe(false);
      view.rerender(card(live(task.title), "card-5"));
      expect(mocks.setTaskStatus).toHaveBeenCalledOnce();
      view.unmount();

      mocks.setTaskStatus.mockResolvedValue({ success: true });
      render(card(live(task.title), "card-6"));
      expect(await screen.findByText("Task marked complete.")).toBeVisible();
      expect(isChatCardAnswered(mocks.owner, "card-6")).toBe(true);
    });

    it("still asks when two tasks match, nothing is named, or the server did not clear it", async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open, { ...open, id: "task-b", title: `${task.title} again` }] });
      const first = render(card(live(task.title), "card-2"));
      expect(await screen.findByRole("group", { name: "Matching items" })).toBeVisible();
      // Narrowing the search by hand is not a request to finish anything.
      first.unmount();
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open] });
      const second = render(card(live("", {}), "card-3"));
      expect(live("")).not.toHaveProperty("runsNow");
      fireEvent.change(await screen.findByRole("searchbox"), { target: { value: task.title } });
      second.unmount();
      render(card(live(task.title, {}), "card-4"));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeVisible();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("leaves the task alone when two matches become one after a refresh", async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open, { ...open, id: "task-b", title: `${task.title} again` }] });
      const view = render(card(live(task.title), "card-7"));
      expect(await screen.findByRole("group", { name: "Matching items" })).toBeVisible();
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open] });
      // A renewed token reads the saved tasks again.
      view.rerender(card(live(task.title), "card-7", { as: { ...credentials, vaultOwnerToken: "renewed-token" } }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("leaves the task alone when it matched twice while One was still busy", async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open, { ...open, id: "task-b", title: `${task.title} again` }] });
      const view = render(card(live(task.title), "card-8", { busy: true }));
      expect(await screen.findByRole("group", { name: "Matching items" })).toBeVisible();
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [open] });
      view.rerender(card(live(task.title), "card-8", { as: { ...credentials, vaultOwnerToken: "renewed-token" } }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("leaves the task alone when the first look failed", async () => {
      mocks.loadWorkspace.mockRejectedValueOnce(new Error("offline"));
      render(card(live(task.title), "card-9"));
      fireEvent.click(await screen.findByRole("button", { name: "Refresh saved items" }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("finishes only the task it first found, even if a namesake takes its place", async () => {
      const view = render(card(live(task.title), "card-11", { busy: true }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeDisabled();
      mocks.loadWorkspace.mockClear();
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [{ ...open, id: "task-b" }] });
      const as = { ...credentials, vaultOwnerToken: "renewed-token" };
      view.rerender(card(live(task.title), "card-11", { as, busy: true }));
      await waitFor(() => expect(mocks.loadWorkspace).toHaveBeenCalledOnce());
      await act(async () => {});
      view.rerender(card(live(task.title), "card-11", { as }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });

    it("never finishes a task whose title only contains the words", async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [{ ...open, id: "task-c", title: "Repay parents" }] });
      const loose = render(card(live("Pay rent"), "card-13"));
      // The forgiving search still offers it, for the owner to judge.
      expect(await screen.findByRole("heading", { name: "Repay parents" })).toBeVisible();
      expect(screen.getByRole("button", { name: "Mark task complete" })).toBeEnabled();
      loose.unmount();
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [{ ...open, id: "task-d", title: "Pay rent deposit" }] });
      const longer = render(card(live("Pay rent"), "card-14"));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      longer.unmount();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();

      const rent = { ...open, id: "task-e", title: "Pay  Rent" };
      mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [rent] });
      render(card(live("pay rent"), "card-15"));
      expect(await screen.findByText("Task marked complete.")).toBeVisible();
      expect(mocks.setTaskStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ task: rent, status: "done" }));
    });

    it("tries once even when the permission is still there", async () => {
      mocks.setTaskStatus.mockResolvedValue({ success: false });
      render(<ChatSavedGoalsCard cardId="card-12" active busy={false} offer={savedGoalsOffer(live(task.title))}
        credentials={credentials} finishesAlone onEditorOpenChange={vi.fn()} />);
      fireEvent.click(await screen.findByRole("button", { name: "Refresh saved items" }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeEnabled();
      expect(mocks.setTaskStatus).toHaveBeenCalledOnce();
    });

    it("waits for One to be free, then finishes the one match once", async () => {
      const view = render(card(live(task.title), "card-10", { busy: true }));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeDisabled();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
      view.rerender(card(live(task.title), "card-10"));
      expect(await screen.findByText("Task marked complete.")).toBeVisible();
      expect(mocks.setTaskStatus).toHaveBeenCalledOnce();
    });

    it("never writes from chat history, or when the owner chose to tap", async () => {
      const id = "00000000-0000-5000-8000-000000000001";
      const [restored] = readActionCards([{ id, tool: "review_saved_goal_workspace", payload: wire(task.title) }]);
      if (restored?.kind !== "saved_goals") throw new Error("Expected the saved tasks card");
      const view = render(card(restored.offer, id));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeVisible();
      view.unmount();
      updateVoicePreferences(credentials.userId, current => ({ ...current, requireTapConfirmation: true }));
      render(card(live(task.title), "card-5"));
      expect(await screen.findByRole("button", { name: "Mark task complete" })).toBeVisible();
      expect(mocks.setTaskStatus).not.toHaveBeenCalled();
    });
  });

  it("shows a staged draft from chat history with its stages", () => {
    const [card] = readActionCards([{
      id: "00000000-0000-5000-8000-000000000002", tool: "propose_goal_plan",
      payload: {
        status: "proposal_ready", type: "goals.plan", title: "Buy a laptop", outcome: "Own a laptop", category: null,
        steps: ["Compare models"], goal_kind: "buying",
        stages: [{ name: "Pick", timing: "Week 1", steps: [{ title: "Compare models", owner: "one" }] }],
      },
    }]);
    if (card?.kind !== "goal") throw new Error("Expected the goal draft");
    render(<ChatGoalDraft plan={card.proposal} />);
    expect(screen.getByText("Stage 1 - Pick (Week 1)")).toBeVisible();
    expect(screen.getByText("Compare models")).toBeVisible();
  });

  it("replies to one question and saves only the updated draft after explicit confirmation", async () => {
    const wire = {
      status: "proposal_ready", type: "goals.plan", title: "Prepare for the launch review",
      outcome: "Arrive ready for the review", category: null, steps: ["Read the agenda"],
    };
    const question = {
      question: "Which decision are you preparing for?",
      answers: ["I own the launch date.", "I own support coverage.", "I own both.", "I’m taking notes."],
    };
    expect(readGoalPlanProposal({
      ...wire, clarification: { ...question, answers: ["Launch date", " launch date "] },
    })).toBeNull();
    const onAnswer = vi.fn();
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const { rerender } = render(<ChatGoalPlanCard draftId={DRAFT_ID} key="first" conversational credentials={credentials}
      onAnswer={onAnswer} proposal={readGoalPlanProposal({ ...wire, clarification: question })!} />);
    expect(screen.getByText(question.question)).toBeVisible();
    expect(screen.getByText("Read the agenda")).toBeVisible();
    rerender(<ChatGoalPlanCard draftId={DRAFT_ID} key="first" conversational hidden credentials={credentials}
      onAnswer={onAnswer} proposal={readGoalPlanProposal({ ...wire, clarification: question })!} />);
    expect(screen.getByText(question.question)).toBeVisible();
    expect(screen.queryByRole("group", { name: "Answers" })).not.toBeInTheDocument();
    rerender(<ChatGoalPlanCard draftId={DRAFT_ID} key="choose-first" conversational credentials={credentials}
      onAnswer={onAnswer} proposal={readGoalPlanProposal({ ...wire, steps: [], clarification: question })!} />);
    expect(screen.getByText(question.question)).toBeVisible();
    expect(screen.queryByText("Read the agenda")).not.toBeInTheDocument();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Save goal" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: question.answers[1] }));
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(question.answers[1]);
    expect(mocks.create).not.toHaveBeenCalled();

    const steps = ["Map launch-day support hours", "Flag coverage gaps"];
    rerender(<>
      <ChatGoalDraft plan={readGoalPlanProposal({ ...wire, steps: [], clarification: question })!} />
      <ChatGoalPlanCard draftId={DRAFT_ID} key="next" conversational credentials={credentials}
        onAnswer={onAnswer} proposal={readGoalPlanProposal({ ...wire, steps })!} />
    </>);
    expect(screen.getByText(question.question)).toBeVisible();
    const earlier = within(screen.getByRole("region", { name: "Earlier goal draft" }));
    for (const answer of question.answers) expect(earlier.getByRole("button", { name: answer })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Refine in Chat" })).not.toBeInTheDocument();
    expect(screen.getByText(steps[0])).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit details" })).toBeVisible();
    mocks.create.mockResolvedValueOnce({ goalId: goal.id, result: { success: true } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByRole("link", { name: "View goal" })).toBeVisible();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ steps }),
      expect.objectContaining({ confirmedByUser: true, draftId: expect.any(String) }));
  });

  it("binds native search and the interactive detail to the authored return path", async () => {
    mocks.native = true;
    mocks.loadWorkspace.mockResolvedValue({ goals: [{ ...goal, targetDate: "2028-02-29" }], tasks: [task] });
    const view = render(<GoalsWorkspace />);
    await screen.findByRole("button", { name: /Plan launch/ });
    const current = () => mocks.projection.mock.lastCall![0];
    const row = current().sections.flatMap(section => section.rows).find(item => item.key === "goal:goal-a")!;
    expect(current().search?.label).toBe("Search goals");
    expect(row.trailing).toContain("Target");
    act(() => { row.run!(); });
    expect(current().contentPresentation).toBe("rich");
    expect(current().contentKey).toBe(goal.id);
    expect(screen.getByText("1 of 1 steps done")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Tasks" })).toHaveAttribute("href", "/one/tasks?from=goals&goal=goal-a");
    fireEvent.click(screen.getByRole("button", { name: "Edit goal", exact: true }));
    expect(screen.getByLabelText("Target date")).toHaveValue("2028-02-29");
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    fireEvent.click(screen.getByRole("button", { name: "Mark complete", exact: true }));
    expect(mocks.setStatus).not.toHaveBeenCalled();
    mocks.setStatus.mockImplementationOnce(async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [{ ...goal, status: "completed" }], tasks: [task] });
      return { success: true };
    });
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Mark complete" }));
    await waitFor(() => expect(mocks.setStatus).toHaveBeenCalledWith(expect.objectContaining({
      userId: mocks.owner, goalId: goal.id, expectedRevision: goal.revision, status: "completed", confirmedByUser: true,
      isCurrent: expect.any(Function),
    })));
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    act(() => { unwindBackLayer("/one/goals"); });
    expect(current().contentKey).toBe("collection");
    mocks.unlocked = false;
    view.rerender(<GoalsWorkspace />);
    expect(screen.queryByText(goal.title)).toBeNull();
  });

  it("retains a failed name-only draft and reuses its identity when the owner retries", async () => {
    const name = "Run a book club";
    mocks.create.mockResolvedValueOnce({ result: { success: false } }).mockImplementationOnce(async () => {
      mocks.loadWorkspace.mockResolvedValue({ goals: [{ ...goal, title: name, outcome: name, taskIds: [] }], tasks: [task] });
      return { goalId: goal.id, result: { success: true } };
    });
    render(<GoalsWorkspace />);
    await screen.findByText("Set your first goal");
    expect(screen.queryByRole("button", { name: /guided/i })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "New goal" }));
    expect(screen.getByRole("radiogroup", { name: "Goal type" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Add task" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeDisabled();
    fireEvent.submit(screen.getByRole("form", { name: "New goal" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Enter a goal name.");
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: name } });
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Goal name")).toHaveValue(name);
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    await screen.findByRole("button", { name: "Edit goal", exact: true });
    const first = mocks.create.mock.calls[0];
    expect(first?.[0]).toMatchObject({ title: name, outcome: name, taskIds: [], category: null });
    const saved = goalInput(first[0]);
    expect(saved.zoneId ?? null).toBeNull();
    expect(saved.stages ?? []).toEqual([]);
    expect(saved.targetDate ?? null).toBeNull();
    expect(first?.[1]).toMatchObject({ confirmedByUser: true, draftId: expect.any(String) });
    expect(mocks.create.mock.calls[1]?.[1].draftId).toBe(first?.[1].draftId);
  });

  it("unwinds the editor before detail and clears planning information on lock", async () => {
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [task] });
    const view = render(<GoalsWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: /Plan launch/ }));
    fireEvent.click(screen.getByRole("button", { name: "Add step" }));
    fireEvent.change(screen.getByRole("textbox", { name: "Write the step" }), { target: { value: "Private unsaved step" } });
    act(() => { expect(unwindBackLayer("/one/goals")).toBe(true); });
    expect(screen.queryByRole("textbox", { name: "Write the step" })).toBeNull();
    expect(mocks.savePlan).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Edit goal", exact: true }));
    fireEvent.change(screen.getByLabelText("Goal name"), { target: { value: "Private unsaved edit" } });
    act(() => { expect(unwindBackLayer("/one/goals")).toBe(true); });
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard" }));
    expect(screen.getByRole("button", { name: "Edit goal", exact: true })).toBeVisible();
    act(() => { expect(unwindBackLayer("/one/goals")).toBe(true); });
    expect(screen.getByRole("button", { name: /Plan launch/ })).toBeVisible();
    act(() => { expect(unwindBackLayer("/one/goals")).toBe(false); });
    expect(mocks.savePlan).not.toHaveBeenCalled();

    mocks.unlocked = false;
    view.rerender(<GoalsWorkspace />);
    expect(screen.getByRole("button", { name: "Unlock vault" })).toBeVisible();
    expect(screen.queryByText(goal.title)).not.toBeInTheDocument();
    expect(screen.queryByText(task.title)).not.toBeInTheDocument();
  });

  it("reviews a typed Chat draft without writing, then saves edited steps only after confirmation", async () => {
    const proposal = { type: "goals.plan", status: "proposal_ready", title: goal.title, outcome: goal.outcome,
      category: "Work", steps: ["Draft the notes", "Find a venue"], target_date: "2028-02-29", taskIds: ["untrusted-id"] };
    expect(readGoalPlanProposal({ ...proposal, steps: [""] })).toBeNull();
    expect(readGoalPlanProposal({ ...proposal, target_date: "2027-02-29" })).toBeNull();
    const draft = readGoalPlanProposal(proposal)!;
    expect(draft.taskIds).toEqual([]);
    mocks.create.mockResolvedValue({ goalId: goal.id, result: { success: true } });
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={draft} credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);

    const review = screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ });
    expect(review.closest("[data-a2ui-surface]")).not.toBeNull();
    fireEvent.click(review);
    expect(await screen.findByLabelText("Task 1")).toHaveValue("Draft the notes");
    act(() => { expect(unwindBackLayer("/")).toBe(true); });
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    expect(await screen.findByLabelText("Category (optional)")).toHaveValue("Work");
    const dateInput = screen.getByLabelText("Target date (optional)");
    expect(dateInput).toHaveValue("2028-02-29");
    fireEvent.change(dateInput, { target: { value: "2028-03-01" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove task 1" }));
    expect(screen.getByLabelText("Task 1")).toHaveValue("Find a venue");
    expect(screen.getByLabelText("Task 1")).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Undo task removal" }));
    expect(screen.getByLabelText("Task 1")).toHaveValue("Draft the notes");
    expect(screen.getByLabelText("Task 2")).toHaveValue("Find a venue");
    fireEvent.click(screen.getByRole("button", { name: "Remove task 2" }));
    fireEvent.change(screen.getByLabelText("Task 1"), { target: { value: "Organize the notes" } });
    fireEvent.click(screen.getByRole("button", { name: "Add task" }));
    expect(screen.getByLabelText("Task 2")).toHaveFocus();
    fireEvent.change(screen.getByLabelText("Task 2"), { target: { value: " Send the agenda " } });
    fireEvent.click(await screen.findByRole("button", { name: "Other tasks" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /Draft agenda/ }));
    expect(mocks.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByRole("link", { name: "View goal" })).toHaveAttribute("href", "/one/goals?goal=goal-a");
    expect(screen.queryByRole("button", { name: /^Review (plan|with task suggestions)$/ })).not.toBeInTheDocument();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        category: "Work", targetDate: "2028-03-01", steps: ["Organize the notes", "Send the agenda"], taskIds: [task.id],
      }),
      expect.objectContaining({ confirmedByUser: true, draftId: expect.any(String) }),
    );
  });

  it("keeps a third reviewed approach selectable directly in Chat", () => {
    const approaches = [
      { label: "Buy gradually", tradeoff: "Spread out purchases.", steps: ["Prioritize purchases"] },
      { label: "Upgrade comfort first", tradeoff: "Spend more on seating.", steps: ["Try chairs"] },
      { label: "Reuse what I own", tradeoff: "Keep initial costs low, but check the old desk and chair for comfort first.", steps: ["Inventory available gear"] },
    ];
    const proposal = readGoalPlanProposal({ status: "proposal_ready", type: "goals.plan",
      title: "Set up a home office", outcome: "A comfortable place for focused work",
      category: "Home", steps: approaches[0].steps, approaches });
    expect(proposal?.approaches).toHaveLength(3);
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const onAnswer = vi.fn();
    const view = render(<ChatGoalPlanCard draftId={DRAFT_ID} conversational proposal={proposal!} credentials={credentials} onAnswer={onAnswer} />);
    for (const option of approaches) {
      expect(screen.getByRole("button", { name: option.label })).toHaveAccessibleDescription(option.tradeoff);
      expect(screen.getByText(option.tradeoff)).toBeVisible();
    }
    // The shared button label is single-line. Both lines must wrap inside it and select the same path.
    const description = screen.getByText(approaches[2].tradeoff);
    const wrappingContent = description.closest("span.whitespace-normal");
    expect(wrappingContent).toContainElement(screen.getByText(approaches[2].label));
    fireEvent.click(description);
    expect(onAnswer).toHaveBeenCalledExactlyOnceWith(expect.stringContaining(approaches[2].label));
    expect(screen.queryByRole("button", { name: "Save goal" })).not.toBeInTheDocument();
    view.rerender(<ChatGoalPlanCard draftId={DRAFT_ID} conversational earlierTurn hidden proposal={proposal!} credentials={credentials} onAnswer={onAnswer} />);
    for (const option of approaches) {
      const button = screen.getByRole("button", { name: option.label });
      expect(button).toBeDisabled();
      expect(screen.getByText(option.tradeoff)).toBeVisible();
      fireEvent.click(button);
    }
    expect(onAnswer).toHaveBeenCalledTimes(1);
    view.rerender(<ChatGoalPlanCard draftId={DRAFT_ID} conversational proposal={proposal!} credentials={credentials} />);
    fireEvent.click(screen.getByRole("button", { name: approaches[2].label }));
    expect(screen.getByRole("button", { name: approaches[2].label })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByText(approaches[2].steps[0])).toBeVisible();
    expect(screen.queryByText(approaches[0].steps[0])).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeEnabled();
    view.rerender(<ChatGoalDraft plan={{ ...proposal!, approaches: undefined, steps: approaches[2].steps }} />);
    expect(screen.getByText(approaches[2].steps[0])).toBeVisible();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Edit details" })).toBeDisabled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it.each([false, true])("reconciles a chosen approach after an uncertain save (saved: %s)", async (alreadySaved) => {
    const primary = {
      label: "Save toward buying outright", tradeoff: "More saving before purchase.",
      steps: ["Calculate a savings target"],
    };
    const alternative = {
      label: "Compare financing", tradeoff: "Compare the full cost of different offers.",
      steps: ["Request comparable quotes", "Check total cost"], taskIds: ["ignored"],
    };
    const wire = {
      status: "proposal_ready", type: "goals.plan", title: "Buy a car", outcome: "Choose and purchase a car",
      category: "Vehicle", target_date: "2028-12-09", steps: primary.steps, approaches: [primary, alternative],
    };
    expect(readGoalPlanProposal({ ...wire, approaches: [primary] })).toBeNull();
    expect(readGoalPlanProposal({ ...wire, approaches: [primary, alternative, primary] })).toBeNull();
    expect(readGoalPlanProposal({ ...wire, approaches: [primary, { ...alternative, steps: [] }] })).toBeNull();
    const oversized = { ...alternative, steps: Array.from({ length: 9 }, (_, i) => "Step " + i) };
    expect(readGoalPlanProposal({ ...wire, approaches: [primary, oversized] })).toBeNull();
    expect(readGoalPlanProposal({ ...wire, steps: ["Unreviewed step"] })).toBeNull();
    const proposal = readGoalPlanProposal(wire)!;
    expect(proposal.approaches?.[1]).not.toHaveProperty("taskIds");
    mocks.create.mockResolvedValueOnce({ result: { success: false } })
      .mockResolvedValueOnce({ goalId: goal.id, result: { success: true } });
    mocks.findByDraft.mockResolvedValueOnce(alreadySaved ? goal : null);
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={proposal}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);

    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    expect(screen.getByRole("button", { name: "Review approach with suggestions" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save goal" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("radio", { name: primary.label }));
    fireEvent.click(screen.getByRole("button", { name: "Review approach with suggestions" }));
    expect(screen.getByLabelText("Task 1")).toHaveValue(primary.steps[0]);

    act(() => { expect(dismissTopmostOverlay()).toBe(true); });
    expect(screen.getByRole("radiogroup", { name: "Goal approaches" })).toBeVisible();
    fireEvent.click(screen.getByRole("radio", { name: alternative.label }));
    fireEvent.click(screen.getByRole("button", { name: "Review approach with suggestions" }));
    expect(screen.getByLabelText("Task 1")).toHaveValue(alternative.steps[0]);
    expect(screen.getByLabelText("Target date (optional)")).toHaveValue(wire.target_date);
    fireEvent.change(screen.getByLabelText("Task 1"), { target: { value: "Compare two written quotes" } });
    fireEvent.click(screen.getByRole("button", { name: "Remove task 2" }));
    expect(mocks.create).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    await screen.findByRole("alert");
    expect(screen.getByLabelText("Task 1")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Change approach" })).not.toBeInTheDocument();
    act(() => { expect(dismissTopmostOverlay()).toBe(true); });
    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    expect(screen.getByLabelText("Task 1")).toHaveValue("Compare two written quotes");
    expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
    const retry = screen.getByRole("button", { name: "Retry save" });
    expect(retry).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Check status" }));
    if (!alreadySaved) {
      expect(await screen.findByText(/No saved goal was found/)).toBeVisible();
      expect(retry).toBeEnabled();
      fireEvent.click(retry);
    }

    expect(await screen.findByRole("link", { name: "View goal" })).toBeVisible();
    expect(mocks.findByDraft).toHaveBeenCalledWith(expect.objectContaining({
      userId: mocks.owner, draftId: mocks.create.mock.calls[0]?.[1].draftId,
    }));
    expect(mocks.create).toHaveBeenCalledTimes(alreadySaved ? 1 : 2);
    const first = mocks.create.mock.calls[0];
    expect(first?.[0]).toEqual({
      title: wire.title, outcome: wire.outcome, category: wire.category, targetDate: wire.target_date,
      taskIds: [], steps: ["Compare two written quotes"],
    });
    expect(first?.[1]).toMatchObject({ confirmedByUser: true, draftId: expect.any(String) });
    if (!alreadySaved) expect(mocks.create.mock.calls[1]).toEqual(first);
  });

  it("lets the owner remove a disappeared task after a definitive pre-write rejection", async () => {
    mocks.create.mockResolvedValueOnce({ result: { success: false }, rejection: "task_unavailable" })
      .mockResolvedValueOnce({ goalId: goal.id, result: { success: true } });
    mocks.loadWorkspace.mockResolvedValueOnce({ goals: [], tasks: [task] })
      .mockResolvedValueOnce({ goals: [], tasks: [] });
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={{ title: goal.title, outcome: goal.outcome, taskIds: [] }}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);

    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    fireEvent.click(await screen.findByRole("button", { name: "Other tasks" }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /Draft agenda/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("A linked task is no longer available");
    expect(screen.queryByRole("button", { name: "Check status" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("checkbox", { name: "Unavailable task" }));
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    expect(await screen.findByRole("link", { name: "View goal" })).toBeVisible();
    expect(mocks.create.mock.calls.map(([plan]) => plan.taskIds)).toEqual([[task.id], []]);
  });

  it("opens the saved goal from Chat and unwinds the link to the collection", async () => {
    mocks.search = "goal=goal-a";
    mocks.loadWorkspace.mockResolvedValue({ goals: [goal], tasks: [task] });
    render(<GoalsWorkspace />);
    expect(screen.queryByText("This goal is unavailable.")).not.toBeInTheDocument();
    expect(await screen.findByText("1 of 1 steps done")).toBeVisible();
    expect(screen.getByRole("link", { name: "Open Tasks" })).toHaveAttribute("href", "/one/tasks?from=goals&goal=goal-a");
    act(() => { expect(unwindBackLayer("/one/goals")).toBe(true); });
    expect(mocks.replace).toHaveBeenCalledWith("/one/goals", { scroll: false });
    expect(screen.getByRole("button", { name: /Plan launch/ })).toBeVisible();
  });

  it("keeps the draft editable when existing tasks cannot load", async () => {
    mocks.loadWorkspace.mockRejectedValueOnce(new Error("offline"));
    const proposal = { title: goal.title, outcome: goal.outcome, taskIds: [], steps: [task.title] };
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={proposal} credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    fireEvent.change(screen.getByLabelText("Task 1"), { target: { value: "Review the notes" } });
    expect(await screen.findByText("Saved tasks couldn’t load.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    fireEvent.click(await screen.findByRole("button", { name: "Other tasks" }));
    expect(await screen.findByRole("checkbox", { name: /Draft agenda/ })).toBeVisible();
    expect(screen.getByLabelText("Task 1")).toHaveValue("Review the notes");
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("asks the agent on each review, shows its reason and saves only the links the owner selects", async () => {
    const unrelated = { ...task, id: "task-unrelated", title: "Complete the lab assignment" };
    mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [unrelated, task] });
    mocks.findRelevantGoalTasks.mockResolvedValue([{ taskId: task.id, reason: "An agenda helps prepare the launch." }]);
    mocks.create.mockResolvedValue({ goalId: goal.id, result: { success: true } });
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={{ title: goal.title, outcome: goal.outcome, taskIds: [] }}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);

    expect(mocks.findRelevantGoalTasks).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Review with task suggestions" }));
    expect(await screen.findByText("An agenda helps prepare the launch.")).toBeVisible();
    await screen.findByRole("checkbox", { name: /Draft agenda/ });
    fireEvent.click(screen.getByRole("button", { name: "Cancel", exact: true }));
    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    const match = await screen.findByRole("checkbox", { name: /Draft agenda/ });
    expect(match).not.toBeChecked();
    expect(screen.queryByRole("button", { name: "Allow for this session" })).toBeNull();
    expect(mocks.findRelevantGoalTasks).toHaveBeenCalledTimes(2);
    expect(mocks.findRelevantGoalTasks).toHaveBeenCalledWith(expect.objectContaining({
      goal: { title: goal.title, outcome: goal.outcome },
    }));
    expect(screen.queryByRole("checkbox", { name: /lab assignment/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Other tasks" }));
    const manual = screen.getByRole("checkbox", { name: /lab assignment/ });
    fireEvent.click(manual);
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByRole("link", { name: "View goal" })).toBeVisible();
    expect(mocks.create.mock.calls[0]?.[0]).toMatchObject({ taskIds: [unrelated.id] });
  });

  it("keeps optional task matching in Chat review without reintroducing it in the manual goal form", async () => {
    mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [task] });
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={{ title: goal.title, outcome: goal.outcome, taskIds: [] }}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    expect(await screen.findByText("No relevant tasks found.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Other tasks" }));
    expect(screen.getByRole("checkbox", { name: /Draft agenda/ })).not.toBeChecked();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  it("still saves after a silent renewal, and never across a lock", async () => {
    mocks.loadWorkspace.mockResolvedValue({ goals: [], tasks: [] });
    mocks.create.mockResolvedValue({ goalId: goal.id, result: { success: true } });
    const card = (token: string) => <ChatGoalPlanCard draftId={DRAFT_ID} conversational
      proposal={{ title: goal.title, outcome: goal.outcome, taskIds: [], steps: ["Draft agenda"] }}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: token }} />;
    const view = render(card("first-token"));
    act(() => advanceVaultSessionEpoch({ renewal: true }));
    view.rerender(card("renewed-token"));
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(await screen.findByText("Goal saved")).toBeVisible();
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith(expect.anything(),
      expect.objectContaining({ vaultOwnerToken: "renewed-token", draftId: DRAFT_ID }));

    // Another unlock is another review, so the card from the last one no longer writes.
    view.unmount();
    render(card("renewed-token"));
    act(() => advanceVaultSessionEpoch());
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    await act(async () => undefined);
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  it("drops an in-flight match when vault authority changes", async () => {
    const pending = Promise.withResolvers<{ taskId: string; reason: string }[]>();
    mocks.findRelevantGoalTasks.mockReturnValue(pending.promise);
    render(<ChatGoalPlanCard draftId={DRAFT_ID} proposal={{ title: goal.title, outcome: goal.outcome, taskIds: [] }}
      credentials={{ userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" }} />);
    fireEvent.click(screen.getByRole("button", { name: /^Review (plan|with task suggestions)$/ }));
    await waitFor(() => expect(mocks.findRelevantGoalTasks).toHaveBeenCalledOnce());
    const request = mocks.findRelevantGoalTasks.mock.calls[0]?.[0];
    await act(async () => {
      advanceVaultSessionEpoch();
      pending.resolve([{ taskId: task.id, reason: "From a previous review" }]);
    });
    expect(request.signal.aborted).toBe(true);
    expect(request.isCurrent()).toBe(false);
    expect(screen.queryByText("From a previous review")).toBeNull();
    expect(screen.queryByRole("checkbox", { name: /Draft agenda/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Other tasks" }));
    expect(screen.getByRole("checkbox", { name: /Draft agenda/ })).not.toBeChecked();
  });

  it("hydrates read-only projected goals and linked step progress from Private Pod Agent-Custody on cold open before vault unlock", async () => {
    mocks.unlocked = false;
    publishValidatedAuthSessionPrincipal({
      ownerId: mocks.owner,
      firebaseUid: mocks.owner,
      accountGeneration: 1,
    });
    const authSpy = vi
      .spyOn(AuthService, "getCurrentUser")
      .mockReturnValue({ uid: mocks.owner } as ReturnType<typeof AuthService.getCurrentUser>);
    const statusSpy = vi
      .spyOn(ApiService, "getPersonalAgentStatus")
      .mockResolvedValue({ hostingMode: "hussh_pods" } as Awaited<
        ReturnType<typeof ApiService.getPersonalAgentStatus>
      >);
    const podSpy = vi
      .spyOn(ApiService, "ownerPodRequest")
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            goals: [
              {
                id: "goal-cold-1",
                title: "Ship autonomous pod readiness",
                outcome: "Cold opens read agent-custody state without foreground unlock.",
                status: "active",
                target_date: "2028-02-29",
                task_ids: ["task-cold-1"],
                revision: 2,
                updated_at: "2026-12-11T10:00:00.000Z",
              },
            ],
            tasks: [
              {
                id: "task-cold-1",
                title: "Verify cold open readback",
                status: "done",
                due_at: null,
                revision: 1,
                updated_at: "2026-12-11T10:00:00.000Z",
              },
            ],
            sourceUpdatedAt: "2026-12-11T10:00:00.000Z",
            recordedAtMs: 1_765_447_200_000,
            sessionOnlyLockdown: false,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
    try {
      render(<GoalsWorkspace />);
      const card = await screen.findByRole("button", {
        name: /Ship autonomous pod readiness/,
      });
      expect(
        screen.getByText(
          "Your goals are saved in your vault. Unlock to see and edit them.",
        ),
      ).toBeVisible();
      expect(mocks.loadWorkspace).not.toHaveBeenCalled();
      expect(screen.queryByRole("button", { name: "New goal" })).toBeNull();
      expect(screen.getByRole("button", { name: "Unlock vault" })).toBeVisible();

      fireEvent.click(card);
      expect(await screen.findByText("1 of 1 steps done")).toBeVisible();
      expect(screen.getByText("Verify cold open readback")).toBeVisible();
      expect(screen.getByText("Done")).toBeVisible();
    } finally {
      authSpy.mockRestore();
      statusSpy.mockRestore();
      podSpy.mockRestore();
    }
  });

  it("renders the iOS Goal Detail summary card, single Add step trigger, Open Tasks row, and balanced actions", async () => {
    const emptyGoal = { ...goal, id: "goal-empty", title: "dj", outcome: "dj", targetDate: "2222-02-22", taskIds: [] };
    mocks.loadWorkspace.mockResolvedValue({ goals: [emptyGoal], tasks: [] });
    render(<GoalsWorkspace />);
    fireEvent.click(await screen.findByRole("button", { name: /^dj/ }));

    expect(screen.getByRole("heading", { name: "dj" })).toBeVisible();
    expect(screen.getByText("0%")).toBeVisible();
    expect(screen.getByText("No steps yet. Add your first step.")).toBeVisible();
    expect(screen.getByText("Add your first step")).toBeVisible();
    // Single step-add trigger when idle (no duplicate always-open input alongside Add step).
    expect(screen.getAllByRole("button", { name: "Add step" })).toHaveLength(1);
    expect(screen.queryByRole("textbox", { name: "Write the step" })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open Tasks" })).toHaveAttribute("href", "/one/tasks?from=goals&goal=goal-empty");
    expect(screen.getByText("Manage this goal’s steps in Tasks")).toBeVisible();
    expect(screen.getByRole("button", { name: "Edit goal", exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Mark complete", exact: true })).toBeVisible();
    expect(screen.getByRole("button", { name: "Delete goal", exact: true })).toBeVisible();
  });

  it("completes a single pending linked step with revision check and handles stale-revision conflict in ChatSavedGoalsCard", async () => {
    const credentials = { userId: mocks.owner, vaultKey: "test-key", vaultOwnerToken: "test-token" };
    const longStep: TodoItem = {
      ...task,
      id: "step-long",
      title: "Open a separate dedicated savings account or fund for this sister's wedding",
      status: "pending",
      revision: 3,
      completedAt: null,
    };
    const secondStep: TodoItem = {
      ...task,
      id: "step-2",
      title: "Set up an automated monthly transfer",
      status: "pending",
      revision: 2,
      completedAt: null,
    };
    const activeGoal: Goal = { ...goal, id: "goal-wedding", title: "Wedding fund", taskIds: [longStep.id, secondStep.id] };

    mocks.loadWorkspace.mockResolvedValue({ goals: [activeGoal], tasks: [longStep, secondStep] });
    mocks.setTaskStatus.mockResolvedValueOnce({ success: false, conflict: true });
    render(
      <ChatSavedGoalsCard
        active
        busy={false}
        receiptGoalId={activeGoal.id}
        offer={{ target: "goal", intent: "view", query: activeGoal.title }}
        credentials={credentials}
        onEditorOpenChange={vi.fn()}
      />,
    );

    const doneButton = await screen.findByRole("button", { name: `Done: ${longStep.title}` });
    fireEvent.click(doneButton);
    await screen.findByText(/This item changed before it could be saved/i);
    expect(mocks.setTaskStatus).toHaveBeenCalledWith(expect.objectContaining({
      task: longStep,
      expectedRevision: 3,
      status: "done",
    }));

    fireEvent.click(screen.getByRole("button", { name: "Refresh saved items" }));
    mocks.setTaskStatus.mockResolvedValueOnce({ success: true });
    mocks.loadWorkspace.mockResolvedValueOnce({
      goals: [activeGoal],
      tasks: [{ ...longStep, status: "done", revision: 4 }, secondStep],
    });
    fireEvent.click(await screen.findByRole("button", { name: `Done: ${longStep.title}` }));
    await screen.findByText(`Step completed: ${longStep.title}.`);
    expect(screen.getByText(/1 of 2 steps complete/)).toBeVisible();
    expect(screen.queryByRole("button", { name: `Done: ${longStep.title}` })).toBeNull();
    expect(screen.getByRole("button", { name: `Done: ${secondStep.title}` })).toBeVisible();
  });

  it("uses one shared SwipeViews frame with page-inset panels and paginates long goal lists via useLongList", async () => {
    const manyGoals: Goal[] = Array.from({ length: 24 }, (_, index) => ({
      ...goal,
      id: `goal-${index + 1}`,
      title: `Goal milestone ${String(index + 1).padStart(2, "0")}`,
      outcome: `Finish milestone ${index + 1}`,
      taskIds: [],
      updatedAt: `2026-06-${String(24 - index).padStart(2, "0")}T12:00:00Z`,
    }));
    mocks.loadWorkspace.mockResolvedValue({ goals: manyGoals, tasks: [] });

    const { container } = render(<GoalsWorkspace />);

    expect(await screen.findByText("Goal milestone 01")).toBeVisible();
    // Both Tasks and Goals panels live inside one shared SwipeViews frame with page insets.
    expect(screen.getByTestId("goals-panel-tasks")).toBeInTheDocument();
    expect(screen.getByTestId("goals-panel-goals")).toBeInTheDocument();
    expect(container.querySelectorAll('[data-swipe-panel-inset="page"]')).toHaveLength(2);

    // First page renders 20 goals and hides 21..24 behind LongListEnd's Show more action.
    expect(screen.getByText("Goal milestone 20")).toBeVisible();
    expect(screen.queryByText("Goal milestone 21")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: /Show more/i }));
    expect(await screen.findByText("Goal milestone 24")).toBeVisible();
  });
});
