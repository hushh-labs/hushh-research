import type { AgentMessage } from "@/components/agent/workspace/agent-message-transforms";

type Surface = { dataModel?: Record<string, unknown> | null };
const SCHEDULES = ["calendar_schedule", "calendar_next_meeting"];
const isSchedule = (surface: Surface | undefined) => SCHEDULES.includes(String(surface?.dataModel?.surfaceKind));

function showsSchedule(message: AgentMessage): boolean {
  return [...(message.nativeSurfaces?.values() ?? [])].some(isSchedule) ||
    (message.structuredExperiences ?? []).some(({ experience }) =>
      experience.type === "one.a2ui_surface.v1" && isSchedule(experience.surface));
}

/** A schedule already in this chat was read before the change, so it says so instead of looking current. */
export function markOutdatedSchedules(messages: AgentMessage[]): AgentMessage[] {
  if (!messages.some(message => !message.calendarOutdated && showsSchedule(message))) return messages;
  return messages.map(message => message.calendarOutdated || !showsSchedule(message)
    ? message : { ...message, calendarOutdated: true });
}
