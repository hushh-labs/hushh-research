"use client";

import { useId, useState } from "react";
import { Mail } from "@/components/icons";
import { MailWritingFields } from "./mail-draft-guidance";
import type { DraftWriting, MailFollowupsService } from "@/lib/services/mail-followups-service";
import type { MailFollowup } from "@/lib/mail/mail-followup-model";
import type { TodoItem } from "@/lib/todos/todo-list-model";
import { formatLocalDateTime } from "@/lib/utils/local-date-time";
import { MailboxFullName } from "./mailbox-name";
import styles from "./mail-followup-dialog.module.css";

type Plan = "draft" | "remind" | "send";

const pad = (value: number) => String(value).padStart(2, "0");
const dateValue = (at: Date) => `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())}`;
const timeValue = (at: Date) => `${pad(at.getHours())}:${pad(at.getMinutes())}`;

function tomorrowMorning() {
  const at = new Date();
  at.setDate(at.getDate() + 1);
  at.setHours(9, 0, 0, 0);
  return at;
}

function chosen(date: string, time: string) {
  if (!date || !time) return null;
  const at = new Date(`${date}T${time}`);
  return Number.isFinite(at.getTime()) && at.getTime() > Date.now() ? at : null;
}

/**
 * The one place to decide what happens next on a tracked conversation. Watching has
 * already started when it was tracked, so this only asks for what the owner adds:
 * a reminder, a draft to review, or one approved follow-up. One primary action.
 */
export function MailFollowupNextStep({
  task,
  item,
  address,
  busy,
  canSend,
  watching,
  onWatch,
  scheduled,
  onViewSent,
  onRemind,
  onCancelReminder,
  onPlanDraft,
  onCancelDraftPlan,
  directions,
  onDraftNow,
  onReviewSend,
  onMarkDone,
  onDismiss,
}: {
  task: TodoItem;
  item: MailFollowup;
  address: string;
  busy: boolean;
  /** Scheduled sending: undefined while it is being checked. */
  canSend: boolean | undefined;
  watching: boolean;
  onWatch: () => void;
  /** A follow-up already scheduled for this task. */
  scheduled?: { state: string; sent: boolean };
  onViewSent: () => void;
  onRemind: (dueAt: string) => void;
  onCancelReminder: () => void;
  onPlanDraft: (plan: NonNullable<MailFollowup["draftPlan"]>) => void;
  onCancelDraftPlan: () => void;
  directions?: typeof MailFollowupsService.directions;
  onDraftNow: (instruction: string, writing: DraftWriting) => void;
  onReviewSend: (sendAt: string, instruction: string, writing: DraftWriting) => void;
  onMarkDone?: () => void;
  onDismiss?: () => void;
}) {
  const group = useId();
  const defaults = tomorrowMorning();
  const reminder = task.personalReminder?.state === "pending" ? task.personalReminder : undefined;
  const [plan, setPlan] = useState<Plan>("draft");
  const [later, setLater] = useState(Boolean(item.draftPlan));
  const [date, setDate] = useState(dateValue(defaults));
  const [time, setTime] = useState(timeValue(defaults));
  const [writing, setWriting] = useState<DraftWriting>({
    purpose: (item.next?.waiting_on ?? item.waiting_on) === "owner" ? "reply" : "follow_up",
    tone: item.draftPlan?.tone ?? "Professional",
    note: item.draftPlan?.instruction,
  });
  const sendReady = canSend === true && !scheduled;
  const needsTime = plan !== "draft" || later;
  const at = chosen(date, time);
  const wording = writing.note?.trim();
  const instruction = ((writing.purpose === "reply" ? "Reply to this message: " : "Ask for this outstanding item: ") +
    (item.next?.title ?? item.fulfilment)).slice(0, 500);
  const ready = !busy && (!needsTime || Boolean(at));
  const label =
    plan === "remind" ? (reminder ? "Update reminder" : "Set reminder")
    : plan === "send" ? "Review message"
    : later ? "Schedule draft" : "Prepare draft";

  const options: { value: Plan; title: string; hint: string; disabled?: boolean }[] = [
    { value: "draft", title: "Draft for my review", hint: "You decide whether to send." },
    { value: "send", title: "Send one follow-up", disabled: !sendReady,
      hint: scheduled ? "Already scheduled." : canSend === false ? "Not available for this mailbox." : "You approve the message first. Stops if the reply arrives." },
    { value: "remind", title: "Remind me", hint: "A reminder in One." },
  ];

  return (
    <form
      className={styles.body}
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready) return;
        if (plan === "remind" && at) onRemind(at.toISOString());
        else if (plan === "send" && at) onReviewSend(`${dateValue(at)}T${timeValue(at)}`, instruction, writing);
        else if (later && at) onPlanDraft({ dueAt: at.toISOString(), instruction: wording || item.next?.title || item.fulfilment, tone: writing.tone });
        else onDraftNow(instruction, writing);
      }}
    >
      <p className={styles.mailbox}>
        <Mail aria-hidden="true" className="size-4 shrink-0" />
        <MailboxFullName address={address} />
      </p>
      <h3 className={styles.heading}>{task.title}</h3>

      <ul className={styles.status} aria-label="Status">
        <li>
          <span>
            {watching ? "Watching for a reply" : "Not watching"}
            <small>{watching ? "While One is open." : "Start watching for the reply."}</small>
          </span>
          {!watching && (
            <button type="button" className={styles.link} disabled={busy} onClick={onWatch}>
              Watch
            </button>
          )}
        </li>
        {scheduled && (
          <li>
            <span>
              Follow-up
              <small>{scheduled.state}</small>
            </span>
            {scheduled.sent && (
              <button type="button" className={styles.link} onClick={onViewSent}>
                View sent email
              </button>
            )}
          </li>
        )}
        {reminder && (
          <li>
            <span>
              Reminder
              <small>{formatLocalDateTime(reminder.dueAt)}</small>
            </span>
            <button type="button" className={styles.link} disabled={busy} onClick={onCancelReminder}>
              Cancel
            </button>
          </li>
        )}
        {item.draftPlan && (
          <li>
            <span>
              Draft planned
              <small>{formatLocalDateTime(item.draftPlan.dueAt)}</small>
            </span>
            <button type="button" className={styles.link} disabled={busy} onClick={onCancelDraftPlan}>
              Cancel
            </button>
          </li>
        )}
      </ul>

      <fieldset className={styles.choices}>
        <legend>What should One do?</legend>
        {options.map((option) => (
          <label
            key={option.value}
            className={styles.choice}
            data-selected={plan === option.value}
            data-disabled={option.disabled || undefined}
          >
            <input
              type="radio"
              name={group}
              value={option.value}
              checked={plan === option.value}
              disabled={option.disabled || busy}
              onChange={() => setPlan(option.value)}
            />
            <span>
              <strong>{option.title}</strong>
              <small>{option.hint}</small>
            </span>
          </label>
        ))}
      </fieldset>

      {plan === "draft" && (
        <div className={styles.segmented} role="group" aria-label="When">
          <button type="button" aria-pressed={!later} onClick={() => setLater(false)}>Now</button>
          <button type="button" aria-pressed={later} onClick={() => setLater(true)}>Later</button>
        </div>
      )}

      {needsTime && (
        <div className={styles.when}>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Date</span>
            <input
              className={styles.input}
              type="date"
              required
              min={dateValue(new Date())}
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
          </label>
          <label className={styles.field}>
            <span className={styles.fieldLabel}>Time</span>
            <input
              className={styles.input}
              type="time"
              required
              value={time}
              onChange={(event) => setTime(event.target.value)}
            />
          </label>
        </div>
      )}

      {plan !== "remind" && (
        <MailWritingFields
          mailbox={{ account: item.account, connection: item.connection, address }}
          source={item.next?.source ?? item.source}
          title={item.next?.title ?? task.title}
          directions={directions}
          writing={writing}
          onChange={setWriting}
          busy={busy}
          onChoose={plan === "draft" && !later ? choice => onDraftNow(instruction, choice) : undefined}
        />
      )}

      <div className={styles.footer}>
        <button type="submit" className={styles.cta} disabled={!ready}>
          {busy ? "Working…" : label}
        </button>
        {onMarkDone || onDismiss ? (
          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, width: "100%" }}>
            {onMarkDone ? (
              <button type="button" className={styles.link} disabled={busy} onClick={onMarkDone}>
                Mark done
              </button>
            ) : null}
            {onDismiss ? (
              <button type="button" className={styles.link} disabled={busy} onClick={onDismiss}>
                Dismiss
              </button>
            ) : null}
          </div>
        ) : null}
      </div>
    </form>
  );
}
