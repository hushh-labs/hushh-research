import { render } from "@testing-library/react";
import { expect, it } from "vitest";

import { ScheduledRunInformation } from "@/components/scheduled-tasks/scheduled-tasks-panel";
import { formatLocalScheduleDateTime, ONE_TASK_TEMPLATE, type ScheduledTask } from "@/lib/services/pod-scheduled-tasks";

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
