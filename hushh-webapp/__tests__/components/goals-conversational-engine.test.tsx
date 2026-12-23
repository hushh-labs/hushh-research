// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { deriveGoalTruth, type Goal } from "@/lib/goals/goal-model";
import { readGoalPlanProposal } from "@/lib/goals/goal-plan-proposal";
import { BUYING_GOAL_STAGES, GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import { ChatGoalDraft } from "@/components/goals/chat-goal-plan-card";
import { GoalEditor } from "@/components/goals/goal-editor";
import { GoalsIntakeSheet } from "@/components/goals/goals-intake-sheet";
import type { TodoItem } from "@/lib/todos/todo-list-model";

const BASE_GOAL: Goal = {
  id: "goal_1",
  title: "Buy an iPhone 16 Pro",
  outcome: "Buy best-value variant within budget",
  category: "Money & Finance",
  targetDate: "2027-02-01",
  status: "active",
  taskIds: ["t1", "t2"],
  revision: 1,
  createdAt: "2026-12-23T00:00:00.000Z",
  updatedAt: "2026-12-23T00:00:00.000Z",
  completedAt: null,
  deletedAt: null,
};

const TASKS: TodoItem[] = [
  {
    id: "t1",
    title: "Compare official retail prices",
    status: "done",
    date: "2026-12-10",
    revision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    completedAt: "2026-12-10T00:00:00.000Z",
    deletedAt: null,
  },
  {
    id: "t2",
    title: "Check trade-in value",
    status: "pending",
    date: "2026-12-15",
    revision: 1,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-10T00:00:00.000Z",
    completedAt: null,
    deletedAt: null,
  },
];

describe("Goals conversational engine, staged cards, editor, and intake sheet", () => {
  afterEach(() => {
    cleanup();
  });

  it("derives honest progress and flags overdue steps without calling active goals completed", () => {
    const map = new Map(TASKS.map((t) => [t.id, t]));
    const truth = deriveGoalTruth(BASE_GOAL, map, "2026-12-23");
    expect(truth.doneCount).toBe(1);
    expect(truth.totalCount).toBe(2);
    expect(truth.progressLabel).toBe("1 of 2 steps done");
    expect(truth.nextStep?.id).toBe("t2");
    expect(truth.overdueSteps.map((t) => t.id)).toEqual(["t2"]);
    expect(truth.isOverdue).toBe(true);
  });

  it("reads staged buying goal proposals from backend tool results", () => {
    const parsed = readGoalPlanProposal({
      status: "proposal_ready",
      type: "goals.plan",
      title: "Buy an iPhone 16 Pro",
      outcome: "Compare and buy on budget",
      category: "Money",
      steps: ["Shortlist top 2 models", "Compare prices"],
      zone_id: "money",
      mode: "project",
      goal_kind: "buying",
      stages: [
        {
          name: "Pick the right model",
          timing: "Day 1 to 2",
          steps: [{ title: "Shortlist top 2 models", owner: "one" }],
        },
        {
          name: "Compare prices",
          timing: "Day 2 to 4",
          steps: [{ title: "Check official retail price", owner: "user" }],
        },
      ],
    });

    expect(parsed).not.toBeNull();
    expect(parsed?.goalKind).toBe("buying");
    expect(parsed?.zoneId).toBe("money");
    expect(parsed?.stages).toHaveLength(2);
    expect(parsed?.stages?.[0]?.steps[0]?.owner).toBe("one");
  });

  it("renders staged buying plans with owner pills, completion rule, buying CTAs, and chat-first edit chips", () => {
    const onAnswer = vi.fn();
    const onSave = vi.fn();
    const onEdit = vi.fn();

    render(
      <ChatGoalDraft
        plan={{
          title: "Buy an iPhone 16 Pro",
          outcome: "Compare and buy on budget",
          category: "Money",
          taskIds: [],
          steps: ["Shortlist top 2 models"],
          goalKind: "buying",
          stages: BUYING_GOAL_STAGES.map((stage) => ({
            ...stage,
            steps: stage.steps.map((step) => ({ ...step })),
          })),
        }}
        controls={{
          selection: "",
          disabled: false,
          choose: vi.fn(),
          onAnswer,
          save: onSave,
          edit: onEdit,
          error: null,
        }}
      />,
    );

    expect(screen.getByText(/Stage 1 - Pick the right model/i)).toBeInTheDocument();
    expect(screen.getByText(/Tap Done on a step, or tell me in chat/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Compare prices now" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Watch for deals" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    expect(screen.getByRole("button", { name: "Budget" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Budget" }));
    expect(onAnswer).toHaveBeenCalledWith("Edit the budget for Buy an iPhone 16 Pro.");
  });

  it("keeps GoalEditor free of forced General category and allows saving without a required success textarea (BUG-011)", () => {
    const onSave = vi.fn();
    render(
      <GoalEditor
        initial={{ title: "Fremont", outcome: "", category: null, taskIds: [], steps: ["Pick dates"] }}
        matchReview={null}
        tasks={[]}
        owner={{ userId: "u1", vaultOwnerToken: "tok" }}
        editing={false}
        saving={false}
        error={null}
        onSave={onSave}
        onCancel={vi.fn()}
      />,
    );

    const categoryInput = screen.getByLabelText("Category (optional)") as HTMLInputElement;
    expect(categoryInput.value).toBe("");

    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      title: "Fremont",
      outcome: "Fremont",
      category: null,
      steps: ["Pick dates"],
    });
  });

  it("walks through 10-zone GoalsIntakeSheet one question at a time to Review preview before saving", () => {
    const onSave = vi.fn();
    render(
      <GoalsIntakeSheet
        open
        existingGoals={[BASE_GOAL]}
        saving={false}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    // All 10 zones rendered
    expect(GOAL_ZONES).toHaveLength(10);
    expect(screen.getByText("Health & Fitness")).toBeInTheDocument();
    expect(screen.getByText("Mind & Wellbeing")).toBeInTheDocument();

    // Duplicate warning when matching active goal title
    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Buy an iPhone 16 Pro" },
    });
    expect(screen.getByText(/already have an active goal/i)).toBeInTheDocument();

    // Continue to question 1
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(screen.getByRole("button", { name: "Skip - you decide" })).toBeInTheDocument();

    // Tap Save now escape hatch -> Review preview card before creating goal
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    expect(screen.getByText("Review your goal")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();

    // Opt into Feed check-in and Save goal
    fireEvent.click(screen.getByRole("button", { name: "Feed (Sundays 9 AM)" }));
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0]).toMatchObject({
      title: "Buy an iPhone 16 Pro",
      zoneId: "money",
      goalKind: "buying",
      checkin: expect.objectContaining({ enabled: true, channel: "feed", cadence: "weekly" }),
    });
  });

  it("preserves explicit Mind & Wellbeing zone for 'watch less TV' instead of buying heuristics", () => {
    const onSave = vi.fn();
    render(
      <GoalsIntakeSheet
        open
        existingGoals={[]}
        saving={false}
        onSave={onSave}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "watch less TV" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Mind & Wellbeing/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    expect(screen.getByText("Review your goal")).toBeInTheDocument();
    expect(screen.getByText(/Pick a tiny anchor/i)).toBeInTheDocument();
    expect(screen.queryByText(/Pick the right model/i)).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0];
    expect(saved).toMatchObject({
      title: "watch less TV",
      zoneId: "mind",
      category: "Mind & Wellbeing",
      goalKind: "general",
    });
    expect(saved.stages?.map((s: { name: string }) => s.name)).toEqual([
      "Pick a tiny anchor",
      "Keep the streak gentle",
    ]);
  });
});
