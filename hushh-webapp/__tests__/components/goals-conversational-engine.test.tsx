// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import {
  GoalContractError,
  deriveGoalTruth,
  goalInput,
  localTodayIso,
  type Goal,
  type GoalZoneId,
} from "@/lib/goals/goal-model";
import { readGoalPlanProposal } from "@/lib/goals/goal-plan-proposal";
import { GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import { ChatGoalDraft } from "@/components/goals/chat-goal-plan-card";
import { GoalEditor } from "@/components/goals/goal-editor";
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

describe("Goals conversational engine, staged cards, and editor", () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it("derives honest progress and flags overdue steps using local calendar date", () => {
    const map = new Map(TASKS.map((t) => [t.id, t]));
    const truth = deriveGoalTruth(BASE_GOAL, map, "2026-12-23");
    expect(truth.doneCount).toBe(1);
    expect(truth.totalCount).toBe(2);
    expect(truth.progressLabel).toBe("1 of 2 steps done");
    expect(truth.nextStep?.id).toBe("t2");
    expect(truth.overdueSteps.map((t) => t.id)).toEqual(["t2"]);
    expect(truth.isOverdue).toBe(true);

    // When todayIso is omitted, deriveGoalTruth uses local calendar date (not UTC).
    vi.useFakeTimers();
    const localDate = new Date(2026, 11, 24, 0, 30, 0);
    vi.setSystemTime(localDate);
    const localIso = localTodayIso(localDate);
    expect(localIso).toBe("2026-12-24");

    const dueTodayTask: TodoItem = {
      ...TASKS[1]!,
      id: "t_today",
      date: localIso,
      status: "pending",
    };
    const goalDueToday: Goal = { ...BASE_GOAL, taskIds: ["t_today"], targetDate: localIso };
    const defaultTruth = deriveGoalTruth(goalDueToday, new Map([["t_today", dueTodayTask]]));
    expect(defaultTruth.overdueSteps).toHaveLength(0);
    expect(defaultTruth.isOverdue).toBe(false);
  });

  it("validates zoneId, stages, and checkin in goalInput()", () => {
    expect(GOAL_ZONES).toHaveLength(10);
    expect(() =>
      goalInput({
        title: "Test",
        outcome: "Test",
        zoneId: "not_a_zone" as GoalZoneId,
      }),
    ).toThrow(GoalContractError);

    expect(() =>
      goalInput({
        title: "Test",
        outcome: "Test",
        stages: [],
      }),
    ).toThrow(GoalContractError);

    expect(() =>
      goalInput({
        title: "Test",
        outcome: "Test",
        stages: [
          {
            name: "Bad owner",
            steps: [{ title: "Step", owner: "robot" as "user" }],
          },
        ],
      }),
    ).toThrow(GoalContractError);

    const valid = goalInput({
      title: "Valid",
      outcome: "Valid",
      zoneId: "health",
      stages: [{ name: "Week 1", steps: [{ title: "Walk", owner: "user" }] }],
      checkin: { enabled: true, channel: "feed", cadence: "weekly" },
    });
    expect(valid.zoneId).toBe("health");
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
          stages: [
            {
              name: "Pick the right model",
              timing: "Day 1 to 2",
              steps: [{ title: "Shortlist top 2 models", owner: "one" }],
            },
          ],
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
    expect(screen.queryByText(/Tap Done on a step, or tell me in chat/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Compare prices now" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Watch for deals" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Edit", exact: true })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit details" }));
    expect(onEdit).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("button", { name: "Compare prices now" }));
    expect(onAnswer).toHaveBeenCalledWith("Compare current prices now for Buy an iPhone 16 Pro.");
  });

  it("keeps GoalEditor free of forced General category and allows saving without a required success textarea (BUG-011)", () => {
    const onSave = vi.fn();
    render(
      <GoalEditor
        initial={{ title: "Trip planning", outcome: "", category: null, taskIds: [], steps: ["Pick dates"] }}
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
      title: "Trip planning",
      outcome: "Trip planning",
      category: null,
      steps: ["Pick dates"],
    });
  });

  it("renders ChatGoalDraft plan steps without legacy bullet footer", () => {
    render(
      <ChatGoalDraft
        plan={{
          title: "Save for watch",
          outcome: "Save 10,000 rupees",
          category: "Money & Finance",
          taskIds: [],
          steps: ["Set aside 10,000 rupees"],
        }}
        controls={{
          selection: "",
          disabled: false,
          choose: vi.fn(),
          save: vi.fn(),
          edit: vi.fn(),
          error: null,
        }}
      />,
    );
    expect(screen.getByText("Plan steps")).toBeInTheDocument();
    expect(screen.queryByText(/Tap Done on a step, or tell me in chat/i)).toBeNull();
  });

  it("retains Change time and Add reminder actions on dated non-buying drafts", () => {
    const onAnswer = vi.fn();
    render(
      <ChatGoalDraft
        plan={{
          title: "Save for watch",
          outcome: "Save 10,000 rupees by next month",
          category: "Money & Finance",
          targetDate: "2027-01-25",
          taskIds: [],
          steps: ["Set aside 2,500 rupees weekly"],
        }}
        controls={{
          selection: "",
          disabled: false,
          choose: vi.fn(),
          onAnswer,
          save: vi.fn(),
          edit: vi.fn(),
          error: null,
        }}
      />,
    );

    expect(screen.getByText("Jan 25, 2027")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change time" }));
    expect(onAnswer).toHaveBeenCalledWith("Change the target date for Save for watch.");
    fireEvent.click(screen.getByRole("button", { name: "Add reminder" }));
    expect(onAnswer).toHaveBeenCalledWith("Add a reminder for Save for watch.");
  });
});
