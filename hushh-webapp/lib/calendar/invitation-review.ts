import { ApiService } from "@/lib/services/api-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { markCalendarWrite } from "@/lib/services/google-calendar-transport";
import { invalidateInvitationSnapshots } from "./calendar-invitations-resource";

export const labels = { accepted: "Accept", declined: "Decline", tentative: "Maybe" };
export type Decision = keyof typeof labels;
export type Scope = "series" | "instance";
export type Choice = { response: Decision; scope: Scope; note: string };
/** `needsAction` is an invitation without an answer. As a response it is an Undo. */
export type Result = {
  status: Decision | "needsAction" | "unknown" | "failed" | "changed";
  attempt: number;
  scope: Scope;
  response: Decision | "needsAction";
  ref: string;
  /** The answer an Undo took back, or tried to. */
  undoes?: Decision;
  /** When Undo ends, in seconds. Absent from an older agent, which cannot undo a reply. */
  undo_until?: number;
};
const isDecision = (value: unknown): value is Decision =>
  typeof value === "string" && Object.hasOwn(labels, value);
/** The answer the calendar holds for this row, or null when it holds none or nobody can say. */
export function answerOf(result?: Result): Decision | null {
  if (!result) return null;
  if (isDecision(result.status)) return result.status;
  // An Undo that was refused left the answer where it was.
  return result.status === "failed" && result.undoes ? result.undoes : null;
}
export const canUndo = (result?: Result) =>
  Boolean(answerOf(result) && result?.undo_until && result.undo_until * 1000 > Date.now());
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
  return send(ctx, items);
}

/** Takes one reply back. The invitation waits for an answer again, as it did before the card. */
export async function undoReply(ctx: ReviewSession, result: Result): Promise<Result> {
  const row = ctx.review.rows.find((entry) => entry.ref === result.ref);
  if (!row || !canUndo(result)) throw new Error("Over");
  const [undone] = await send(ctx, [
    {
      ref: row.ref,
      revision: row.revision,
      proof: row.proof,
      response: "needsAction",
      scope: result.scope,
      note: "",
      attempt: result.attempt + 1,
      acknowledge_conflicts: false,
    },
  ]);
  return undone!;
}

type Item = Omit<Row, "decision" | "reason" | "scope" | "note"> & {
  response: Result["response"];
  scope: Scope;
  note: string;
  attempt: number;
  acknowledge_conflicts: boolean;
};

async function send(ctx: ReviewSession, items: Item[]): Promise<Result[]> {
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
  // These answers are given before anything is sent to Google.
  if ([403, 409, 422].includes(response.status) && items.every((item) => item.response === "needsAction"))
    throw new Error("Over");
  if (!response.ok) throw new Error(response.status === 429 ? "Limited" : "Unconfirmed");
  const { results } = (await response.json()) as { results: Result[] };
  if (
    !Array.isArray(results) ||
    results.length !== items.length ||
    !items.every((item) =>
      results.some(
        (r) =>
          r.ref === item.ref &&
          ["failed", "unknown", "changed", "needsAction", ...Object.keys(labels)].includes(r.status) &&
          (r.scope === "instance" || r.scope === "series") &&
          (r.response === "needsAction" ? isDecision(r.undoes) : isDecision(r.response)) &&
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
