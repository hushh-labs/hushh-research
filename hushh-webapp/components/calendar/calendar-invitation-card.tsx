"use client";

import { useId, useState } from "react";
import { PersonAvatar } from "@/components/app-ui/person-avatar";
import { HushhMark } from "@hushh/morphy/ui/hushh-mark";
import type { CalendarInvitation } from "@/lib/services/google-calendar-service";
import {
  compactRange, dayLabel, friendlyName, intervalOf, invitationGuidance, organizerFirstName,
  type InvitationCheck, type InvitationHold, type InvitationOpening, type InvitationStatus,
} from "@/lib/calendar/calendar-invitation-model";
import { clockLabel, todayIn } from "@/lib/calendar/calendar-schedule-model";
import { senderName, type EmailMeeting } from "@/lib/calendar/calendar-invitation-email";
import type { Availability } from "@/lib/calendar/calendar-invitation-availability";
import { InvitationGlyph } from "./calendar-invitation-glyphs";
import styles from "./calendar-invitations-board.module.css";

export type InvitationCardProps = {
  event: CalendarInvitation; zone: string; accountEmail?: string | null;
  today?: string;
  /** `null` while the whole-interval check is still on its way. */
  status: InvitationStatus | null; check: InvitationCheck | null; checkFailed: boolean; hold: InvitationHold | null;
  /** An offer needs the hub's Mail and a private hold; a private agent has neither, so it never sees the button. */
  canOffer: boolean; busy: boolean;
  /** The organizer's profile photo when this screen already has one; otherwise their generated cartoon shows. */
  organizerPhoto?: string | null;
  /** The colour of the account this invitation arrived on, so a merged list still says whose it is. */
  dot?: string;
  /** Who is free for the first suggested time. `loading` while the day is being read; `null` when there is no suggestion to read. */
  availability?: Availability | "loading" | "failed" | null;
  onSchedule: (date: string) => void; onDetail?: () => void; onOriginal: () => void; onOverlaps: () => void; onRetry: () => void;
  onOffer: () => void; onOpenOfferDialog?: (opening: InvitationOpening) => void; onPropose: (opening: InvitationOpening) => void; onAccept: () => void; onOpenDecline?: () => void; onWithdraw: () => void;
  /** Declines on Calendar with the owner's own one-line reason; nothing is sent by email. */
  onDeclineSend: (reason: string) => void;
  /** The same decline, written as an email reply instead. */
  onDeclineByEmail: (reason: string) => void;
};

const OUTCOME: Partial<Record<InvitationStatus, string>> = { accepted: "Accepted", tentative: "Maybe", declined: "Declined" };

function dateTile(event: CalendarInvitation, zone: string, today: string) {
  const instant = event.start?.dateTime ? Date.parse(event.start.dateTime) : event.start?.date ? Date.parse(`${event.start.date}T12:00:00Z`) : NaN;
  if (!Number.isFinite(instant)) return null;
  const tz = event.start?.date && !event.start?.dateTime ? "UTC" : zone;
  const options = { timeZone: tz };
  const civil = new Intl.DateTimeFormat("en-CA", { ...options, year: "numeric", month: "2-digit", day: "2-digit" }).format(instant);
  const shortDate = civil === today
    ? null
    : new Intl.DateTimeFormat("en-GB", { ...options, day: "numeric", month: "short" }).format(instant);
  return {
    shortDate,
    label: new Intl.DateTimeFormat("en-GB", { ...options, weekday: "long", day: "numeric", month: "long" }).format(instant),
    civil,
  };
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
  const reasonId = useId();
  const interval = intervalOf(event.start, event.end);
  const today = props.today || todayIn(Date.now(), zone);
  const tile = dateTile(event, zone, today);
  const first = organizerFirstName(event.organizer);
  const name = friendlyName(event.organizer?.email, event.organizer?.displayName);
  const reply = status && !(status in OUTCOME) ? "needs" : status ? "done" : interval ? "checking" : "needs";
  const guidance = status ? invitationGuidance({ status, organizerFirst: first, interval, zone, check, hold, canOffer }) : null;
  const canRespond = event.can_respond;
  const started = interval ? interval.start <= Date.now() : false;
  const unchecked = props.checkFailed || (reply === "checking" && Boolean(check));
  const [declining, setDeclining] = useState(false);
  const [reason, setReason] = useState("");
  const reasonOk = reason.trim().length > 0 && !/[\r\n]/.test(reason);

  const tryOpening = status === "conflict" ? check?.openings[0] : undefined;
  const tryRange = tryOpening
    ? upperRange(compactRange({ start: Date.parse(tryOpening.start_at), end: Date.parse(tryOpening.end_at) }, zone))
    : "";
  const offerMeta = tryOpening ? availabilitySummary(props.availability) : null;
  const clashTitle = check?.clashes[0]?.title;
  const timeText = interval ? upperRange(compactRange(interval, zone)) : "";
  const note = status === "expired" || status === "unchecked" ? guidance : null;

  const openOffer = () => {
    if (tryOpening && props.onOpenOfferDialog) {
      props.onOpenOfferDialog(tryOpening);
    } else if (tryOpening) {
      props.onPropose(tryOpening);
    } else {
      props.onOffer();
    }
  };

  const actionsZone = status === "waiting" && hold ? (
    <div className={styles.rsvp} role="group" aria-label="Invitation response">
      <button type="button" className={styles.decline} disabled={busy} aria-haspopup="dialog" onClick={props.onWithdraw}>
        Withdraw offer
      </button>
    </div>
  ) : reply === "done" ? (
    <div className={styles.outcome} data-response={status}>
      <span className={styles.replyState}><InvitationGlyph name="check" size={16} />{OUTCOME[status!]}</span>
      {status === "accepted" && tile ? (
        <div className={styles.rsvp}>
          <button type="button" className={styles.accept} onClick={() => props.onSchedule(tile.civil)}>View in Schedule</button>
        </div>
      ) : null}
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
          if (props.onOpenDecline) props.onOpenDecline();
          else setDeclining(open => !open);
        }}
      >
        Decline
      </button>
      {!started ? (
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
    <article className={styles.card} aria-labelledby={titleId} data-status={status ?? "checking"} data-calendar-invitation-row>
      <div className={styles.decision}>
        <div className={styles.rowGrid} data-dated={Boolean(tile?.shortDate)}>
          {/* Zone 1: Avatar + Title + Time & Organizer + Overlaps warning */}
          <header className={styles.zoneInfo}>
            <PersonAvatar className={styles.avatar} name={name || event.title} email={event.organizer?.email} photoUrl={props.organizerPhoto} />
            <div className={styles.infoCopy}>
              <div className={styles.infoTitleRow}>
                {props.onDetail ? (
                  <button type="button" className={styles.titleBtn} aria-haspopup="dialog" onClick={props.onDetail}>
                    <h3 id={titleId}>{event.title?.trim() || "Untitled invitation"}</h3>
                  </button>
                ) : (
                  <h3 id={titleId}>{event.title?.trim() || "Untitled invitation"}</h3>
                )}
              </div>
              <p className={styles.facts}>
                <span className={styles.when}>
                  <span className="sr-only">{status === "accepted" ? "Confirmed time" : "Requested time"}</span>
                  {tile ? (
                    <button type="button" className={styles.timeLink} aria-label={`View ${tile.label} in Schedule`} onClick={() => props.onSchedule(tile.civil)}>
                      {timeText}
                    </button>
                  ) : <span>{timeText}</span>}
                  {name ? (
                    <>
                      {" "}<span>with</span>{" "}
                      <button type="button" className={styles.source} aria-haspopup="dialog" aria-label={`Original invitation from ${name}`} onClick={props.onOriginal}>
                        <span>{name}</span>
                      </button>
                    </>
                  ) : null}
                </span>
              </p>
              {status === "conflict" ? (
                <button type="button" className={styles.clash} aria-haspopup="dialog" onClick={props.onOverlaps}>
                  <InvitationGlyph name="clock" size={14} />
                  <span>
                    Overlaps {clashTitle ?? "another meeting"}
                    {(check?.clashes.length ?? 0) > 1 ? ` and ${(check?.clashes.length ?? 1) - 1} more` : ""}
                  </span>
                </button>
              ) : null}
            </div>
          </header>

          {tile?.shortDate && <div className={styles.zoneDate}>{tile.shortDate}</div>}

          {/* Zone 3: Official HushhMark + clickable `Offer 2:00–2:30 PM` + real availability status */}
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
                    onClick={openOffer}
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
            ) : canOffer && canRespond && (reply === "needs" || reply === "checking") && status !== "waiting" ? (
              <div className={styles.utility}>
                <button type="button" className={styles.suggest} disabled={busy} aria-haspopup="dialog" onClick={props.onOffer}>
                  Offer another time
                </button>
              </div>
            ) : null}
          </div>

          {/* Zone 4: Decline (left, soft rose) + Accept (right, solid blue) */}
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

        {/* Inline 1-line decline reason form */}
        {declining && canRespond && (reply === "needs" || reply === "checking") ? (
          <form
            className={styles.declineForm}
            aria-label={`Decline ${event.title}`}
            onSubmit={submit => {
              submit.preventDefault();
              if (reasonOk && !busy) props.onDeclineSend(reason.trim());
            }}
          >
            <label htmlFor={reasonId} className="sr-only">Reason for declining</label>
            <input
              id={reasonId}
              autoFocus
              value={reason}
              maxLength={200}
              disabled={busy}
              placeholder="1-line reason required to decline…"
              onChange={change => setReason(change.target.value.replace(/[\r\n]+/g, " "))}
            />
            <div className={styles.declineActions}>
              <button
                type="button"
                className={styles.quiet}
                disabled={busy}
                onClick={() => { setDeclining(false); setReason(""); }}
              >
                Cancel
              </button>
              <button type="submit" className={styles.sendDecline} disabled={busy || !reasonOk}>
                Send Decline
              </button>
            </div>
            <button
              type="button"
              className={styles.mailInstead}
              disabled={busy || !reasonOk}
              onClick={() => props.onDeclineByEmail(reason.trim())}
            >
              Write an email reply instead
            </button>
          </form>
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
