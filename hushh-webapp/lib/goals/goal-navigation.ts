import { ROUTES } from "@/lib/navigation/routes";

export function readGoalLinkId(value: string | null | undefined): string | null {
  return value && /^[a-zA-Z0-9_-]{1,240}$/.test(value) ? value : null;
}

export function goalHref(goalId: string | null | undefined): string {
  const id = readGoalLinkId(goalId);
  return id ? `${ROUTES.ONE_GOALS}?goal=${id}` : ROUTES.ONE_GOALS;
}

export function goalTasksHref(goalId?: string): string {
  const id = readGoalLinkId(goalId);
  return `${ROUTES.ONE_TASKS}?from=goals${id ? `&goal=${id}` : ""}`;
}
