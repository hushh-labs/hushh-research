import { ApiService } from "@/lib/services/api-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { markCalendarWrite } from "@/lib/services/google-calendar-transport";
import { invalidateInvitationSnapshots } from "./calendar-invitations-resource";

export const labels = { accepted: "Accept", declined: "Decline", tentative: "Maybe" };
export type Decision = keyof typeof labels;
export type Scope = "series" | "instance";
export type Choice = { response: Decision; scope: Scope; note: string };
export type Result = {
  status: Decision | "unknown" | "failed" | "changed";
  attempt: number;
  scope: Scope;
  response: Decision;
  ref: string;
};
type Row = {
  ref: string;
  revision: string;
  proof: string;
  decision?: Decision;
  scope?: Scope;
  reason?: string;
  note?: string;
};
/** `asked` names the invitations the owner decided in words. The card shows only those. */
export type Review = { card: string; chat: string; rows: Row[]; total: number; focus?: string; asked?: string[] };
export type ReviewSession = {
  owner: string;
  custody?: "shared" | "private";
  getIdToken?: () => Promise<string>;
  account: string;
  zone: string;
  start: string;
  end: string;
  review: Review;
  current: () => boolean;
};
export type Selection = { event: CalendarInvitation; choice: Choice; attempt: number };
const hex = /^[a-f0-9]{64}$/;
export function readReview(value: unknown, chat?: string): Review | undefined {
  const review = value as Review;
  if (
    !chat ||
    review?.chat !== chat ||
    !/^\d{10}\.[a-f0-9]{24}$/.test(review.card) ||
    !Array.isArray(review.rows) ||
    !review.rows.length ||
    review.rows.length > 50 ||
    new Set(review.rows.map((r) => r?.ref)).size !== review.rows.length ||
    !review.rows.every(
      (row) =>
        row &&
        hex.test(row.ref) &&
        hex.test(row.proof) &&
        hex.test(row.revision) &&
        (row.note === undefined || (typeof row.note === "string" && row.note.length <= 500)) &&
        (!row.decision ||
          (Object.hasOwn(labels, row.decision) &&
            typeof row.reason === "string" &&
            !row.reason.includes("@"))),
    ) ||
    (review.asked !== undefined &&
      !(Array.isArray(review.asked) &&
        review.asked.every((ref) => review.rows.some((row) => row.ref === ref && row.decision))))
  )
    return;
  return review;
}

export async function submitInvitations(ctx: ReviewSession, selected: Selection[]): Promise<Result[]> {
  const items = selected.map(({ event, choice, attempt }) => {
    const row = ctx.review.rows.find((entry) => entry.ref === event.review_ref);
    if (
      !row ||
      row.revision !== event.review_revision ||
      !event.can_respond ||
      event.response_status !== "needsAction" ||
      (choice.scope === "series" && !event.series_available)
    )
      throw new Error("Review changed");
    return {
      ref: row.ref,
      revision: row.revision,
      proof: row.proof,
      ...choice,
      attempt,
      acknowledge_conflicts:
        choice.response === "accepted" && Boolean(event.conflict_summary && event.conflicts.length),
    };
  });
  if (!items.length || !ctx.current()) throw new Error("Review closed");
  const token = ctx.custody === "shared" ? await ctx.getIdToken?.() : undefined;
  if (!ctx.current() || (ctx.custody === "shared" && !token)) throw new Error("Review closed");
  const init: RequestInit = {
    method: "POST",
    cache: "no-store",
    headers: { "Content-Type": "application/json", ...(token ? { Authorization: "Bearer " + token } : {}) },
    body: JSON.stringify({
      account_id: ctx.account,
      time_zone: ctx.zone,
      start_at: ctx.start,
      end_at: ctx.end,
      chat: ctx.review.chat,
      card: ctx.review.card,
      items,
    }),
  };
  const response =
    ctx.custody === "shared"
      ? await ApiService.apiFetch("/api/one/calendar/attendance/rsvp/batch", {
          ...init,
          isEffectCurrent: ctx.current,
        })
      : await ApiService.ownerPodRequest(
          "actions/calendar/invitation-batch",
          init,
          false,
          undefined,
          undefined,
          ctx.current,
        );
  if (!ctx.current()) throw new Error("Review closed");
  if (!response.ok) throw new Error(response.status === 429 ? "Limited" : "Unconfirmed");
  const { results } = (await response.json()) as { results: Result[] };
  if (
    !Array.isArray(results) ||
    results.length !== items.length ||
    !items.every((item) =>
      results.some(
        (r) =>
          r.ref === item.ref &&
          ["failed", "unknown", "changed", "accepted", "declined", "tentative"].includes(r.status) &&
          (r.scope === "instance" || r.scope === "series") &&
          Object.hasOwn(labels, r.response) &&
          (r.status === r.response || ["failed", "unknown", "changed"].includes(r.status)) &&
          Number.isInteger(r.attempt),
      ),
    )
  )
    throw new Error("Unconfirmed");
  invalidateInvitationSnapshots(ctx.owner);
  markCalendarWrite();
  return results;
}
