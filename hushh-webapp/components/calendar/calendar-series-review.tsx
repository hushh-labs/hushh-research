"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { usePathname } from "next/navigation";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { useBackLayer } from "@/lib/navigation/back-layers";
import { normalizeStaticExportPathname } from "@/lib/navigation/routes";
import {
  answerOf,
  canReviewInvitation,
  labels,
  submitInvitations,
  type Decision,
  type ReviewSession,
  type Result,
  type Scope,
  type Selection,
} from "@/lib/calendar/invitation-review";
import { canReplyToInvitation } from "@/lib/calendar/calendar-event-status";
import { readInvitationOpenings } from "@/lib/calendar/calendar-invitation-reads";
import { repeatLabel, SCOPES, seriesOutcome, seriesRefusal } from "@/lib/calendar/invitation-series";
import {
  draftEmail,
  sendEmailReply,
  type EmailPlan,
  type ReplyContext,
} from "@/lib/calendar/calendar-invitation-replies";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import { CalendarInvitationDetail, invitationPersonName } from "./calendar-invitation-detail";
import { calendarDate } from "./calendar-schedule-presentation";
import presentationStyles from "./calendar-presentation.module.css";
import { SCOPE_HINTS } from "./calendar-series-scope";
import styles from "./calendar-series-review.module.css";

const past = { accepted: "Accepted", declined: "Declined", tentative: "Tentative" };
const scopes = Object.fromEntries(SCOPES.map((scope) => [scope.value, scope.label])) as Record<Scope, string>;
/** How many dates a longer reply reached, and up to when. */
const outcomeOf = (answer: Decision, dates: unknown, zone: string) => {
  const said = seriesOutcome(answer, dates, zone);
  return said ? ` · ${said.text}` : "";
};
// Read-only outcomes from cards that previously supported Undo.
const undoOutcome: Partial<Record<Result["status"], string>> = {
  needsAction: "Undone. This invitation is waiting for your reply again.",
  failed: "Google Calendar didn’t take the Undo. Your reply still stands.",
  changed: "This invitation changed after that, so nothing was undone.",
  unknown: "Google Calendar didn’t confirm the Undo. Check Calendar before trying again.",
};
type Props = {
  session: ReviewSession;
  events: CalendarInvitation[];
  complete: boolean;
  accountEmail?: string | null;
  getIdToken: () => Promise<string>;
  onBusyChange: (value: boolean) => void;
  receipts?: Result[];
};
function guestLine(event: CalendarInvitation) {
  const guests = event.attendees || [];
  const states = (["accepted", "declined", "needsAction", "tentative"] as const).flatMap((state) => {
    const group = guests.filter((g) => !g.self && g.response_status === state);
    if (!group.length) return [];
    const guest = group[0]!;
    return [
      invitationPersonName(undefined, guest.display_name, guest.email) +
        (group.length > 1 ? " +" + (group.length - 1) : "") +
        " " +
        (state === "needsAction" ? "no reply" : state),
    ];
  });
  return [event.attendee_count ? event.attendee_count + " invited" : "", ...states]
    .filter(Boolean)
    .join(" · ");
}
export function CalendarSeriesReview(props: Props) {
  // Keep edits and completed replies attached to the card that signed them.
  return <SignedReview key={props.session.review.card} {...props} />;
}

function SignedReview({
  session,
  events,
  complete,
  accountEmail,
  getIdToken,
  onBusyChange,
  receipts = [],
}: Props) {
  const { review, zone } = session;
  const [localResults, setResults] = useState<Record<string, Result>>({});
  const results: Record<string, Result> = {
    ...Object.fromEntries(receipts.map((r) => [r.ref, r])),
    ...localResults,
  };
  for (const receipt of receipts) {
    const known = results[receipt.ref];
    // A saved outcome settles an open one, but an older copy never brings back an undone reply.
    if ((Object.hasOwn(past, receipt.status) || receipt.status === "needsAction") &&
        receipt.attempt >= (known?.attempt ?? 0)) results[receipt.ref] = receipt;
  }
  type RowDraft = { response?: Decision | null; scope?: Scope; note?: string };
  const [drafts, setDrafts] = useState<Record<string, RowDraft>>({});
  const [focus, setFocus] = useState(review.focus);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const locked = useRef(false);
  const live = useRef(true);
  useEffect(() => {
    live.current = true;
    return () => {
      live.current = false;
    };
  }, []);
  const current = () => live.current && session.current();
  const close = useCallback(() => {
    if (!locked.current) setFocus(undefined);
    return true;
  }, []);
  useBackLayer(normalizeStaticExportPathname(usePathname() ?? "/"), focus ? 1 : 0, close);
  const [initial] = useState(() => new Map(events.map((event) => [event.review_ref, event])));
  const askedSet = new Set(review.asked ?? []);
  const asked = review.asked?.length ? review.rows.filter((row) => askedSet.has(row.ref)) : undefined;
  const listed = asked ?? (review.focus ? review.rows.filter((row) => row.ref === review.focus) : review.rows);
  const rows = listed.flatMap((row) => {
    const resolved = results[row.ref];
    const answer = answerOf(resolved);
    const settled = Boolean(answer || resolved?.undoes || resolved?.response === "needsAction");
    const event =
      settled
        ? initial.get(row.ref)
        : events.find((e) => e.review_ref === row.ref);
    if (!event) return [];
    const result = resolved;
    // Nothing was saved for all events, so the dates that are still open come next.
    const refusal = result?.status === "failed" ? seriesRefusal(result.dates) : null;
    const isAskedRow = askedSet.has(row.ref) && Boolean(row.decision);
    const draft = drafts[row.ref];
    const selectedResponse: Decision | undefined =
      draft && "response" in draft
        ? (draft.response ?? undefined)
        : isAskedRow
          ? row.decision
          : undefined;
    // Never default a recurring invitation to whole-series: default to "instance" unless
    // explicitly bound in `asked` or explicitly tapped by the owner.
    const requestedScope: Scope | undefined = draft?.scope ?? (isAskedRow ? row.scope : undefined);
    const baseScope: Scope =
      requestedScope === "series" && event.series_available
        ? "series"
        : requestedScope === "following" && event.following_available
          ? "following"
          : "instance";
    const scope: Scope =
      refusal && baseScope === "series"
        ? event.following_available && refusal.includes("following")
          ? "following"
          : "instance"
        : baseScope;
    const note = draft?.note ?? (isAskedRow ? (row.note ?? "") : "");
    if (!settled && event.review_revision !== row.revision && result?.status !== "unknown") return [];
    const canAct = !settled && canReviewInvitation(event, row) && (!result || result.status === "failed");
    const chosen = Boolean(
      selectedResponse && canReplyToInvitation(event.response_status, selectedResponse),
    );
    const status = answer ?? "needsAction";
    const shown: CalendarInvitation = settled
      ? {
          ...event,
          response_status: status,
          attendees: event.attendees?.map((g) => (g.self ? { ...g, response_status: status } : g)),
        }
      : event;
    const advisoryDecision = row.suggested_decision ?? (!isAskedRow ? row.decision : undefined);
    const advisoryScope = row.suggested_scope ?? (!isAskedRow ? row.scope : undefined);
    return [
      {
        ...row,
        event,
        selectedResponse,
        scope,
        note,
        advisoryDecision,
        advisoryScope,
        refusal,
        chosen,
        result,
        shown,
        settled,
        answer,
        canAct,
        attempt: result ? result.attempt + 1 : 0,
      },
    ];
  });
  const selected = rows.find((row) => row.ref === focus);
  const hintId = useId();
  const hint = selected?.event.recurring_event_id ? SCOPE_HINTS[selected.scope] : "";
  const pending = rows.filter((row) => !row.settled);
  const confirmedSubset = pending.filter(
    (r) =>
      r.canAct &&
      !r.result &&
      r.chosen &&
      r.selectedResponse !== undefined &&
      (complete || r.selectedResponse !== "accepted"),
  );
  const batch =
    confirmedSubset.length > 1 ||
    (Boolean(asked?.length) &&
      confirmedSubset.length === asked!.length &&
      confirmedSubset.length > 0);
  const updateDraft = (ref: string, patch: Partial<RowDraft>) =>
    setDrafts((prev) => ({ ...prev, [ref]: { ...prev[ref], ...patch } }));
  function remember(updates: Result[]) {
    setResults((prev) => ({ ...prev, ...Object.fromEntries(updates.map((r) => [r.ref, r])) }));
    setFocus(undefined);
  }
  async function act(items: Selection[]) {
    if (locked.current || !current()) return;
    locked.current = true;
    setBusy(true);
    onBusyChange(true);
    setError("");
    try {
      const updates = await submitInvitations({ ...session, current }, items);
      if (current()) remember(updates);
    } catch (reason) {
      if (current()) {
        if (reason instanceof Error && reason.message === "Limited")
          setError("Too many replies. Try again in a minute.");
        else
          remember(
            items.map((i) => ({
              ref: i.event.review_ref!,
              scope: i.choice.scope,
              response: i.choice.response,
              status: "unknown",
              attempt: i.attempt,
            })),
          );
      }
    } finally {
      locked.current = false;
      if (live.current) {
        setBusy(false);
        onBusyChange(false);
      }
    }
  }
  const apply = (r: (typeof rows)[number], response: Decision) =>
    void act([{ event: r.event, choice: { response, scope: r.scope, note: r.note }, attempt: r.attempt }]);
  const buttons = (r: (typeof rows)[number]) => (
    <div className={styles.pair}>
      {(["accepted", "declined"] as const).map((d) => (
        <Button
          key={d}
          variant="outline"
          disabled={busy || (!complete && d === "accepted")}
          onClick={() => apply(r, d)}
        >
          {labels[d]}
        </Button>
      ))}
    </div>
  );
  const settled = rows.filter((r) => r.answer);
  return (
    <section className={styles.review} aria-label="Review invitations">
      {error && <p role="alert">{error}</p>}
      {rows.length !== listed.length && (
        <p role="status">Calendar changed. Refresh this review before replying to missing invitations.</p>
      )}
      {!complete && <p role="status">Some calendars could not be checked. Acceptance is paused.</p>}
      {settled.length > 0 && (
        <div role="status" className={styles.receipt}>
          <strong>
            {settled.length} {settled.length === 1 ? "reply" : "replies"} confirmed
          </strong>
          {settled.map((r) => (
            <p key={r.ref}>
              {past[r.answer!]} · {r.event.title} · {scopes[r.result!.scope]}
              {outcomeOf(r.answer!, r.result!.dates, zone)}
            </p>
          ))}
        </div>
      )}
      {pending.some((r) => r.canAct) && (
        <p className={styles.info}>
          {!busy && rows.every((r) => !r.result && r.event.response_status === "needsAction") && <strong>Nothing RSVPed yet. </strong>}
          Tap a title to adjust your reply. Google will tell the organiser and may email other guests.
          Any note goes with your reply.
        </p>
      )}
      {rows.map((r) => (
        <article key={r.ref} className={styles.card} aria-label={r.event.title}>
          <button
            type="button"
            className={styles.open}
            disabled={busy}
            aria-label={"Open invitation: " + r.event.title}
            onClick={() => setFocus(r.ref)}
          >
            <span className={styles.line}>
              <strong>{r.event.title}</strong>
              <span aria-hidden>›</span>
            </span>
            <span>{[repeatLabel(r.event.recurrence_summary), r.event.next_time].filter(Boolean).join(" · ")}</span>
            <span>
              Organised by{" "}
              {invitationPersonName(undefined, r.event.organizer?.displayName, r.event.organizer?.email) ||
                "Calendar host"}
            </span>
            <span>{guestLine(r.shown)}</span>
            <span className={r.event.daily_block || r.event.conflicts.length ? styles.clash : styles.info}>
              {r.event.conflict_summary}
            </span>
            {r.answer ? (
              <strong>
                {past[r.answer]} · {scopes[r.result!.scope]}
              </strong>
            ) : (
              r.canAct && (
                <>
                  <span
                    className={
                      r.chosen && r.selectedResponse
                        ? styles.advice
                        : `${styles.suggested} text-foreground`
                    }
                  >
                    {r.chosen && r.selectedResponse
                      ? `${labels[r.selectedResponse]} · ${scopes[r.scope]}`
                      : r.advisoryDecision
                        ? `Suggested: ${labels[r.advisoryDecision]}${r.advisoryScope ? ` · ${scopes[r.advisoryScope]}` : ""}`
                        : scopes[r.scope]}
                  </span>
                  {r.reason && (!r.chosen || r.selectedResponse === (r.advisoryDecision ?? r.decision)) && (
                    <span>{r.reason}</span>
                  )}
                  {r.note && <span>Note included</span>}
                </>
              )
            )}
          </button>
          {r.result?.undoes && undoOutcome[r.result.status] && (
            <p role={r.result.status === "needsAction" ? "status" : "alert"}>{undoOutcome[r.result.status]}</p>
          )}
          {r.refusal && <p role="alert">{r.refusal}</p>}
          {r.canAct && (r.refusal || r.result?.status !== "failed") && buttons(r)}
          {r.canAct && !r.refusal && r.result?.status === "failed" && r.result.response !== "needsAction" &&
            canReplyToInvitation(r.event.response_status, r.result.response) && (
            <Button
              disabled={busy || (!complete && r.result.response === "accepted")}
              variant="outline"
              onClick={() =>
                void act([
                  {
                    event: r.event,
                    choice: { scope: r.result!.scope, response: r.result!.response as Decision, note: r.note },
                    attempt: r.attempt,
                  },
                ])
              }
            >
              Retry {labels[r.result.response].toLowerCase()} · {scopes[r.result.scope]}
            </Button>
          )}
          {r.result?.status === "unknown" && !r.result.undoes && (
            <p role="alert">Reply unconfirmed. Check Calendar before trying again.</p>
          )}
          {!r.canAct && !r.settled && r.result?.status !== "unknown" && (
            <p>Invitation changed or unavailable. Review it again.</p>
          )}
        </article>
      ))}
      {batch && (
        <div data-latest-response-controls="true" className={styles.batch}>
          <p>
            {confirmedSubset
              .map(
                (r) =>
                  labels[r.selectedResponse!] +
                  " " +
                  r.event.title +
                  " (" +
                  scopes[r.scope].toLowerCase() +
                  ")",
              )
              .join(" · ")}
          </p>
          <Button
            disabled={busy}
            onClick={() =>
              void act(
                confirmedSubset.map((r) => ({
                  event: r.event,
                  choice: { response: r.selectedResponse!, scope: r.scope, note: r.note },
                  attempt: r.attempt,
                })),
              )
            }
          >
            Apply {confirmedSubset.length} {confirmedSubset.length === 1 ? "reply" : "replies"}
          </Button>
        </div>
      )}
      <Dialog
        modal
        open={!!selected}
        onOpenChange={(open) => {
          if (!open) close();
        }}
      >
        <DialogContent
          className={`${styles.dialog} ${presentationStyles.layer}`}
          srDescription="Check the guests and time, then choose your reply."
        >
          <DialogTitle>Invitation details</DialogTitle>
          {selected && (
            <>
              <CalendarInvitationDetail
                event={selected.shown}
                zone={zone}
                accountEmail={accountEmail || undefined}
              />
              {selected.canAct && (
                <>
                  {selected.event.recurring_event_id && (
                    <fieldset className={styles.pair} aria-describedby={hint ? hintId : undefined}>
                      <legend>Reply to</legend>
                      {SCOPES.map((option) => option.value)
                        .filter((scope) => scope !== "following" || selected.event.following_available)
                        .map((scope) => (
                        <Button
                          disabled={busy || (scope === "series" && (!selected.event.series_available || Boolean(selected.refusal)))}
                          key={scope}
                          variant="outline"
                          aria-pressed={selected.scope === scope}
                          onClick={() => updateDraft(selected.ref, { scope })}
                        >
                          {scopes[scope]}
                        </Button>
                      ))}
                    </fieldset>
                  )}
                  {hint && <p id={hintId} className={styles.info}>{hint}</p>}
                  <label>
                    Note to organiser (optional)
                    <input
                      className={styles.input}
                      disabled={busy}
                      maxLength={500}
                      value={selected.note}
                      onChange={(e) => updateDraft(selected.ref, { note: e.target.value })}
                    />
                  </label>
                  {pending.length > 1 && (
                    <fieldset className={styles.pair}>
                      <legend>Change batch choice</legend>
                      {(["accepted", "declined", "tentative"] as const)
                        .filter((response) => canReplyToInvitation(selected.event.response_status, response))
                        .map((response) => (
                          <Button
                            disabled={busy}
                            key={response}
                            variant="outline"
                            aria-pressed={selected.selectedResponse === response}
                            onClick={() =>
                              updateDraft(selected.ref, {
                                response: selected.selectedResponse === response ? null : response,
                              })
                            }
                          >
                            {labels[response]}
                          </Button>
                        ))}
                    </fieldset>
                  )}
                  <p className={styles.info}>
                    Reply now · {scopes[selected.scope]} · The organiser receives your reply and any note.
                  </p>
                  {buttons(selected)}
                  {selected.event.response_status === "needsAction" && (
                    <>
                      <Button variant="ghost" disabled={busy} onClick={() => apply(selected, "tentative")}>
                        Tentative
                      </Button>
                      <Offer
                        key={selected.ref}
                        context={{
                          event: selected.event,
                          accountId: session.account,
                          custody: session.custody ?? "private",
                          startAt: session.start,
                          endAt: session.end,
                          zone,
                          getIdToken,
                          expectedAccountEmail: accountEmail,
                          isEffectCurrent: current,
                        }}
                        disabled={busy}
                        note={selected.note}
                        onBusy={(v) => {
                          locked.current = v;
                          setBusy(v);
                          onBusyChange(v);
                        }}
                        onDone={() =>
                          remember([
                            {
                              ref: selected.ref,
                              status: "declined",
                              scope: "instance",
                              response: "declined",
                              attempt: 0,
                            },
                          ])
                        }
                      />
                    </>
                  )}
                </>
              )}
            </>
          )}
        </DialogContent>
      </Dialog>
    </section>
  );
}

function Offer({
  context,
  note,
  disabled,
  onBusy,
  onDone,
}: {
  context: ReplyContext;
  note: string;
  disabled: boolean;
  onBusy: (value: boolean) => void;
  onDone: () => void;
}) {
  const [plan, setPlan] = useState<EmailPlan>();
  const [message, setMessage] = useState("");
  const [body, setBody] = useState("");
  const sending = useRef(false);
  const date = calendarDate(Date.parse(context.event.start?.dateTime || context.startAt), context.zone);
  const [day, setDay] = useState(date);
  async function run(send: boolean) {
    if (disabled || sending.current || !context.isEffectCurrent?.()) return;
    sending.current = true;
    onBusy(true);
    setMessage("");
    try {
      if (send && plan) {
        const result = await sendEmailReply(context, plan, body);
        if (result.calendar === "declined" && result.email === "sent") {
          onDone();
          return;
        }
        setPlan(undefined);
        setMessage("Check Calendar and Mail before retrying. Both outcomes could not be confirmed.");
      } else {
        const read = await readInvitationOpenings({
          ...context,
          timeZone: context.zone,
          date: day,
          firebaseIdToken: await context.getIdToken(),
        });
        const opening = read.openings[0];
        if (!opening || !read.complete) {
          setMessage("No verified opening. Choose another day.");
          return;
        }
        const draft = await draftEmail(context, { opening, reason: note });
        setPlan(draft);
        setBody(draft.draft.body);
      }
    } catch {
      setMessage("Check Calendar and Mail before continuing.");
    } finally {
      sending.current = false;
      onBusy(false);
    }
  }
  return (
    <details className={styles.offer}>
      <summary>Offer another time</summary>
      <p>For this occurrence only. Add a note above to draft a new time.</p>
      <input
        className={styles.input}
        aria-label="Alternative date"
        type="date"
        disabled={disabled}
        value={day}
        onChange={(e) => {
          setDay(e.target.value);
          setPlan(undefined);
        }}
      />
      <Button variant="outline" disabled={disabled || !note.trim()} onClick={() => void run(false)}>
        Preview offer
      </Button>
      {plan && (
        <>
          <p>{plan.draft.subject}</p>
          <textarea
            className={styles.input}
            value={body}
            aria-label="Email to organiser"
            onChange={(e) => setBody(e.target.value)}
          />
          <Button disabled={disabled || !body.trim()} onClick={() => void run(true)}>
            Decline this one, hold time and send email
          </Button>
        </>
      )}
      {message && <p role="status">{message}</p>}
    </details>
  );
}
