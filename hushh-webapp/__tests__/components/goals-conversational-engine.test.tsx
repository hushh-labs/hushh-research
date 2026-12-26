// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";

import {
  GoalContractError,
  deriveGoalTruth,
  goalInput,
  localTodayIso,
  type Goal,
  type GoalZoneId,
} from "@/lib/goals/goal-model";
import { readGoalPlanProposal } from "@/lib/goals/goal-plan-proposal";
import { BUYING_GOAL_STAGES, GOAL_ZONES } from "@/lib/goals/goal-playbooks";
import { ChatGoalDraft } from "@/components/goals/chat-goal-plan-card";
import { GoalDetailExtensions } from "@/components/goals/goal-detail-extensions";
import { GoalEditor } from "@/components/goals/goal-editor";
import { GoalsIntakeSheet } from "@/components/goals/goals-intake-sheet";
import { unwindBackLayer } from "@/lib/navigation/back-layers";
import { ROUTES } from "@/lib/navigation/routes";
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
    expect(screen.queryByText(/Tap Done on a step, or tell me in chat/i)).toBeNull();
    expect(screen.getByRole("button", { name: "Compare prices now" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Watch for deals" })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Edit", exact: true }));
    expect(screen.getByRole("button", { name: "Budget" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Budget" }));
    expect(onAnswer).toHaveBeenCalledWith("Edit the budget for Buy an iPhone 16 Pro.");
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

  it("walks through 10-zone GoalsIntakeSheet with explicit purchase toggle and clean human outcome labels", () => {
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

    expect(GOAL_ZONES).toHaveLength(10);
    expect(screen.getByText("Health & Fitness")).toBeInTheDocument();
    expect(screen.getByText("Mind & Wellbeing")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Buy an iPhone 16 Pro" },
    });
    expect(screen.getByText(/already have an active goal/i)).toBeInTheDocument();

    // Explicitly pick Money & Finance and toggle Planning a purchase
    fireEvent.click(screen.getByRole("button", { name: /Money & Finance/i }));
    fireEvent.click(screen.getByRole("button", { name: /Planning a purchase/i }));
    fireEvent.click(screen.getByRole("button", { name: "$1,000 to $1,500" }));
    fireEvent.click(screen.getByRole("button", { name: "Best value" }));
    fireEvent.click(screen.getByRole("button", { name: "This month" }));

    expect(screen.getByText("Review your goal")).toBeInTheDocument();
    expect(screen.getByText(/Pick the right model/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Feed \(Sundays 9 AM\)/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /Feed \+ Push/i })).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    const saved = onSave.mock.calls[0]?.[0];
    expect(saved).toMatchObject({
      title: "Buy an iPhone 16 Pro",
      zoneId: "money",
      goalKind: "buying",
      checkin: null,
    });
    expect(saved.outcome).toContain("Budget: $1,000 to $1,500");
    expect(saved.outcome).toContain("Priority: Best value");
    expect(saved.outcome).toContain("Timeline: This month");
    expect(saved.outcome).not.toMatch(/place_intent|weekly_time|monthly_comfort/);
  });

  it("saves clean human-readable outcome labels with zero snake_case keys for Travel", () => {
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
      target: { value: "Visit Kyoto" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Travel/i }));
    fireEvent.click(screen.getByRole("button", { name: "Plan a trip" }));
    fireEvent.click(screen.getByRole("button", { name: "1 to 3 months" }));
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    const saved = onSave.mock.calls[0]?.[0];
    expect(saved.outcome).toContain("Plan type: Plan a trip");
    expect(saved.outcome).toContain("Timeline: 1 to 3 months");
    expect(saved.outcome).not.toContain("place_intent");
  });

  it("preserves explicit Mind & Wellbeing zone for 'watch less TV' instead of buying stages", () => {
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

  it("shows readback recovery controls instead of locking on Saving…", () => {
    const onRetryReadback = vi.fn();
    const onCloseReadback = vi.fn();
    render(
      <GoalsIntakeSheet
        open
        existingGoals={[]}
        saving={false}
        readbackPending
        error="Your save was received, but could not refresh."
        onRetryReadback={onRetryReadback}
        onCloseReadback={onCloseReadback}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Learn Spanish" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Learning/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));

    expect(screen.getByRole("alert")).toHaveTextContent(
      "Your save was received, but could not refresh.",
    );
    expect(screen.queryByRole("button", { name: "Saving…" })).toBeNull();
    expect(screen.getByRole("button", { name: "Save goal" })).toBeDisabled();

    fireEvent.click(screen.getByRole("button", { name: "Retry refresh" }));
    expect(onRetryReadback).toHaveBeenCalledTimes(1);

    fireEvent.click(
      within(screen.getByRole("alert").parentElement!).getByRole("button", { name: "Close" }),
    );
    expect(onCloseReadback).toHaveBeenCalledTimes(1);
  });

  it("unwinds GoalsIntakeSheet phases step-by-step on Back navigation", () => {
    const onClose = vi.fn();
    render(
      <GoalsIntakeSheet
        open
        existingGoals={[]}
        saving={false}
        onSave={vi.fn()}
        onClose={onClose}
      />,
    );

    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Visit Kyoto" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Travel/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    expect(screen.getByText("Review your goal")).toBeInTheDocument();

    // preview -> questions
    let handled = false;
    act(() => {
      handled = unwindBackLayer(ROUTES.ONE_GOALS);
    });
    expect(handled).toBe(true);
    expect(screen.getByRole("button", { name: "Save now" })).toBeInTheDocument();

    // questions -> start (stepping back past index 0)
    act(() => {
      unwindBackLayer(ROUTES.ONE_GOALS);
    });
    if (screen.queryByRole("button", { name: "Save now" })) {
      act(() => {
        unwindBackLayer(ROUTES.ONE_GOALS);
      });
    }
    expect(screen.getByText("New goal")).toBeInTheDocument();

    // start -> closed
    act(() => {
      handled = unwindBackLayer(ROUTES.ONE_GOALS);
    });
    expect(handled).toBe(true);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("blocks Back navigation, Edit, and Target date edits while saveUncertain is true", () => {
    const onVerifyDraftStatus = vi.fn();
    render(
      <GoalsIntakeSheet
        open
        existingGoals={[]}
        saving={false}
        saveUncertain
        error="Couldn’t save this goal."
        onVerifyDraftStatus={onVerifyDraftStatus}
        onSave={vi.fn()}
        onClose={vi.fn()}
      />,
    );

    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Run a 10k" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Health/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    expect(screen.getByText("Review your goal")).toBeInTheDocument();

    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    expect(screen.getByLabelText("Target date (optional)")).toBeDisabled();

    let handled = false;
    act(() => {
      handled = unwindBackLayer(ROUTES.ONE_GOALS);
    });
    expect(handled).toBe(true);
    // Must stay on preview rather than stepping back to questions.
    expect(screen.getByText("Review your goal")).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(onVerifyDraftStatus).toHaveBeenCalledTimes(1);
  });

  it("personalizes finance goals from free-text amount and next month deadline and hides legacy bullet footer", async () => {
    const { extractPersonalizedConstraints, personalizeGoalStages, BUYING_GOAL_STAGES } =
      await import("@/lib/goals/goal-playbooks");

    const parsed = extractPersonalizedConstraints(
      "I need to save 10,000 rupees for my watch for the next month",
      new Date(2026, 11, 15),
    );
    expect(parsed.amountLabel).toBe("10,000 rupees");
    expect(parsed.suggestedTargetDate).toBe("2027-01-31");

    const tailored = personalizeGoalStages({
      title: "Save 10,000 rupees for my watch for the next month",
      baseStages: BUYING_GOAL_STAGES,
      targetDate: parsed.suggestedTargetDate,
    });
    expect(tailored[0]?.steps[0]?.title).toContain("10,000 rupees");
    expect(tailored[0]?.steps[0]?.title).toContain("2027-01-31");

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

  function renderIntake(title: string, props: Partial<Parameters<typeof GoalsIntakeSheet>[0]> = {}) {
    const onSave = vi.fn();
    const all = { open: true, existingGoals: [], saving: false, onSave, onClose: vi.fn(), ...props };
    const view = render(<GoalsIntakeSheet {...all} />);
    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), { target: { value: title } });
    return { onSave, rerender: (next: object) => view.rerender(<GoalsIntakeSheet {...all} {...next} />) };
  }

  // "Run a book club" once became a workout plan, and an unknown goal was refused as an empty plan.
  it.each(["Quit smoking", "CASA", "Run a book club", "Run a 5K in 6 weeks", "Buy an iPhone 16"])(
    "Just save it keeps %s as typed, and the real goal contract accepts it",
    (title) => {
      const { onSave } = renderIntake(title);
      fireEvent.click(screen.getByRole("button", { name: "Just save it" }));

      expect(onSave).toHaveBeenCalledTimes(1);
      const saved = onSave.mock.calls[0]![0];
      expect(saved).toEqual({
        title, outcome: title, category: null, targetDate: null, taskIds: [], steps: [],
        zoneId: null, kind: "goal", mode: "achieve", goalKind: "general", checkin: null,
      });
      expect(() => goalInput(saved)).not.toThrow();
      expect(goalInput(saved)).not.toHaveProperty("stages");
      expect(screen.queryByText("First step")).toBeNull();
      expect(screen.queryByText(/Plan stages/)).toBeNull();
    },
  );

  it("Just save it keeps a tapped zone and answer, still without a plan nobody reviewed", () => {
    const { onSave } = renderIntake("Run a book club");
    const zone = GOAL_ZONES.find((item) => item.id === "learning")!;
    fireEvent.click(screen.getByRole("button", { name: zone.label }));
    const answer = zone.questions[0]!.chips[0]!;
    fireEvent.click(screen.getByRole("button", { name: answer }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Just save it" }));

    const saved = onSave.mock.calls[0]![0];
    expect(saved).toMatchObject({ zoneId: "learning", category: zone.label, steps: [], taskIds: [] });
    expect(saved.outcome).toContain(answer);
    expect(saved).not.toHaveProperty("stages");
    expect(() => goalInput(saved)).not.toThrow();
  });

  it("a failed one-tap save goes Back to the start and retries the same goal", () => {
    const { onSave, rerender } = renderIntake("Quit smoking");
    fireEvent.click(screen.getByRole("button", { name: "Just save it" }));
    rerender({ saveUncertain: true, error: "Could not confirm the save." });
    rerender({ error: null });

    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));
    expect(onSave.mock.calls[1]![0]).toEqual(onSave.mock.calls[0]![0]);

    act(() => { expect(unwindBackLayer(ROUTES.ONE_GOALS)).toBe(true); });
    expect(screen.getByLabelText("What do you want to work toward?")).toHaveValue("Quit smoking");
  });

  it("Back from a guided preview returns to the question the owner left", () => {
    renderIntake("Learn Spanish");
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    const first = GOAL_ZONES.find((item) => item.id === "learning")!.questions[0]!.question;
    expect(screen.getByText(first)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));
    act(() => { expect(unwindBackLayer(ROUTES.ONE_GOALS)).toBe(true); });
    expect(screen.getByText(first)).toBeInTheDocument();
  });

  it("shows saving, a failed save and Check save status after Just save it", () => {
    const props = {
      open: true,
      existingGoals: [],
      onSave: vi.fn(),
      onClose: vi.fn(),
      onVerifyDraftStatus: vi.fn(),
    };
    const { rerender } = render(<GoalsIntakeSheet {...props} saving={false} />);
    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Run a 5K" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Just save it" }));

    rerender(<GoalsIntakeSheet {...props} saving />);
    expect(screen.getByText("Saving…")).toBeInTheDocument();
    rerender(<GoalsIntakeSheet {...props} saving={false} saveUncertain error="Could not confirm the save." />);
    expect(screen.getByRole("alert")).toHaveTextContent("Could not confirm the save.");
    fireEvent.click(screen.getByRole("button", { name: "Check save status" }));
    expect(props.onVerifyDraftStatus).toHaveBeenCalledTimes(1);
  });

  it("highlights first step in preview and keeps checkin null", () => {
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
      target: { value: "Learn Spanish" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));

    expect(screen.getByText("First step")).toBeInTheDocument();
    expect(screen.queryByRole("group", { name: "Check-in cadence" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    expect(onSave).toHaveBeenCalledTimes(1);
    expect(onSave.mock.calls[0]?.[0].checkin).toBeNull();
  });

  it.each([
    ["Buy flowers 5 times", null],
    ["Practice 2 hours 30 minutes", null],
    ["Pay drivers, then rest", null],
    ["Save Rs. 5,000 for a watch", "Rs. 5,000"],
    ["Save 10,000 rs, then buy a watch", "10,000 rs"],
    ["Save INR 2500.50", "INR 2500.50"],
    ["Save $500, then buy a watch", "$500"],
    ["Save 10k rupees", "10k rupees"],
  ])("reads an amount only where one is written: %s", async (text, amount) => {
    const { extractPersonalizedConstraints } = await import("@/lib/goals/goal-playbooks");
    expect(extractPersonalizedConstraints(text).amountLabel).toBe(amount);
  });

  it("keeps a cleared target date out of the saved goal and its steps", () => {
    const onSave = vi.fn();
    render(
      <GoalsIntakeSheet open existingGoals={[]} saving={false} onSave={onSave} onClose={vi.fn()} />,
    );
    fireEvent.change(screen.getByLabelText("What do you want to work toward?"), {
      target: { value: "Watch less TV next month" },
    });
    fireEvent.click(screen.getByRole("button", { name: /Mind & Wellbeing/i }));
    fireEvent.click(screen.getByRole("button", { name: "Save now" }));

    const date = screen.getByLabelText<HTMLInputElement>("Target date (optional)");
    const suggested = date.value;
    expect(suggested).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    expect(screen.getAllByText(new RegExp(`by ${suggested}`))).toHaveLength(2);

    fireEvent.change(date, { target: { value: "" } });
    expect(screen.queryAllByText(new RegExp(suggested))).toHaveLength(0);
    fireEvent.click(screen.getByRole("button", { name: "Save goal" }));

    const saved = onSave.mock.calls[0]?.[0];
    expect(saved.targetDate).toBeNull();
    expect(saved.steps.join(" ")).not.toContain(suggested);
  });

  it("shows existing saved goal entries read-only with no add button", () => {
    render(
      <GoalDetailExtensions
        goal={{
          ...BASE_GOAL,
          entries: [
            {
              id: "entry_1",
              at: "2026-12-23T10:00:00.000Z",
              kind: "progress",
              value: 5000,
              unit: "INR",
              note: "Set aside first savings installment",
            },
          ],
        }}
        tasksById={new Map()}
      />,
    );

    expect(screen.getByRole("region", { name: "Earlier entries" })).toBeInTheDocument();
    expect(screen.getByText(/Set aside first savings installment/)).toBeInTheDocument();
    expect(screen.getByText(/5000 INR/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /\+ Log entry/i })).toBeNull();
  });

  it("hides the entries section when a goal has no saved entries", () => {
    render(
      <GoalDetailExtensions
        goal={{ ...BASE_GOAL, entries: [] }}
        tasksById={new Map()}
      />,
    );

    expect(screen.queryByRole("region", { name: "Earlier entries" })).toBeNull();
    expect(screen.queryByText(/Log progress numbers/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /\+ Log entry/i })).toBeNull();
  });
});
