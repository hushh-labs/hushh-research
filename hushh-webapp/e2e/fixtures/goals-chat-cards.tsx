import { createRoot } from "react-dom/client";
import { ChatGoalDraft } from "@/components/goals/chat-goal-plan-card";
import { ChatSavedGoalsCard } from "@/components/goals/chat-saved-goals-card";
import { publishValidatedAuthSessionOwner } from "@/lib/auth/session-owner";
import type { Goal } from "@/lib/goals/goal-model";
import { GoalsPkmService } from "@/lib/services/goals-pkm-service";
import type { TodoItem } from "@/lib/todos/todo-list-model";

// The real cards and services, with one invented saved workspace instead of a vault read.
const task = (id: string, title: string, status: "pending" | "done", date: string | null = null): TodoItem => ({
  id, title, notes: "", date, status, revision: 1,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z", completedAt: null,
});

const goal: Goal = {
  id: "goal-1", title: "Save for a watch", outcome: "Set aside 10,000 rupees by the end of January.",
  category: "Money & Finance", targetDate: "2099-01-31", status: "active", taskIds: ["t1", "t2", "t3"], revision: 1,
  createdAt: "2026-12-01T00:00:00Z", updatedAt: "2026-12-01T00:00:00Z",
};
const tasks = [
  task("t1", "Open a separate savings account", "done"),
  task("t2", "Set aside 2,500 rupees weekly", "pending", "2026-01-02"),
  task("t3", "Compare prices at three shops", "pending"),
];
const other: Goal = { ...goal, id: "goal-2", title: "Run a 5K", taskIds: [] };
publishValidatedAuthSessionOwner("owner");
GoalsPkmService.loadWorkspace = async () => ({ goals: [goal, other], tasks });

const credentials = { userId: "owner", vaultKey: "fixture", vaultOwnerToken: "fixture" };
const controls = {
  selection: "", disabled: false, choose: () => undefined, onAnswer: () => undefined,
  save: () => undefined, edit: () => undefined, error: "Couldn’t confirm the save.",
};
const draft = {
  title: "Save for a watch", outcome: "Set aside 10,000 rupees by the end of January.",
  category: "Money & Finance", targetDate: "2099-01-31", taskIds: [],
};

createRoot(document.getElementById("root")!).render(
  <main className="mx-auto max-w-2xl bg-background px-4 py-6 text-foreground">
    <ChatGoalDraft plan={{ ...draft, steps: ["Set aside 2,500 rupees weekly", "Compare prices"] }} controls={controls} />
    <ChatGoalDraft plan={{ ...draft, stages: [{ name: "Start", timing: "Week 1", steps: [
      { title: "Pick the right model", owner: "user" }, { title: "Compare prices", owner: "one" },
    ] }] }} />
    <ChatGoalDraft controls={controls} plan={{ ...draft, approaches: [
      { label: "Steady", tradeoff: "Slower, with room for other costs.", steps: ["Save weekly"] },
      { label: "Fast", tradeoff: "Done sooner, with a tighter month.", steps: ["Save daily"] },
    ] }} />
    <ChatSavedGoalsCard active busy={false} credentials={credentials} onEditorOpenChange={() => undefined}
      offer={{ target: "goal", intent: "view", query: "Save for a watch" }} />
    <ChatSavedGoalsCard active busy={false} credentials={credentials} onEditorOpenChange={() => undefined}
      offer={{ target: "goal", intent: "view", query: "" }} />
  </main>,
);
