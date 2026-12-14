import { ROUTES } from "@/lib/navigation/routes";

export function isScheduledTaskId(id: unknown): id is string {
  return typeof id === "string" && /^schedule_[a-f0-9]{32}$/.test(id);
}

export function isScheduleOccurrenceId(id: unknown): id is string {
  return typeof id === "string" && /^[a-f0-9]{32}$/.test(id);
}

export function scheduledTaskHref(taskId?: string, occurrenceId?: string): string {
  const query = new URLSearchParams({ scheduled: isScheduledTaskId(taskId) ? taskId : "1" });
  if (isScheduledTaskId(taskId) && isScheduleOccurrenceId(occurrenceId))
    query.set("occurrence", occurrenceId);
  return `${ROUTES.ONE_TASKS}?${query}`;
}

export function scheduledRunNotificationTarget(data?: Record<string, unknown>): string | null {
  return data?.type === "scheduled_run_update" && isScheduledTaskId(data.schedule_id) &&
    isScheduleOccurrenceId(data.occurrence_id)
    ? scheduledTaskHref(data.schedule_id, data.occurrence_id)
    : null;
}
