"use client";

import { useId } from "react";
import { PersonAvatar } from "@/components/app-ui/person-avatar";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  compactRange, dayLabel, friendlyName, intervalOf, invitationGuidance, offerMode, organizerFirstName,
  type InvitationCheck, type InvitationHold, type InvitationOpening, type InvitationStatus,
} from "@/lib/calendar/calendar-invitation-model";
import { clockLabel } from "@/lib/calendar/calendar-schedule-model";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import type { Availability } from "@/lib/calendar/calendar-invitation-availability";
import { seriesSummary } from "@/lib/calendar/invitation-series";
import { Clock, X } from "@/components/icons";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import styles from "./calendar-invitations-board.module.css";

export type InvitationCardProps = {
  event: CalendarInvitation; zone: string; accountEmail?: string | null;
  /** `null` while the whole-interval check is still on its way. */
  status: InvitationStatus | null; check: InvitationCheck | null; checkFailed: boolean; hold: InvitationHold | null;
  /** An offer needs the hub's Mail and a private hold; a private agent has neither, so it never sees the button. */
  canOffer: boolean; busy: boolean;
  /** The organizer's profile photo when this screen already has one; otherwise their initials show. */
  organizerPhoto?: string | null;
  /** Resolved organizer display name (from Hussh profile or Google Calendar). */
  organizerName?: string | null;
  /** The colour of the account this invitation arrived on, so a merged list still says whose it is. */
  dot?: string;
  /** Who is free for the first suggested time. `loading` while the day is being read; `null` when there is no suggestion to read. */
  availability?: Availability | "loading" | "failed" | null;
  /** Opening the card: a click anywhere on it that is not another control. */
  onDetail: () => void;
  onSchedule: (date: string) => void; onOverlaps: () => void; onRetry: () => void;
  /** Offer another time, starting on the suggested one when the card has one. */
  onOffer: (opening?: InvitationOpening) => void; onAccept: () => void; onMaybe?: () => void; onOpenDecline: () => void; onWithdraw: () => void;
  /** One tap can answer every date of this repeating meeting. */
  series?: boolean;
};

const OUTCOME: Partial<Record<InvitationStatus, string>> = { accepted: "Accepted", tentative: "Maybe", declined: "Declined" };

/** The civil day the invitation falls on; an all-day one carries it as a plain date. */
function eventDay(event: CalendarInvitation, zone: string): string | null {
  const instant = event.start?.dateTime ? Date.parse(event.start.dateTime) : event.start?.date ? Date.parse(`${event.start.date}T12:00:00Z`) : NaN;
  if (!Number.isFinite(instant)) return null;
  return new Intl.DateTimeFormat("en-CA", { timeZone: event.start?.dateTime ? zone : "UTC", year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
}

function upperRange(text: string): string {
  return text.replace(/\b(am|pm)\b/gi, m => m.toUpperCase());
}

/** Strict Unknown-is-never-Free availability status line matching Screenshot 9. */
function availabilitySummary(availability: InvitationCardProps["availability"]): { text: string; tone: "all" | "muted" } {
  if (availability === "loading") return { text: "Checking availability…", tone: "muted" };
  if (availability === "failed" || !availability) return { text: "Availability not yet checked", tone: "muted" };
  const unknown = availability.rows.filter(row => row.state === "unknown");
  const busy = availability.rows.filter(row => row.state === "busy");
  if (unknown.length === 0 && busy.length === 0 && availability.total > 0) {
    return { text: "Everyone is available", tone: "all" };
  }
  if (unknown.length === 1) {
    const first = unknown[0]!.label.split(/\s+/)[0] || unknown[0]!.label;
    return { text: `${first}'s availability unknown`, tone: "muted" };
  }
  if (unknown.length > 1) {
    return { text: `${unknown.length} guests' availability unknown`, tone: "muted" };
  }
  if (busy.length === 1) {
    const first = busy[0]!.label.split(/\s+/)[0] || busy[0]!.label;
    return { text: `${first} is busy`, tone: "muted" };
  }
  return { text: `${availability.free}/${availability.total} free`, tone: "muted" };
}

export function InvitationCard(props: InvitationCardProps) {
  const { event, zone, status, check, hold, canOffer, busy } = props;
  const titleId = useId();
  const interval = intervalOf(event.start, event.end);
  const day = eventDay(event, zone);
  const first = organizerFirstName(event.organizer);
  const name = friendlyName(event.organizer?.email, event.organizer?.displayName);
  const reply = status && !(status in OUTCOME) ? "needs" : status ? "done" : interval ? "checking" : "needs";
  const guidance = status ? invitationGuidance({ status, organizerFirst: first, interval, zone, check, hold, canOffer }) : null;
  const canRespond = event.can_respond;
  const started = interval ? interval.start <= Date.now() : false;
  const unchecked = props.checkFailed || (reply === "checking" && Boolean(check));

  const tryOpening = status === "conflict" ? check?.openings[0] : undefined;
  const tryRange = tryOpening
    ? upperRange(compactRange({ start: Date.parse(tryOpening.start_at), end: Date.parse(tryOpening.end_at) }, zone))
    : "";
  const offerMeta = tryOpening ? availabilitySummary(props.availability) : null;
  const clashTitle = check?.clashes[0]?.title;
  // A series whose next date has begun still has later dates to answer, so nothing about it has passed.
  const note = (status === "expired" && !(props.series && (event.instance_count ?? 0) > 1)) || status === "unchecked" ? guidance : null;
  // The time alone: the date above the list names the day, and the face and the details name who asked.
  const when = event.next_time || (interval ? upperRange(compactRange(interval, zone)) : event.start?.date ? "All day" : "");

  const repeats = event.recurring_event_id || props.series ? seriesSummary(event) : "";
  const mode = offerMode(event);

  const actionsZone = status === "waiting" && hold ? (
    <div className={styles.rsvp} role="group" aria-label="Invitation response">
      <button type="button" className={styles.decline} disabled={busy} aria-haspopup="dialog" onClick={props.onWithdraw}>
        Withdraw offer
      </button>
    </div>
  ) : reply === "done" ? (
    <div className={styles.outcome} data-response={status}>
      <span className={styles.replyState}>
        {status === "declined" ? <X aria-hidden size={15} /> : status === "tentative" ? <Clock aria-hidden size={15} /> : <InvitationGlyph name="check" size={16} />}
        {OUTCOME[status!]}
      </span>
      <div className={styles.rsvp}>
        {status === "accepted" && day ? (
          <button type="button" className={styles.accept} onClick={() => props.onSchedule(day)}>View in Schedule</button>
        ) : null}
        <button type="button" className={styles.maybe} disabled={busy} onClick={props.onDetail}>Change</button>
      </div>
    </div>
  ) : canRespond ? (
    <div className={styles.rsvp} role="group" aria-label="Invitation response">
      <button
        type="button"
        className={styles.decline}
        disabled={busy}
        aria-label={`Decline ${event.title}`}
        aria-haspopup="dialog"
        onClick={() => {
          props.onOpenDecline();
        }}
      >
        Decline
      </button>
      {props.onMaybe ? (
        <button
          type="button"
          className={styles.maybe}
          disabled={busy}
          aria-label={`Maybe ${event.title}`}
          aria-haspopup="dialog"
          onClick={props.onMaybe}
        >
          Maybe
        </button>
      ) : null}
      {!started || props.series ? (
        <button
          type="button"
          className={styles.accept}
          disabled={busy || (reply === "checking" && !unchecked)}
          aria-busy={reply === "checking" && !unchecked ? true : undefined}
          title={reply === "checking" && !unchecked ? "Checking calendar availability..." : undefined}
          aria-haspopup="dialog"
          onClick={props.onAccept}
        >
          {reply === "checking" && !unchecked ? (
            <span
              aria-hidden="true"
              className="mr-1.5 inline-block size-3.5 animate-spin rounded-full border-2 border-current border-t-transparent align-[-0.125em]"
              data-testid="invitation-accept-loading"
            />
          ) : null}
          Accept
        </button>
      ) : null}
    </div>
  ) : (
    <p className={styles.note}>View-only calendar.</p>
  );

  return (
    <article className={styles.card} aria-labelledby={titleId} data-status={status ?? "checking"} data-calendar-invitation-row
      data-needs-reply={!hold && event.response_status === "needsAction" ? true : undefined}>
      <div className={styles.decision}>
        <div className={styles.rowGrid} data-reply={reply}>
          {/* Who and when. The title's button covers the whole card, so a click anywhere opens it. */}
          <header className={styles.zoneInfo}>
            <PersonAvatar fallback="initials" className={styles.avatar} name={props.organizerName || name || event.title} email={event.organizer?.email} photoUrl={props.organizerPhoto} />
            <div className={styles.infoCopy}>
              <div className={styles.infoTitleRow}>
                <h3 id={titleId}>
                  <button type="button" className={styles.titleBtn} aria-haspopup="dialog" onClick={props.onDetail}>
                    {event.title?.trim() || "Untitled invitation"}
                  </button>
                </h3>
              </div>
              <p className={styles.facts}>
                <span className="sr-only">{status === "accepted" ? "Confirmed time" : "Requested time"}</span>
                <span className={styles.when}>{when}</span>
              </p>
              {(props.organizerName || name) ? <p className={styles.organizer}>From {props.organizerName || name}</p> : null}
              {repeats ? <p className={styles.facts}><span className={styles.when}>{repeats}</span></p> : null}
            </div>
          </header>

          {/* Its own line under the face, across the card, so the meeting's name is never cut. */}
          {event.conflict_summary ? <p className={styles.note}>{event.conflict_summary}</p> : status === "conflict" ? (
            <button type="button" className={styles.clash} aria-haspopup="dialog" onClick={props.onOverlaps}>
              <InvitationGlyph name="clock" size={14} />
              <span>
                Overlaps {clashTitle ?? "another meeting"}
                {(check?.clashes.length ?? 0) > 1 ? ` and ${(check?.clashes.length ?? 1) - 1} more` : ""}
              </span>
            </button>
          ) : null}

          {/* The offer column is at the same place on every card that can still be answered. */}
          <div className={styles.zoneOffer}>
            {tryOpening && canOffer ? (
              <>
                <HushhMark aria-hidden="true" className="h-5 w-5 flex-none" />
                <div className={styles.offerCopy}>
                  <button
                    type="button"
                    className={styles.offerBtn}
                    disabled={busy}
                    aria-haspopup="dialog"
                    aria-label={`Offer ${tryRange}`}
                    onClick={() => props.onOffer(tryOpening)}
                  >
                    Offer {tryRange}
                  </button>
                  {offerMeta ? (
                    <span className={styles.offerStatus} data-state={offerMeta.tone}>
                      {offerMeta.text}
                    </span>
                  ) : null}
                </div>
              </>
            ) : canOffer && mode && canRespond && (reply === "needs" || reply === "checking") && status !== "waiting" ? (
              <div className={styles.utility}>
                <button type="button" className={styles.suggest} disabled={busy} aria-haspopup="dialog" onClick={() => props.onOffer()}>
                  {mode === "day" ? "Offer another day" : "Offer another time"}
                </button>
              </div>
            ) : null}
          </div>

          {/* Decline (soft rose) and Accept (solid blue) */}
          <div className={styles.zoneActions}>{actionsZone}</div>
        </div>

        {/* Unchecked / expired / waiting guidance */}
        {status === "waiting" && hold && guidance ? (
          <div className={styles.guidance}>
            <strong>{guidance.title}</strong>
            <p>{guidance.reason}</p>
          </div>
        ) : unchecked ? (
          <div className={styles.guidance}>
            <strong>This time couldn’t be checked</strong>
            <button type="button" className={styles.quiet} onClick={props.onRetry}>Try again</button>
          </div>
        ) : note ? (
          <div className={styles.guidance}>
            <strong>{note.title}</strong>
            <p>{note.reason}</p>
          </div>
        ) : null}
      </div>
    </article>
  );
}

/** A meeting an email suggested. Its own row: it is not an invitation and is never mixed into them. */
export function EmailMeetingRow({ meeting, zone, onOpen }: { meeting: EmailMeeting; zone: string; onOpen: () => void }) {
  const start = Date.parse(meeting.startAt);
  return (
    <article className={styles.mailCard}>
      <button type="button" className={styles.mailRow} aria-haspopup="dialog" onClick={onOpen}>
        <span className={styles.mailIcon}><InvitationGlyph name="invite" size={20} /></span>
        <span className={styles.mailCopy}>
          <strong>{meeting.request.title || meeting.subject}</strong>
          <span>{dayLabel(start, zone)} · {clockLabel(start, zone)}</span>
          <small>From {senderName(meeting.sender)}</small>
        </span>
        <span className={styles.mailAction}>Review<InvitationGlyph name="chevron" size={16} /></span>
      </button>
    </article>
  );
}
