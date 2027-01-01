import { ApiService } from "@/lib/services/api-service";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { notifyCalendarChanged } from "./calendar-refresh";
import { canReplyToInvitation } from "./calendar-event-status";

export const labels = { accepted: "Accept", declined: "Decline", tentative: "Maybe" };
export type Decision = keyof typeof labels;
export type Scope = "series" | "following" | "instance";
export type Choice = { response: Decision; scope: Scope; note: string };
/** Historical Undo receipts may still report `needsAction`. New requests only send a Decision. */
export type Result = {
  status: Decision | "needsAction" | "unknown" | "failed" | "changed";
  attempt: number;
  scope: Scope;
  response: Decision | "needsAction";
  ref: string;
  /** The answer an Undo took back, or tried to. */
  undoes?: Decision;
  /** What a reply to more than one date did, as the server reports it. */
  dates?: unknown;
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
type Row = {
  ref: string;
  revision: string;
  proof: string;
  /** Explicit owner-selected decision (present ONLY for refs in `asked`). */
  decision?: Decision;
  /** Explicit owner-selected scope (present ONLY for refs in `asked`). */
  scope?: Scope;
  reason?: string;
  note?: string;
  /** Strictly advisory metadata from the server; never treated as an owner selection. */
  suggested_decision?: Decision;
  suggested_scope?: Scope;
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
const validScopes = new Set<Scope>(["instance", "following", "series"]);
const isScope = (value: unknown): value is Scope =>
  typeof value === "string" && validScopes.has(value as Scope);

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
        (row.scope === undefined || isScope(row.scope)) &&
        (row.suggested_decision === undefined || isDecision(row.suggested_decision)) &&
        (row.suggested_scope === undefined || isScope(row.suggested_scope)) &&
        (row.reason === undefined || (typeof row.reason === "string" && !row.reason.includes("@"))) &&
        (!row.decision ||
          (isDecision(row.decision) &&
            typeof row.reason === "string" &&
            !row.reason.includes("@"))),
    ) ||
    (review.asked !== undefined &&
      !(Array.isArray(review.asked) &&
        new Set(review.asked).size === review.asked.length &&
        review.asked.every((ref) => review.rows.some((row) => row.ref === ref && isDecision(row.decision)))))
  )
    return;
  const askedSet = new Set(review.asked ?? []);
  // A signed row alone conveys no choice: only rows explicitly named in `asked` may retain
  // an initial `decision`/`scope`. Any legacy unasked `decision` is demoted to advisory only.
  const rows: Row[] = review.rows.map((row) => {
    const base: Row = {
      ref: row.ref,
      revision: row.revision,
      proof: row.proof,
      ...(row.reason !== undefined ? { reason: row.reason } : {}),
    };
    if (askedSet.has(row.ref) && isDecision(row.decision)) {
      return {
        ...base,
        decision: row.decision,
        scope: row.scope ?? "instance",
        ...(row.note !== undefined ? { note: row.note } : {}),
        ...(row.suggested_decision ? { suggested_decision: row.suggested_decision } : {}),
        ...(row.suggested_scope ? { suggested_scope: row.suggested_scope } : {}),
      };
    }
    const advisoryDecision = row.suggested_decision ?? (isDecision(row.decision) ? row.decision : undefined);
    const advisoryScope = row.suggested_scope ?? (isScope(row.scope) ? row.scope : undefined);
    return {
      ...base,
      ...(advisoryDecision ? { suggested_decision: advisoryDecision } : {}),
      ...(advisoryScope ? { suggested_scope: advisoryScope } : {}),
    };
  });
  return {
    card: review.card,
    chat: review.chat,
    total: review.total,
    rows,
    ...(review.focus !== undefined ? { focus: review.focus } : {}),
    ...(review.asked !== undefined ? { asked: [...review.asked] } : {}),
  };
}

/** A new review signs the current revision, including the owner's current answer. */
export function canReviewInvitation(event: CalendarInvitation, row: Row): boolean {
  return (
    event.can_respond &&
    row.ref === event.review_ref &&
    row.revision === event.review_revision &&
    hex.test(row.proof) &&
    canReplyToInvitation(event.response_status, "accepted")
  );
}

export async function submitInvitations(ctx: ReviewSession, selected: Selection[]): Promise<Result[]> {
  if (!selected.length) throw new Error("Review changed");
  const seenRefs = new Set<string>();
  const items = selected.map(({ event, choice, attempt }) => {
    const row = ctx.review.rows.find((entry) => entry.ref === event.review_ref);
    if (
      !row ||
      seenRefs.has(row.ref) ||
      !canReviewInvitation(event, row) ||
      !isDecision(choice.response) ||
      !isScope(choice.scope) ||
      !canReplyToInvitation(event.response_status, choice.response) ||
      (choice.scope === "series" && !event.series_available) ||
      (choice.scope === "following" && !event.following_available)
    )
      throw new Error("Review changed");
    seenRefs.add(row.ref);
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

type Item = Omit<Row, "decision" | "reason" | "scope" | "note" | "suggested_decision" | "suggested_scope"> & {
  response: Decision;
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
          ["instance", "following", "series"].includes(r.scope) &&
          (r.response === "needsAction" ? isDecision(r.undoes) : isDecision(r.response)) &&
          (r.status === r.response || ["failed", "unknown", "changed"].includes(r.status)) &&
          Number.isInteger(r.attempt),
      ),
    )
  )
    throw new Error("Unconfirmed");
  notifyCalendarChanged(ctx.owner);
  return results;
}
