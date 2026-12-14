const repeatChoices = ["once", "daily", "weekdays", "weekly", "monthly"] as const;

export type PodScheduleProposal = {
  title: string;
  instruction: string;
  repeat: (typeof repeatChoices)[number];
  timezone: string;
  runAt: number | null;
  endsAt: number | null;
  goalTitle?: string;
};

export type PodScheduleControlOffer = {
  operation: "view" | "pause" | "resume" | "cancel";
  query: string;
  referToLast: boolean;
};

export type PodScheduleReview = PodScheduleProposal | PodScheduleControlOffer;

/** Creation has a live review on UAT. Managing an existing run remains Dev-only. */
export function canReviewPodSchedule(
  proposal: PodScheduleReview,
  environment: "development" | "uat" | null,
): boolean {
  return environment === "development" || (environment === "uat" && "instruction" in proposal);
}

export function readPodScheduleControl(value: unknown): PodScheduleControlOffer | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const { status, type, operation, query, refer_to_last: recent } = value as Record<string, unknown>;
  if (status !== "review_requested" || type !== "pod.schedule_control" ||
      (operation !== "view" && operation !== "pause" && operation !== "resume" && operation !== "cancel") ||
      typeof query !== "string" || query.length > 160 || /[\p{C}\p{Zl}\p{Zp}]/u.test(query) ||
      typeof recent !== "boolean" || (recent && query.trim())) return null;
  return { operation, query: query.trim(), referToLast: recent };
}

function readInstant(value: unknown): number | null {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\+00:00$/.test(value)) return null;
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString().replace(".000Z", "+00:00") === value
    ? time / 1000 : null;
}

export function readPodScheduleProposal(value: unknown): PodScheduleProposal | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const result = value as Record<string, unknown>;
  if (result.status !== "proposal_ready" || result.type !== "pod.scheduled_task") return null;
  const { title, instruction, timezone } = result;
  const repeat = repeatChoices.find(option => option === result.repeat);
  if (typeof title !== "string" || !title.trim() || title.length > 80 ||
      typeof instruction !== "string" || !instruction.trim() || instruction.length > 360 ||
      typeof timezone !== "string" || !timezone.trim() || timezone.length > 64 || !repeat) return null;
  const runAt = readInstant(result.run_at);
  const endsAt = readInstant(result.ends_at);
  if ((result.run_at != null && runAt === null) ||
      (result.ends_at != null && (endsAt === null || repeat === "once"))) return null;
  try {
    new Intl.DateTimeFormat(undefined, { timeZone: timezone });
  } catch {
    return null;
  }
  const goalTitle = result.goal_title;
  if (goalTitle !== undefined && (typeof goalTitle !== "string" || !goalTitle.trim() ||
      goalTitle.length > 240 || /[\p{C}\p{Zl}\p{Zp}]/u.test(goalTitle))) return null;
  return { title: title.trim(), instruction: instruction.trim(), timezone, repeat, runAt, endsAt,
    ...(goalTitle ? { goalTitle: goalTitle.trim() } : {}) };
}
