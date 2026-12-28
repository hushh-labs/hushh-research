import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";

import { GoalScheduledRuns } from "@/components/goals/goal-scheduled-runs";
import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { formatLocalScheduleDateTime, ONE_TASK_TEMPLATE, PodScheduledTasksClient, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

it("renders a restored reminder at 10 AM Kolkata without changing the stored UTC instant", () => {
  const instant = Date.parse("2026-12-17T04:30:00Z") / 1000;
  const task: ScheduledTask = {
    id: "morning-reminder", title: "Morning reminder", capability: ONE_TASK_TEMPLATE,
    revision: 1, state: "scheduled", repeat: "once", timezone: "Asia/Kolkata",
    next_run_at: instant, authorization_expires_at: instant + 1800, last_run: null,
  };
  const { container } = render(<ScheduledRunInformation task={task} />);
  const expected = formatLocalScheduleDateTime(instant, task.timezone);
  expect(expected).not.toBe(formatLocalScheduleDateTime(instant, "UTC"));
  expect(container.textContent).toContain(`Next run: ${expected}`);
  expect(task.next_run_at).toBe(instant);
});

it("sends the owner from a goal to the schedule that needs their approval", () => {
  const id = `schedule_${"a".repeat(32)}`;
  const task: ScheduledTask = {
    id, title: "Weekly goal check", capability: ONE_TASK_TEMPLATE, revision: 3,
    state: "needs_review", approval_needed: true, repeat: "once", timezone: "UTC",
    next_run_at: 1_700_000_000, authorization_expires_at: 4_000_000_000, last_run: null,
  };
  const client = new PodScheduledTasksClient("owner");
  const { rerender } = render(<GoalScheduledRuns client={client} tasks={[task]} />);
  expect(screen.getByRole("status")).toHaveTextContent("Needs your approval again");
  // A one-time run whose time has passed starts soon after the tap, so say so first.
  expect(screen.getByText(/It runs about a minute after you approve/)).toBeVisible();
  // An older agent does not name the model, so nothing is claimed about it.
  expect(screen.queryByText(/Runs with/)).not.toBeInTheDocument();
  rerender(<GoalScheduledRuns client={client} tasks={[{ ...task, approval_model: "Gemini Helium" }]} />);
  expect(screen.getByText("Runs with Gemini Helium")).toBeVisible();
  expect(screen.getByRole("link", { name: "Review in Tasks" }))
    .toHaveAttribute("href", `/one/tasks?scheduled=${id}`);
  rerender(<GoalScheduledRuns client={client} tasks={[{ ...task, approval_needed: undefined, approval_model: "Gemini Helium" }]} />);
  expect(screen.queryByText(/Runs with/)).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Review in Tasks" })).not.toBeInTheDocument();
});
